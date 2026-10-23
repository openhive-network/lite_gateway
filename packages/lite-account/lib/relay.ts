import type { LiteAuthorityView } from './authority.js';
import type { CommentContent } from './digest.js';
import type { L2Transaction } from './ops.js';

/**
 * Frontend → relay contract for posting a bridged reply (instant-comment spec Part B,
 * M2 spec §2.2). The relay (gate account) broadcasts ONE L1 transaction:
 *   comment_operation (json_metadata[<posts app id>] = { attester, alg })
 *   + custom_json <account app id> [register_account]   (first post only, unsigned L2)
 *   + custom_json <posts app id>   [attest_post]        (signed by the lite posting key)
 * where the app ids are the relay's on-chain namespace (release: lite_account / lite_posts).
 */
export type LiteReplyRequest = {
  /** The lite account name claiming the comment (= the marker's attester). */
  attester: string;
  /** Exact comment content; the relay posts it byte-for-byte and re-derives content_hash. */
  comment: CommentContent;
  /** Present on the first post only. */
  register_tx?: L2Transaction;
  attest_tx: L2Transaction;
  /** Opaque per-browser id, for rate limiting only. */
  client_id?: string;
};

/** Edit of a bridged comment (POST /edit): same gate and permlink, new content, new attestation. */
export type LiteEditRequest = {
  attester: string;
  l1_author: string;
  permlink: string;
  comment: CommentContent;
  attest_tx: L2Transaction;
  client_id?: string;
};

/**
 * Delete of a bridged comment (POST /delete): the lite account's retract_post, and its
 * attestation of the tombstone content the gate blank-edits to when L1 refuses delete_comment.
 */
export type LiteDeleteRequest = {
  attester: string;
  l1_author: string;
  permlink: string;
  retract_tx: L2Transaction;
  tombstone_attest_tx?: L2Transaction;
  client_id?: string;
};

export type LiteReplyErrorCode =
  | 'invalid_request'
  | 'content_mismatch'
  | 'bad_signature'
  | 'rate_limited'
  | 'permlink_taken'
  | 'broadcast_failed'
  | 'relay_unavailable'
  | 'queue_not_ready'
  | 'queue_resign_required'
  | 'queue_expired'
  | 'too_large'
  | 'app_not_relayed'
  | 'method_not_relayed'
  | 'mixed_actors'
  | 'wrong_signer'
  | 'auth_failed'
  | 'not_found';

type LiteRelayFailure = { ok: false; code: LiteReplyErrorCode; message: string };
export type LiteRelayOk = { ok: true; trx_id: string; l1_author: string; permlink: string };

export type LiteReplyResponse = LiteRelayOk | LiteRelayFailure;

/**
 * Relay of a signed L2 transaction (POST /l2): the gateway broadcasts it unchanged as the
 * custom_json `json` under `tx.app`, signed on L1 by one of its gate accounts (`gate`).
 */
export type LiteL2RelayRequest = { tx: L2Transaction; client_id?: string };
export type LiteL2Relayed = { ok: true; trx_id: string; gate: string; app: string };

/** `l1_delete`: the gate's delete_comment landed; `tombstone`: L1 refused it and the gate blank-edited instead. */
export type LiteDeleteMode = 'l1_delete' | 'tombstone';
export type LiteDeleteResponse = (LiteRelayOk & { mode: LiteDeleteMode }) | LiteRelayFailure;

/**
 * The relay's 202 to a root post whose gate slot was taken: the post waits in the pool's
 * queue. `queue_id` is the ticket (keep it private: whoever holds it can post or cancel).
 */
export type LiteQueued = {
  ok: false;
  code: 'queued';
  queue_id: string;
  due_at: string;
  retry_after_s: number;
  message: string;
};

/** Why a queue entry ended without a post. */
export type LiteQueueReason = 'sign_window_elapsed' | 'wait_exceeded' | 'cancelled';

type LiteQueueEntryBase = { ok: true; id: string; due_at: string };

/** GET /queue/:id. `ready`: a gate is reserved until `ready_until`; sign for `gate_account` and post. */
export type LiteQueueEntry =
  | (LiteQueueEntryBase & { state: 'queued'; position: number; retry_after_s: number })
  | (LiteQueueEntryBase & { state: 'ready'; gate_account: string; ready_until: string })
  | (LiteQueueEntryBase & { state: 'done'; trx_id: string; l1_author: string; permlink: string })
  | (LiteQueueEntryBase & { state: 'expired' | 'cancelled'; reason: LiteQueueReason });

export class LiteRelayError extends Error {
  constructor(
    public readonly code: LiteReplyErrorCode,
    message: string,
    /** Set when a queued root post ended without being posted. */
    public readonly reason?: LiteQueueReason
  ) {
    super(message);
    this.name = 'LiteRelayError';
  }
}

function isRelayResponse<R extends { ok: true }, F extends { ok: false }>(value: unknown): value is R | F {
  return typeof value === 'object' && value !== null && 'ok' in value;
}

async function callRelay<R extends { ok: true }, F extends { ok: false } = LiteRelayFailure>(
  url: string,
  init?: RequestInit
): Promise<R | F> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw new LiteRelayError('relay_unavailable', error instanceof Error ? error.message : 'relay unreachable');
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!isRelayResponse<R, F>(payload)) {
    throw new LiteRelayError('relay_unavailable', `unexpected relay response (HTTP ${response.status})`);
  }
  return payload;
}

function postInit(request: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) };
}

async function relayOrThrow<R extends { ok: true }>(url: string, init?: RequestInit): Promise<R> {
  const payload = await callRelay<R>(url, init);
  if (!payload.ok) throw new LiteRelayError(payload.code, payload.message);
  return payload;
}

function postToRelay<R extends LiteRelayOk>(endpoint: string, request: unknown): Promise<R> {
  return relayOrThrow(endpoint, postInit(request));
}

/** POST the request to the relay; resolves with the on-chain location or throws LiteRelayError. */
export function postLiteReply(endpoint: string, request: LiteReplyRequest): Promise<LiteRelayOk> {
  return postToRelay(endpoint, request);
}

/**
 * POST a root post to the relay's `/post`. Resolves with the on-chain location, or with the
 * queue ticket when the gate's root slot was taken (hand it to waitForLiteQueue); throws
 * LiteRelayError on every other failure.
 */
export async function postLiteRootPost(endpoint: string, request: LiteReplyRequest): Promise<LiteRelayOk | LiteQueued> {
  const payload = await callRelay<LiteRelayOk, LiteRelayFailure | LiteQueued>(endpoint, postInit(request));
  if (payload.ok) return payload;
  if (payload.code === 'queued') return payload;
  throw new LiteRelayError(payload.code, payload.message);
}

function queueUrl(baseUrl: string, id: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/queue/${encodeURIComponent(id)}`;
}

/** GET a queued root post's state; throws LiteRelayError (e.g. an unknown id). */
export function getLiteQueueEntry(baseUrl: string, id: string): Promise<LiteQueueEntry> {
  return relayOrThrow(queueUrl(baseUrl, id));
}

/**
 * Post a `ready` queue entry. With `request` (re-signed for the entry's gate_account, same
 * comment) the relay posts that; without it the relay reuses the original request if its
 * attestation is still good for the reserved gate, else throws `queue_resign_required`.
 */
export function postLiteQueued(baseUrl: string, id: string, request?: LiteReplyRequest): Promise<LiteRelayOk> {
  return relayOrThrow(`${queueUrl(baseUrl, id)}/post`, postInit(request ?? {}));
}

/** Cancel a queued or ready entry; resolves with its (cancelled) state. */
export function cancelLiteQueued(baseUrl: string, id: string): Promise<LiteQueueEntry> {
  return relayOrThrow(queueUrl(baseUrl, id), { method: 'DELETE' });
}

/** POST an edit to the relay's `/edit`; resolves with the on-chain location or throws LiteRelayError. */
export function postLiteEdit(endpoint: string, request: LiteEditRequest): Promise<LiteRelayOk> {
  return postToRelay(endpoint, request);
}

/**
 * POST a delete to the relay's `/delete`; resolves with the on-chain location and how the
 * comment was removed (`mode`), or throws LiteRelayError.
 */
export function postLiteDelete(
  endpoint: string,
  request: LiteDeleteRequest
): Promise<Extract<LiteDeleteResponse, { ok: true }>> {
  return postToRelay(endpoint, request);
}

/**
 * POST a lite-signed L2 transaction (e.g. lite_social ops from buildSocialOp, signed with
 * signL2Operations) to the gateway's `/l2`. Resolves with the L1 transaction id and the gate
 * that carried it, or throws LiteRelayError (`app_not_relayed`, `method_not_relayed`,
 * `auth_failed`, `rate_limited`, ...). A gateway relays only did:lite actors.
 */
export function relayL2(gateway: string, tx: L2Transaction, clientId?: string): Promise<LiteL2Relayed> {
  const request: LiteL2RelayRequest = clientId === undefined ? { tx } : { tx, client_id: clientId };
  return relayOrThrow(`${gateway.replace(/\/+$/, '')}/l2`, postInit(request));
}

/**
 * GET a lite account's current authority (`/names/{name}/authority`): the `current` the
 * authority builders (enrollRoot, addDevice, renewDevice, removeDevice) restate. Throws
 * LiteRelayError (`not_found` for an unknown name).
 */
export function readAuthority(gateway: string, name: string): Promise<LiteAuthorityView> {
  return relayOrThrow(`${gateway.replace(/\/+$/, '')}/names/${encodeURIComponent(name)}/authority`);
}
