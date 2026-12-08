import type { LiteReplyErrorCode } from '@hiveio/lite-account';

/** Error codes a gateway answers with: the package's client-facing codes plus the pool/quota/ownership ones. */
export type GatewayErrorCode =
  | LiteReplyErrorCode
  | 'pool_busy'
  | 'quota_exceeded'
  | 'banned'
  | 'wrong_gateway'
  | 'not_owner'
  | 'captcha_required'
  | 'captcha_failed'
  | 'edits_disabled';

const HTTP_STATUS: Record<GatewayErrorCode, number> = {
  invalid_request: 400,
  content_mismatch: 400,
  bad_signature: 400,
  rate_limited: 429,
  permlink_taken: 409,
  replayed: 409,
  broadcast_failed: 502,
  relay_unavailable: 503,
  pool_busy: 503,
  quota_exceeded: 429,
  banned: 403,
  wrong_gateway: 409,
  not_owner: 403,
  not_found: 404,
  name_taken: 409,
  captcha_required: 400,
  captcha_failed: 400,
  edits_disabled: 501,
  queue_not_ready: 409,
  queue_resign_required: 409,
  queue_expired: 410,
  too_large: 413,
  app_not_relayed: 403,
  method_not_relayed: 403,
  mixed_actors: 400,
  wrong_signer: 400,
  auth_failed: 403,
  not_eligible: 403,
  name_invalid: 400,
  graduation_disabled: 503,
  daily_cap: 429,
  creator_balance: 503
};

export class GatewayError extends Error {
  readonly status: number;
  constructor(
    readonly code: GatewayErrorCode,
    message: string,
    readonly retryAfterS?: number,
    /** The L1 account the refusal is about (not_eligible: the account a DID already graduated to). */
    readonly account?: string
  ) {
    super(message);
    this.name = 'GatewayError';
    this.status = HTTP_STATUS[code];
  }
}

export function fail(code: GatewayErrorCode, message: string, retryAfterS?: number): never {
  throw new GatewayError(code, message, retryAfterS);
}

export type ErrorBody = {
  ok: false;
  code: GatewayErrorCode;
  message: string;
  retry_after_s?: number;
  account?: string;
};

export function errorBody(e: GatewayError): ErrorBody {
  const body: ErrorBody = { ok: false, code: e.code, message: e.message };
  if (e.retryAfterS !== undefined) body.retry_after_s = e.retryAfterS;
  if (e.account !== undefined) body.account = e.account;
  return body;
}

/**
 * Node errors carry multi-kilobyte C++ dumps wrapped in generic "Non-typed Error during Wasm
 * call" / "0 exception: unspecified" lines; the client only needs the first line that says
 * something.
 */
export function shortErrorMessage(message: string): string {
  const generic = /^(Non-typed Error during Wasm call|\d+ exception: unspecified)/;
  const lines = message
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const informative = lines.find((l) => !generic.test(l) && !l.startsWith('{')) ?? lines[0] ?? 'broadcast failed';
  return informative.length > 200 ? `${informative.slice(0, 200)}…` : informative;
}
