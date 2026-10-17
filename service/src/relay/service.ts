import { liteDid, tombstoneContent, type CommentContent } from '@hiveio/lite-account';
import type { CaptchaVerifier } from '../captcha';
import { isDeleteRefusal, type Broadcaster } from '../chain/bridge';
import type { L2Envelope } from '../chain/hive';
import type { GateKey, GatewayConfig } from '../config';
import type { Db } from '../db/client';
import { claimGateway, releaseGateway, type PostKind } from '../db/gateways';
import { l1AccountExists, liteNameExists } from '../db/haf';
import { consumeQuota, markRegistered, refundQuota, touchIdentity, type IdentityState } from '../db/identities';
import { findPost, markDeleted, markEdited, recordPost, type DeleteMode, type PostRow } from '../db/posts';
import { fail, GatewayError, shortErrorMessage } from '../errors';
import type { Logger } from '../logger';
import type { RelayDeleteRequest, RelayEditRequest, RelayNewRequest } from '../schema';
import { signedGateAccount, validateEdit, validateNew, validateRetract, validateTombstoneAttest } from './validate';

export type RelayDeps = {
  cfg: GatewayConfig;
  db: Db;
  broadcaster: Broadcaster;
  captcha: CaptchaVerifier;
  log: Logger;
  /** Configured pool accounts by name (the keys never leave this map). */
  gates: Map<string, GateKey>;
};

export type RelayOk = { ok: true; trx_id: string; l1_author: string; permlink: string };
export type RelayDeleted = RelayOk & { mode: DeleteMode };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The gate a request is bound to. A bridged comment is identified on L1 by (gate account,
 * permlink): the attestation names the account, and an edit or delete can only ever come
 * from the same account. So the request chooses the account, and this service must hold its key.
 */
function gateFor(deps: RelayDeps, account: string | undefined): GateKey {
  if (!account) fail('invalid_request', 'the L2 transaction does not name an l1_author');
  const gate = deps.gates.get(account);
  if (!gate) fail('wrong_gateway', `this gateway does not hold the key for ${account}`);
  return gate;
}

/**
 * Take the account's slot for `kind`, waiting briefly for a reply slot (hived allows one
 * reply per author per 3 s) but never for a root slot (5 minutes: answer pool_busy with
 * retry_after and let the client pick another account or come back).
 */
async function claimWithWait(deps: RelayDeps, account: string, kind: PostKind): Promise<Date | null> {
  const interval = kind === 'root' ? deps.cfg.rootIntervalS : deps.cfg.replyIntervalS;
  const deadline = Date.now() + (kind === 'reply' ? deps.cfg.claimWaitMs : 0);
  for (;;) {
    const claim = await claimGateway(deps.db, account, kind, interval);
    if (claim.claimed) return claim.previous;
    if (Date.now() + 500 > deadline) fail('pool_busy', `${account} posted a ${kind} too recently`, claim.availableInS);
    await sleep(500);
  }
}

function broadcastError(error: unknown): GatewayError {
  const message = error instanceof Error ? error.message : 'broadcast failed';
  const code = /already exists|permlink/i.test(message) ? 'permlink_taken' : 'broadcast_failed';
  return new GatewayError(code, shortErrorMessage(message));
}

async function requireNotBanned(deps: RelayDeps, did: string): Promise<IdentityState> {
  const identity = await touchIdentity(deps.db, did);
  if (identity.banned) fail('banned', identity.bannedReason ?? 'this identity is banned on this gateway');
  return identity;
}

/**
 * Registration policy for a first post: CAPTCHA (if the deployment requires one) and name
 * availability in BOTH namespaces -- the lite registry and L1 accounts -- so a lite name can
 * later be carried over at graduation. Without register_tx the account must already exist
 * (as seen by the lite_account app, or relayed by us moments ago and not yet indexed).
 */
async function checkRegistration(
  deps: RelayDeps,
  req: RelayNewRequest,
  identity: IdentityState,
  ip: string
): Promise<void> {
  const name = req.attester;
  if (req.register_tx) {
    if (deps.captcha.required && !(await deps.captcha.verify(req.captcha_token, ip))) {
      fail(req.captcha_token ? 'captcha_failed' : 'captcha_required', 'registration needs a valid CAPTCHA token');
    }
    if (identity.registered || (await liteNameExists(deps.db, name)))
      fail('name_taken', `lite name ${name} is already registered`);
    if (await l1AccountExists(deps.db, name)) fail('name_taken', `${name} is an existing Hive account`);
  } else if (!identity.registered && !(await liteNameExists(deps.db, name))) {
    fail('not_found', `lite account ${name} is not registered; include register_tx on the first post`);
  }
}

/** A new root post or reply through the gate the client signed for. */
export async function relayNew(deps: RelayDeps, req: RelayNewRequest, kind: PostKind, ip: string): Promise<RelayOk> {
  const gate = gateFor(deps, signedGateAccount(req.attest_tx));
  if (kind === 'root' && req.comment.parent_author !== '')
    fail('invalid_request', 'a root post has an empty parent_author');
  if (kind === 'reply' && req.comment.parent_author === '') fail('invalid_request', 'a reply names its parent_author');
  const validated = validateNew(req, gate.account, deps.cfg);
  const did = liteDid(req.attester);
  const identity = await requireNotBanned(deps, did);
  await checkRegistration(deps, req, identity, ip);

  const limit = kind === 'root' ? deps.cfg.quota.rootPerDay : deps.cfg.quota.repliesPerDay;
  if (!(await consumeQuota(deps.db, did, kind, limit)))
    fail('quota_exceeded', `daily ${kind} quota of ${limit} reached`);
  let previous: Date | null;
  try {
    previous = await claimWithWait(deps, gate.account, kind);
  } catch (error) {
    await refundQuota(deps.db, did, kind);
    throw error;
  }

  const l2 = req.register_tx ? [req.register_tx, req.attest_tx] : [req.attest_tx];
  let trxId: string;
  try {
    trxId = await deps.broadcaster.bridgedComment(
      gate,
      { kind, attester: req.attester, permlink: validated.permlink, content: req.comment },
      l2
    );
  } catch (error) {
    await releaseGateway(deps.db, gate.account, kind, previous);
    await refundQuota(deps.db, did, kind);
    deps.log.error({ err: error, did, gate: gate.account, kind }, 'bridged comment broadcast failed');
    throw broadcastError(error);
  }
  await recordPost(deps.db, {
    l1Author: gate.account,
    permlink: validated.permlink,
    did,
    kind,
    pool: gate.pool,
    parentAuthor: req.comment.parent_author,
    parentPermlink: req.comment.parent_permlink,
    attestSigner: validated.signer,
    trxId
  });
  if (req.register_tx) await markRegistered(deps.db, did, trxId);
  deps.log.info({ trxId, did, gate: gate.account, kind, permlink: validated.permlink }, 'bridged comment broadcast');
  return { ok: true, trx_id: trxId, l1_author: gate.account, permlink: validated.permlink };
}

async function ownedPost(deps: RelayDeps, did: string, l1Author: string, permlink: string): Promise<PostRow> {
  const post = await findPost(deps.db, l1Author, permlink);
  if (!post || post.deleted_at) fail('not_found', `no live bridged post at @${l1Author}/${permlink} from this gateway`);
  if (post.did !== did) fail('not_owner', 'that post belongs to another lite account');
  return post;
}

/**
 * An edit: the gate re-posts the comment with the new content and the lite account's new
 * attestation; lite_posts treats it as a new version that is current once attested.
 * LITE_GATEWAY_ENABLE_EDITS=false turns edits and deletes off. Until authority lookups against
 * the lite_account app exist here, the edit must be signed by the key that attested the post.
 */
export async function relayEdit(deps: RelayDeps, req: RelayEditRequest, _ip: string): Promise<RelayOk> {
  if (!deps.cfg.enableEdits) fail('edits_disabled', 'edits are disabled on this gateway');
  const gate = gateFor(deps, req.l1_author);
  const did = liteDid(req.attester);
  const post = await ownedPost(deps, did, gate.account, req.permlink);
  const validated = validateEdit(req, deps.cfg);
  if (validated.signer !== post.attest_signer)
    fail('bad_signature', 'an edit must be signed by the key that attested the post');
  if (post.kind === 'root' && req.comment.parent_author !== '')
    fail('invalid_request', 'a root post has an empty parent_author');
  await requireNotBanned(deps, did);

  // Edits are not new root posts for hived: only the reply interval / custom_json budget applies.
  const previous = await claimWithWait(deps, gate.account, 'reply');
  let trxId: string;
  try {
    trxId = await deps.broadcaster.bridgedComment(
      gate,
      { kind: post.kind, attester: req.attester, permlink: req.permlink, content: req.comment },
      [req.attest_tx]
    );
  } catch (error) {
    await releaseGateway(deps.db, gate.account, 'reply', previous);
    deps.log.error({ err: error, did, gate: gate.account, permlink: req.permlink }, 'bridged edit broadcast failed');
    throw broadcastError(error);
  }
  await markEdited(deps.db, {
    l1Author: gate.account,
    permlink: req.permlink,
    parentAuthor: req.comment.parent_author,
    parentPermlink: req.comment.parent_permlink,
    attestSigner: validated.signer,
    trxId
  });
  deps.log.info({ trxId, did, gate: gate.account, permlink: req.permlink }, 'bridged edit broadcast');
  return { ok: true, trx_id: trxId, l1_author: gate.account, permlink: req.permlink };
}

/** The tombstone content for a post, or undefined when the gateway did not record its parent. */
function tombstoneFor(post: PostRow): CommentContent | undefined {
  if (post.parent_author === null || post.parent_permlink === null) return undefined;
  return tombstoneContent(post.parent_author, post.parent_permlink);
}

/**
 * Broadcast the delete; if hived refuses delete_comment (replies, net-positive votes, after
 * payout), blank-edit the comment to the tombstone instead. The refusal is detected by trying:
 * it costs nothing, and a pre-check would race with replies and votes arriving meanwhile.
 */
async function deleteOrTombstone(
  deps: RelayDeps,
  gate: GateKey,
  req: RelayDeleteRequest,
  post: PostRow,
  tombstone: CommentContent | undefined
): Promise<{ trxId: string; mode: DeleteMode }> {
  try {
    return { trxId: await deps.broadcaster.deleteComment(gate, req.permlink, [req.retract_tx]), mode: 'l1_delete' };
  } catch (error) {
    if (!isDeleteRefusal(error) || !tombstone) throw error;
    deps.log.info({ err: error, gate: gate.account, permlink: req.permlink }, 'L1 refused the delete; tombstoning');
  }
  const l2: L2Envelope[] = req.tombstone_attest_tx ? [req.retract_tx, req.tombstone_attest_tx] : [req.retract_tx];
  const trxId = await deps.broadcaster.tombstoneComment(
    gate,
    { kind: post.kind, attester: req.attester, permlink: req.permlink, content: tombstone },
    l2
  );
  return { trxId, mode: 'tombstone' };
}

/**
 * A delete: the gate's delete_comment plus the lite account's signed retract_post. When L1
 * refuses the delete, ONE fallback transaction re-posts the comment as the tombstone content
 * with the same retract_post and, if the client sent it, its attestation of the tombstone
 * (without it the tombstone is gate content the lite account never attested). Posts relayed
 * before the gateway recorded parents cannot be tombstoned; their refusal is surfaced.
 */
export async function relayDelete(deps: RelayDeps, req: RelayDeleteRequest, _ip: string): Promise<RelayDeleted> {
  if (!deps.cfg.enableEdits) fail('edits_disabled', 'deletes are disabled on this gateway');
  const gate = gateFor(deps, req.l1_author);
  const did = liteDid(req.attester);
  const post = await ownedPost(deps, did, gate.account, req.permlink);
  const signer = validateRetract(req, deps.cfg);
  if (signer !== post.attest_signer) fail('bad_signature', 'a delete must be signed by the key that attested the post');
  // Without a recorded parent there is no tombstone, so tombstone_attest_tx goes unused.
  const tombstone = tombstoneFor(post);
  if (tombstone) validateTombstoneAttest(req, tombstone, signer, deps.cfg);
  await requireNotBanned(deps, did);

  // One reply slot covers the whole delete: a refused delete_comment never reached a block.
  const previous = await claimWithWait(deps, gate.account, 'reply');
  let result: { trxId: string; mode: DeleteMode };
  try {
    result = await deleteOrTombstone(deps, gate, req, post, tombstone);
  } catch (error) {
    await releaseGateway(deps.db, gate.account, 'reply', previous);
    deps.log.error({ err: error, did, gate: gate.account, permlink: req.permlink }, 'bridged delete broadcast failed');
    throw broadcastError(error);
  }
  await markDeleted(deps.db, gate.account, req.permlink, result.mode);
  deps.log.info(
    { trxId: result.trxId, did, gate: gate.account, permlink: req.permlink, mode: result.mode },
    'bridged delete broadcast'
  );
  return { ok: true, trx_id: result.trxId, l1_author: gate.account, permlink: req.permlink, mode: result.mode };
}
