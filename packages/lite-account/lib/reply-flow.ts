import { contentHash, type CommentContent } from './digest.js';
import { generateKeyPair } from './keys.js';
import {
  attestPostOp,
  DEFAULT_LITE_APP_IDS,
  l2Expiration,
  l2SignedFields,
  type LiteAppIds,
  registerAccountOp,
  retractPostOp,
  signL2Transaction,
  singleKeyAuthority,
  unsignedL2Transaction
} from './ops.js';
import { mintPermlink } from './permlink.js';
import {
  getLiteQueueEntry,
  LiteRelayError,
  postLiteQueued,
  type LiteDeleteRequest,
  type LiteEditRequest,
  type LiteQueued,
  type LiteQueueEntry,
  type LiteRelayOk,
  type LiteReplyRequest
} from './relay.js';
import { tombstoneContent } from './tombstone.js';

/** A device-held lite identity: owner + posting keys (distinct, per spec §A.3) and its registration state. */
export type LiteIdentity = {
  name: string;
  ownerPublicKey: string;
  postingPublicKey: string;
  ownerWif: string;
  postingWif: string;
  /** True once a register_account for this name has been broadcast. */
  registered: boolean;
  createdAt: string;
};

export function createLiteIdentity(name: string, nowMs = Date.now()): LiteIdentity {
  const owner = generateKeyPair();
  const posting = generateKeyPair();
  return {
    name,
    ownerPublicKey: owner.publicKey,
    postingPublicKey: posting.publicKey,
    ownerWif: owner.wif,
    postingWif: posting.wif,
    registered: false,
    createdAt: new Date(nowMs).toISOString()
  };
}

export type BuildLiteReplyParams = {
  identity: LiteIdentity;
  /** The relay's gate account (attest_post.l1_author). */
  gateAccount: string;
  chainId: string;
  comment: CommentContent;
  /** The relay's on-chain namespace (defaults to the release ids). */
  apps?: LiteAppIds;
  expirationMinutes?: number;
  clientId?: string;
  nowMs?: number;
};

export type BuiltLiteReply = { request: LiteReplyRequest; permlink: string; contentHash: string };

/**
 * Everything the browser does for one reply: hash the exact content, mint the permlink,
 * sign attest_post with the posting key, and (first post only) attach the unsigned
 * register_account. The relay re-derives and checks all of it (relay-validate.ts).
 */
export function buildLiteReplyRequest(p: BuildLiteReplyParams): BuiltLiteReply {
  const hash = contentHash(p.comment, p.chainId);
  const permlink = mintPermlink(p.comment, hash);
  const expiration = l2Expiration(p.expirationMinutes ?? 10, p.nowMs);
  const apps = p.apps ?? DEFAULT_LITE_APP_IDS;
  const attest = signL2Transaction(
    l2SignedFields(
      apps.posts,
      [attestPostOp({ author: p.identity.name, l1Author: p.gateAccount, permlink, contentHash: hash })],
      expiration
    ),
    p.chainId,
    [p.identity.postingWif]
  );
  const request: LiteReplyRequest = { attester: p.identity.name, comment: p.comment, attest_tx: attest };
  if (p.clientId) request.client_id = p.clientId;
  if (!p.identity.registered) {
    request.register_tx = unsignedL2Transaction(
      l2SignedFields(
        apps.account,
        [
          registerAccountOp(
            p.identity.name,
            singleKeyAuthority(p.identity.ownerPublicKey),
            singleKeyAuthority(p.identity.postingPublicKey)
          )
        ],
        expiration
      )
    );
  }
  return { request, permlink, contentHash: hash };
}

/** Where an existing bridged comment lives on L1, and the signing context for changing it. */
type ExistingPostParams = {
  identity: LiteIdentity;
  /** The gate account that posted the comment (its L1 author). */
  l1Author: string;
  permlink: string;
  chainId: string;
  apps?: LiteAppIds;
  expirationMinutes?: number;
  clientId?: string;
  nowMs?: number;
};

function signAttest(p: ExistingPostParams, content: CommentContent, expiration: string) {
  const hash = contentHash(content, p.chainId);
  const tx = signL2Transaction(
    l2SignedFields(
      (p.apps ?? DEFAULT_LITE_APP_IDS).posts,
      [attestPostOp({ author: p.identity.name, l1Author: p.l1Author, permlink: p.permlink, contentHash: hash })],
      expiration
    ),
    p.chainId,
    [p.identity.postingWif]
  );
  return { tx, hash };
}

export type BuildLiteEditParams = ExistingPostParams & {
  /** The new content; its parent must be the comment's own (hived does not move comments). */
  content: CommentContent;
};

export type BuiltLiteEdit = { request: LiteEditRequest; contentHash: string };

/** An edit: attest_post over the new content for the SAME permlink (no minting, no registration). */
export function buildLiteEditRequest(p: BuildLiteEditParams): BuiltLiteEdit {
  const { tx, hash } = signAttest(p, p.content, l2Expiration(p.expirationMinutes ?? 10, p.nowMs));
  const request: LiteEditRequest = {
    attester: p.identity.name,
    l1_author: p.l1Author,
    permlink: p.permlink,
    comment: p.content,
    attest_tx: tx
  };
  if (p.clientId) request.client_id = p.clientId;
  return { request, contentHash: hash };
}

export type BuildLiteDeleteParams = ExistingPostParams & {
  /** The comment's parent ('' and its category for a root post), for the tombstone content. */
  parentAuthor: string;
  parentPermlink: string;
};

export type BuiltLiteDelete = { request: LiteDeleteRequest };

/**
 * A delete: retract_post, plus attest_post over the tombstone content so that, if L1 refuses
 * delete_comment and the gateway blank-edits instead, the tombstone is the user's attested version.
 */
export function buildLiteDeleteRequest(p: BuildLiteDeleteParams): BuiltLiteDelete {
  const expiration = l2Expiration(p.expirationMinutes ?? 10, p.nowMs);
  const retract = signL2Transaction(
    l2SignedFields(
      (p.apps ?? DEFAULT_LITE_APP_IDS).posts,
      [retractPostOp({ author: p.identity.name, l1Author: p.l1Author, permlink: p.permlink })],
      expiration
    ),
    p.chainId,
    [p.identity.postingWif]
  );
  const { tx } = signAttest(p, tombstoneContent(p.parentAuthor, p.parentPermlink), expiration);
  const request: LiteDeleteRequest = {
    attester: p.identity.name,
    l1_author: p.l1Author,
    permlink: p.permlink,
    retract_tx: retract,
    tombstone_attest_tx: tx
  };
  if (p.clientId) request.client_id = p.clientId;
  return { request };
}

export type WaitForLiteQueueOptions = {
  /**
   * Sign the SAME comment again for the reserved gate: `buildLiteReplyRequest` with this
   * `gateAccount` (the relay refuses a request whose content differs from the queued one).
   */
  resign: (gateAccount: string) => LiteReplyRequest | Promise<LiteReplyRequest>;
  /** Upper bound of the polling interval in ms (default 5000); the relay's retry_after_s sets it below that. */
  pollMs?: number;
  signal?: AbortSignal;
};

const MIN_POLL_MS = 250;

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Post a ready entry: the relay reuses the original attestation when it can, else the client re-signs. */
async function postReady(
  baseUrl: string,
  entry: Extract<LiteQueueEntry, { state: 'ready' }>,
  resign: WaitForLiteQueueOptions['resign']
): Promise<LiteRelayOk> {
  try {
    return await postLiteQueued(baseUrl, entry.id);
  } catch (error) {
    if (!(error instanceof LiteRelayError) || error.code !== 'queue_resign_required') throw error;
  }
  return postLiteQueued(baseUrl, entry.id, await resign(entry.gate_account));
}

/**
 * Follow a queued root post (the `LiteQueued` answer of postLiteRootPost) to its end: poll
 * the relay, and when a gate is reserved for it, post it (re-signing through `resign` if the
 * relay asks). Resolves with the on-chain location. Throws LiteRelayError with `reason` set
 * when the entry expired (`queue_expired`) or was cancelled (`queue_not_ready`), and the
 * relay's error if posting the ready entry fails twice. Rejects with the signal's reason on abort.
 */
export async function waitForLiteQueue(
  baseUrl: string,
  queued: LiteQueued,
  opts: WaitForLiteQueueOptions
): Promise<LiteRelayOk> {
  const cap = opts.pollMs ?? 5000;
  let retryAfterS = queued.retry_after_s;
  let failedPosts = 0;
  for (;;) {
    await pause(Math.min(cap, Math.max(MIN_POLL_MS, retryAfterS * 1000)), opts.signal);
    const entry = await getLiteQueueEntry(baseUrl, queued.queue_id);
    retryAfterS = 0;
    switch (entry.state) {
      case 'queued':
        retryAfterS = entry.retry_after_s;
        break;
      case 'done':
        return { ok: true, trx_id: entry.trx_id, l1_author: entry.l1_author, permlink: entry.permlink };
      case 'expired':
        throw new LiteRelayError('queue_expired', `the queued post expired (${entry.reason})`, entry.reason);
      case 'cancelled':
        throw new LiteRelayError('queue_not_ready', 'the queued post was cancelled', entry.reason);
      case 'ready':
        try {
          return await postReady(baseUrl, entry, opts.resign);
        } catch (error) {
          // queue_not_ready / queue_expired: the entry moved on; the next poll says where to.
          if (!(error instanceof LiteRelayError)) throw error;
          if (error.code !== 'queue_not_ready' && error.code !== 'queue_expired') {
            failedPosts += 1;
            if (failedPosts > 1) throw error;
          }
        }
        break;
    }
  }
}
