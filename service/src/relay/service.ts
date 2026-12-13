import { liteDid, tombstoneContent, type CommentContent } from '@hiveio/lite-account';
import type { CaptchaVerifier } from '../captcha';
import { isDeleteRefusal, type Broadcaster } from '../chain/bridge';
import type { L2Envelope } from '../chain/hive';
import type { GateKey, GatewayConfig } from '../config';
import type { Db } from '../db/client';
import { claimGateway, releaseGateway, type PostKind } from '../db/gateways';
import { bridgedPostIndexed, l1AccountExists, l1CommentOperationExists, liteNameExists } from '../db/haf';
import { consumeQuota, markRegistered, refundQuota, touchIdentity, type IdentityState } from '../db/identities';
import {
  bookPost,
  dropBooking,
  findPost,
  markBroadcast,
  markDeleted,
  markEdited,
  type DeleteMode,
  type PostRow
} from '../db/posts';
import type { RelayedDigest } from '../db/relayed-digests';
import { fail, GatewayError, shortErrorMessage } from '../errors';
import type { Logger } from '../logger';
import type { RelayDeleteRequest, RelayEditRequest, RelayNewRequest } from '../schema';
import { requireAuthority } from './authority';
import { recordRelayed, relayedDigest, releaseDigests, requireNotRelayed } from './replay';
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
 * retry_after; with the root-post queue on, relayRootPost queues the post instead).
 */
export async function claimWithWait(deps: RelayDeps, account: string, kind: PostKind): Promise<Date | null> {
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

export async function requireNotBanned(deps: RelayDeps, did: string): Promise<IdentityState> {
  const identity = await touchIdentity(deps.db, did);
  if (identity.banned) fail('banned', identity.bannedReason ?? 'this identity is banned on this gateway');
  return identity;
}

/** hived's block interval: how long until lite_account indexes a registration just broadcast. */
const BLOCK_INTERVAL_S = 3;

/**
 * Registration policy for a first post: name availability in BOTH namespaces -- the lite
 * registry and L1 accounts -- so a lite name can later be carried over at graduation. Without
 * register_tx the account must already be indexed by the lite_account app (`indexed`): an
 * account relayed by us moments ago has no authority to check yet, so relay_unavailable asks
 * the client to retry once it is indexed.
 */
async function checkRegistration(
  deps: RelayDeps,
  req: RelayNewRequest,
  identity: IdentityState,
  indexed: boolean
): Promise<void> {
  const name = req.attester;
  if (req.register_tx) {
    if (identity.registered || indexed) fail('name_taken', `lite name ${name} is already registered`);
    if (await l1AccountExists(deps.db, name)) fail('name_taken', `${name} is an existing Hive account`);
  } else if (!indexed) {
    if (!identity.registered)
      fail('not_found', `lite account ${name} is not registered; include register_tx on the first post`);
    fail('relay_unavailable', `lite_account has not indexed ${name} yet`, BLOCK_INTERVAL_S);
  }
}

/** A first post (register_tx) needs a valid CAPTCHA token when the deployment requires one. */
export async function requireCaptcha(deps: RelayDeps, req: RelayNewRequest, ip: string): Promise<void> {
  if (req.register_tx && deps.captcha.required && !(await deps.captcha.verify(req.captcha_token, ip))) {
    fail(req.captcha_token ? 'captcha_failed' : 'captcha_required', 'registration needs a valid CAPTCHA token');
  }
}

/**
 * A new post that passed every check that writes nothing: bound to its gate, validated, its
 * signer allowed, its permlink free. `indexed`: lite_account knows the attester; `digest`: the
 * attestation's replay-store key.
 */
export type AdmittedNew = {
  gate: GateKey;
  kind: PostKind;
  did: string;
  permlink: string;
  signer: string;
  indexed: boolean;
  digest: RelayedDigest;
};

/** Whether the gate's comment exists on chain, and which source said so (undefined: it does not). */
async function chainComment(
  deps: RelayDeps,
  gate: string,
  permlink: string
): Promise<'lite_posts' | 'haf' | undefined> {
  // lite_posts answers without the wider HAF read when it indexed the comment, but it indexes
  // only marker-carrying gate comments (and lags head), so only HAF's operations can say the
  // permlink is free. HAF misses a comment broadcast to hived but not yet in a synced block;
  // this gateway's own such posts are booked (findPost), so only a comment the gate sent
  // elsewhere within the last block or so can slip past.
  if (await bridgedPostIndexed(deps.db, gate, permlink)) return 'lite_posts';
  let exists: boolean;
  try {
    exists = await l1CommentOperationExists(deps.db, gate, permlink);
  } catch (error) {
    deps.log.error({ err: error, gate, permlink }, "HAF did not answer the gate's comment operations");
    return fail('relay_unavailable', 'cannot check the permlink against HAF; retry shortly');
  }
  return exists ? 'haf' : undefined;
}

/**
 * A new post may only create its permlink: hived applies a comment_operation on an existing
 * (author, permlink) with the same parent as an edit, whoever's attestation travels with it.
 * Any post this gateway booked there refuses it (a live post of the same lite account is
 * edited through /edit; a deleted one stays retired, so a replayed attestation cannot bring it
 * back), and so does any comment of the gate on chain.
 */
async function requireFreePermlink(deps: RelayDeps, gate: string, did: string, permlink: string): Promise<void> {
  const where = `@${gate}/${permlink}`;
  const post = await findPost(deps.db, gate, permlink);
  if (post?.deleted_at) fail('permlink_taken', `${where} was deleted; a new post needs a new permlink`);
  if (post?.did === did) fail('permlink_taken', `${where} is already this account's post; change it with /edit`);
  if (post) fail('permlink_taken', `${where} belongs to another lite account`);
  const source = await chainComment(deps, gate, permlink);
  if (source) {
    deps.log.info({ gate, permlink, source }, 'new post refused: the permlink is a comment on chain');
    fail('permlink_taken', `${where} is an existing comment`);
  }
}

/**
 * The checks of a new root post or reply that write nothing: the gate it is bound to, the
 * root/reply shape, the package's validation, the attestation signer's authority (an existing
 * account's posting authority; a first post's register_tx is the authority the package already
 * checked) and the permlink's ownership. Whether the attestation was relayed before is the
 * caller's check (admitNew, or the queue's dequeue of the queued attestation).
 */
export async function admitPost(deps: RelayDeps, req: RelayNewRequest, kind: PostKind): Promise<AdmittedNew> {
  const gate = gateFor(deps, signedGateAccount(req.attest_tx));
  if (kind === 'root' && req.comment.parent_author !== '')
    fail('invalid_request', 'a root post has an empty parent_author');
  if (kind === 'reply' && req.comment.parent_author === '') fail('invalid_request', 'a reply names its parent_author');
  const validated = validateNew(req, gate.account, deps.cfg);
  const did = liteDid(req.attester);
  const indexed = await liteNameExists(deps.db, req.attester);
  if (indexed && !req.register_tx) await requireAuthority(deps, did, [validated.signer], ['posting']);
  await requireFreePermlink(deps, gate.account, did, validated.permlink);
  const digest = relayedDigest(req.attest_tx, deps.cfg.chainId);
  return { gate, kind, did, permlink: validated.permlink, signer: validated.signer, indexed, digest };
}

/** admitPost, and an attestation relayed before is replayed. The CAPTCHA (requireCaptcha) comes next. */
export async function admitNew(deps: RelayDeps, req: RelayNewRequest, kind: PostKind): Promise<AdmittedNew> {
  const admitted = await admitPost(deps, req, kind);
  await requireNotRelayed(deps.db, [admitted.digest]);
  return admitted;
}

/** Ban and registration policy: the first step that writes (the identity row). */
export async function requirePolicy(deps: RelayDeps, req: RelayNewRequest, a: AdmittedNew): Promise<void> {
  const identity = await requireNotBanned(deps, a.did);
  await checkRegistration(deps, req, identity, a.indexed);
}

/**
 * Charge the post, in one transaction: its attestation is recorded as relayed (replayed if a
 * concurrent request recorded it first) and counted against its identity's daily quota. Give
 * both back with refundNew when it does not go out.
 */
export async function chargeNew(deps: RelayDeps, a: AdmittedNew): Promise<void> {
  const limit = a.kind === 'root' ? deps.cfg.quota.rootPerDay : deps.cfg.quota.repliesPerDay;
  await deps.db.withTransaction(async (tx) => {
    await recordRelayed(tx, [a.digest]);
    if (!(await consumeQuota(tx, a.did, a.kind, limit)))
      fail('quota_exceeded', `daily ${a.kind} quota of ${limit} reached`);
  });
}

/** Give back what chargeNew took. */
export async function refundNew(deps: RelayDeps, a: AdmittedNew): Promise<void> {
  await deps.db.withTransaction(async (tx) => {
    await refundQuota(tx, a.did, a.kind);
    await releaseDigests(tx, [a.digest]);
  });
}

/**
 * Book an admitted post's permlink, then broadcast it through its claimed gate slot and return
 * the trx id. The permlink was free at admission, but the slot wait leaves time for another
 * post to take it: such a post's booking refuses this one (permlink_taken). On either failure
 * the slot is given back and nothing stays booked; the quota is the caller's.
 */
export async function broadcastNew(
  deps: RelayDeps,
  a: AdmittedNew,
  req: RelayNewRequest,
  previous: Date | null
): Promise<string> {
  const booked = await bookPost(deps.db, {
    l1Author: a.gate.account,
    permlink: a.permlink,
    did: a.did,
    kind: a.kind,
    pool: a.gate.pool,
    parentAuthor: req.comment.parent_author,
    parentPermlink: req.comment.parent_permlink,
    attestSigner: a.signer
  });
  if (!booked) {
    await releaseGateway(deps.db, a.gate.account, a.kind, previous);
    deps.log.info(
      { did: a.did, gate: a.gate.account, permlink: a.permlink },
      'new post refused: permlink taken meanwhile'
    );
    fail('permlink_taken', `@${a.gate.account}/${a.permlink} was taken by another post meanwhile`);
  }
  const l2 = req.register_tx ? [req.register_tx, req.attest_tx] : [req.attest_tx];
  try {
    return await deps.broadcaster.bridgedComment(
      a.gate,
      { kind: a.kind, attester: req.attester, permlink: a.permlink, content: req.comment },
      l2
    );
  } catch (error) {
    await dropBooking(deps.db, a.gate.account, a.permlink);
    await releaseGateway(deps.db, a.gate.account, a.kind, previous);
    deps.log.error({ err: error, did: a.did, gate: a.gate.account, kind: a.kind }, 'bridged comment broadcast failed');
    throw broadcastError(error);
  }
}

/** Complete a broadcast post's booking (its trx id, the registration) and answer its on-chain location. */
export async function recordNew(
  deps: RelayDeps,
  a: AdmittedNew,
  req: RelayNewRequest,
  trxId: string
): Promise<RelayOk> {
  await markBroadcast(deps.db, a.gate.account, a.permlink, trxId);
  if (req.register_tx) await markRegistered(deps.db, a.did, trxId);
  deps.log.info(
    { trxId, did: a.did, gate: a.gate.account, kind: a.kind, permlink: a.permlink },
    'bridged comment broadcast'
  );
  return { ok: true, trx_id: trxId, l1_author: a.gate.account, permlink: a.permlink };
}

/** Broadcast and record a post whose charge and slot are taken; a post not broadcast refunds the charge. */
export async function relayClaimed(
  deps: RelayDeps,
  a: AdmittedNew,
  req: RelayNewRequest,
  previous: Date | null
): Promise<RelayOk> {
  let trxId: string;
  try {
    trxId = await broadcastNew(deps, a, req, previous);
  } catch (error) {
    await refundNew(deps, a);
    throw error;
  }
  return recordNew(deps, a, req, trxId);
}

/**
 * A new root post or reply through the gate the client signed for (root posts: see
 * relayRootPost). The checks that write nothing come first, then the CAPTCHA, then the policy
 * (the identity row), then the charge and the gate slot.
 */
export async function relayNew(deps: RelayDeps, req: RelayNewRequest, kind: PostKind, ip: string): Promise<RelayOk> {
  const admitted = await admitNew(deps, req, kind);
  await requireCaptcha(deps, req, ip);
  await requirePolicy(deps, req, admitted);
  await chargeNew(deps, admitted);
  let previous: Date | null;
  try {
    previous = await claimWithWait(deps, admitted.gate.account, kind);
  } catch (error) {
    await refundNew(deps, admitted);
    throw error;
  }
  return relayClaimed(deps, admitted, req, previous);
}

/**
 * Record an edit's or delete's L2 transactions as relayed (replayed if one was recorded
 * meanwhile), then take the gate's reply slot; a slot not taken gives the digests back.
 */
async function claimRelayed(deps: RelayDeps, gate: string, digests: RelayedDigest[]): Promise<Date | null> {
  await deps.db.withTransaction((tx) => recordRelayed(tx, digests));
  try {
    return await claimWithWait(deps, gate, 'reply');
  } catch (error) {
    await releaseDigests(deps.db, digests);
    throw error;
  }
}

async function ownedPost(deps: RelayDeps, did: string, l1Author: string, permlink: string): Promise<PostRow> {
  const post = await findPost(deps.db, l1Author, permlink);
  if (!post || post.deleted_at) fail('not_found', `no live bridged post at @${l1Author}/${permlink} from this gateway`);
  if (post.trx_id === null) fail('not_found', `@${l1Author}/${permlink} is not broadcast yet`);
  if (post.did !== did) fail('not_owner', 'that post belongs to another lite account');
  return post;
}

/**
 * An edit: the gate re-posts the comment with the new content and the lite account's new
 * attestation; lite_posts treats it as a new version that is current once attested.
 * LITE_GATEWAY_ENABLE_EDITS=false turns edits and deletes off. The attestation must satisfy
 * the requesting lite account's posting authority (auth_failed) before its ownership of the
 * post is checked (not_owner); the key that attested the post does not matter. An attestation
 * relayed before is replayed: re-sent, it would roll a later edit back.
 */
export async function relayEdit(deps: RelayDeps, req: RelayEditRequest, _ip: string): Promise<RelayOk> {
  if (!deps.cfg.enableEdits) fail('edits_disabled', 'edits are disabled on this gateway');
  const gate = gateFor(deps, req.l1_author);
  const did = liteDid(req.attester);
  const validated = validateEdit(req, deps.cfg);
  await requireAuthority(deps, did, [validated.signer], ['posting']);
  const digests = [relayedDigest(req.attest_tx, deps.cfg.chainId)];
  await requireNotRelayed(deps.db, digests);
  const post = await ownedPost(deps, did, gate.account, req.permlink);
  if (post.kind === 'root' && req.comment.parent_author !== '')
    fail('invalid_request', 'a root post has an empty parent_author');
  await requireNotBanned(deps, did);

  // Edits are not new root posts for hived: only the reply interval / custom_json budget applies.
  const previous = await claimRelayed(deps, gate.account, digests);
  let trxId: string;
  try {
    trxId = await deps.broadcaster.bridgedComment(
      gate,
      { kind: post.kind, attester: req.attester, permlink: req.permlink, content: req.comment },
      [req.attest_tx]
    );
  } catch (error) {
    await releaseGateway(deps.db, gate.account, 'reply', previous);
    await releaseDigests(deps.db, digests);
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
 * before the gateway recorded parents cannot be tombstoned; their refusal is surfaced. The
 * retraction and the tombstone attestation must each satisfy the lite account's posting
 * authority, by any of its keys. A retraction relayed before is replayed (checked before the
 * ownership, which a delete that went out has ended).
 */
export async function relayDelete(deps: RelayDeps, req: RelayDeleteRequest, _ip: string): Promise<RelayDeleted> {
  if (!deps.cfg.enableEdits) fail('edits_disabled', 'deletes are disabled on this gateway');
  const gate = gateFor(deps, req.l1_author);
  const did = liteDid(req.attester);
  const signer = validateRetract(req, deps.cfg);
  await requireAuthority(deps, did, [signer], ['posting']);
  const retract = relayedDigest(req.retract_tx, deps.cfg.chainId);
  await requireNotRelayed(deps.db, [retract]);
  const post = await ownedPost(deps, did, gate.account, req.permlink);
  // Without a recorded parent there is no tombstone, so tombstone_attest_tx goes unused.
  const tombstone = tombstoneFor(post);
  const tombstoneSigner = tombstone ? validateTombstoneAttest(req, tombstone, deps.cfg) : undefined;
  if (tombstoneSigner) await requireAuthority(deps, did, [tombstoneSigner], ['posting']);
  await requireNotBanned(deps, did);

  const digests =
    tombstoneSigner && req.tombstone_attest_tx
      ? [retract, relayedDigest(req.tombstone_attest_tx, deps.cfg.chainId)]
      : [retract];
  // One reply slot covers the whole delete: a refused delete_comment never reached a block.
  const previous = await claimRelayed(deps, gate.account, digests);
  let result: { trxId: string; mode: DeleteMode };
  try {
    result = await deleteOrTombstone(deps, gate, req, post, tombstone);
  } catch (error) {
    await releaseGateway(deps.db, gate.account, 'reply', previous);
    await releaseDigests(deps.db, digests);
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
