/** The gateway's error codes (the `code` of every `{ ok: false }` answer but `queued`). */
export type LiteReplyErrorCode =
  | 'invalid_request'
  | 'content_mismatch'
  | 'bad_signature'
  | 'rate_limited'
  | 'permlink_taken'
  | 'replayed'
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
  | 'not_found'
  | 'name_taken'
  | 'name_invalid'
  | 'not_eligible'
  | 'graduation_disabled'
  | 'daily_cap'
  | 'creator_balance';

export type LiteRelayFailure = { ok: false; code: LiteReplyErrorCode; message: string };

/** Why a queued root post ended without a post. */
export type LiteQueueReason = 'sign_window_elapsed' | 'wait_exceeded' | 'cancelled';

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

export async function callRelay<R extends { ok: true }, F extends { ok: false } = LiteRelayFailure>(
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

export function postInit(request: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) };
}

export async function relayOrThrow<R extends { ok: true }>(url: string, init?: RequestInit): Promise<R> {
  const payload = await callRelay<R>(url, init);
  if (!payload.ok) throw new LiteRelayError(payload.code, payload.message);
  return payload;
}

/** `path` under the gateway's base URL (trailing slashes of the base ignored). */
export function gatewayPath(gateway: string, path: string): string {
  return `${gateway.replace(/\/+$/, '')}${path}`;
}
