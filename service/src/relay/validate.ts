import {
  type CommentContent,
  l2Digest,
  LiteRelayValidationError,
  recoverPublicKey,
  validateLiteReply,
  type RelayRequest,
  type ValidatedReply
} from '@hiveio/lite-account';
import type { GatewayConfig } from '../config';
import { fail, GatewayError } from '../errors';
import type { L2TransactionInput, RelayDeleteRequest, RelayEditRequest, RelayNewRequest } from '../schema';

type Cfg = Pick<GatewayConfig, 'chainId' | 'apps' | 'maxExpirationMinutes' | 'maxBodyBytes'>;

function rethrow(error: unknown): never {
  if (error instanceof LiteRelayValidationError) throw new GatewayError(error.code, error.message);
  throw error;
}

/** The gate the client signed for: attest_post.l1_author of the first operation. */
export function signedGateAccount(tx: L2TransactionInput): string | undefined {
  const l1 = tx.operations[0]?.args.l1_author;
  return typeof l1 === 'string' ? l1 : undefined;
}

function toRelayRequest(req: RelayNewRequest | RelayEditRequest): RelayRequest {
  const r: RelayRequest = { attester: req.attester, comment: req.comment, attest_tx: req.attest_tx };
  if ('register_tx' in req && req.register_tx) r.register_tx = req.register_tx;
  return r;
}

/** A new post or reply: the package's pure checks against the gate the client signed for. */
export function validateNew(req: RelayNewRequest, gateAccount: string, cfg: Cfg, nowMs = Date.now()): ValidatedReply {
  try {
    return validateLiteReply(toRelayRequest(req), { gateAccount, ...cfg, nowMs });
  } catch (error) {
    return rethrow(error);
  }
}

/** An edit: same checks against the post's own gate, and the attestation must name the edited permlink. */
export function validateEdit(req: RelayEditRequest, cfg: Cfg, nowMs = Date.now()): ValidatedReply {
  let validated: ValidatedReply;
  try {
    validated = validateLiteReply(toRelayRequest(req), { gateAccount: req.l1_author, ...cfg, nowMs });
  } catch (error) {
    return rethrow(error);
  }
  if (validated.permlink !== req.permlink) fail('invalid_request', 'attest_post.permlink must be the edited post');
  return validated;
}

function checkExpiration(expiration: string, maxMinutes: number, nowMs: number): void {
  const expMs = Date.parse(`${expiration}Z`);
  if (Number.isNaN(expMs)) fail('invalid_request', 'unparseable expiration');
  if (expMs <= nowMs) fail('invalid_request', 'L2 transaction already expired');
  if (expMs - nowMs > maxMinutes * 60_000) fail('invalid_request', `expiration exceeds ${maxMinutes} minutes`);
}

/**
 * A delete: `retract_post { author, l1_author, permlink }` under the posts app, signed once by
 * the lite account. Returns the signer; the caller compares it with the key that attested the post.
 */
export function validateRetract(req: RelayDeleteRequest, cfg: Cfg, nowMs = Date.now()): string {
  const tx = req.retract_tx;
  if (tx.app !== cfg.apps.posts) fail('invalid_request', `retract_tx.app must be ${cfg.apps.posts}`);
  checkExpiration(tx.expiration, cfg.maxExpirationMinutes, nowMs);
  const [op] = tx.operations;
  if (tx.operations.length !== 1 || !op || op.method !== 'retract_post') {
    fail('invalid_request', 'retract_tx must carry exactly one retract_post');
  }
  if (op.args.author !== req.attester) fail('invalid_request', 'retract_post.author must equal attester');
  if (op.args.l1_author !== req.l1_author) fail('invalid_request', 'retract_post.l1_author must equal l1_author');
  if (op.args.permlink !== req.permlink) fail('invalid_request', 'retract_post.permlink must equal permlink');
  if (tx.signatures.length !== 1) fail('bad_signature', 'retract_tx needs exactly one signature');
  const { signatures, ...signedFields } = tx;
  try {
    return recoverPublicKey(l2Digest(signedFields, cfg.chainId), signatures[0] ?? '');
  } catch (error) {
    return fail('bad_signature', error instanceof Error ? error.message : 'unrecoverable signature');
  }
}

/**
 * A delete's optional tombstone_attest_tx: one attest_post by the attester for this
 * (l1_author, permlink) over the tombstone content, signed by the key that signed retract_tx.
 * Any mismatch is invalid_request: it is an attachment to the delete, not a post of its own.
 */
export function validateTombstoneAttest(
  req: RelayDeleteRequest,
  tombstone: CommentContent,
  retractSigner: string,
  cfg: Cfg,
  nowMs = Date.now()
): void {
  const tx = req.tombstone_attest_tx;
  if (!tx) return;
  let validated: ValidatedReply;
  try {
    validated = validateLiteReply(
      { attester: req.attester, comment: tombstone, attest_tx: tx },
      { gateAccount: req.l1_author, ...cfg, nowMs }
    );
  } catch (error) {
    if (error instanceof LiteRelayValidationError) fail('invalid_request', `tombstone_attest_tx: ${error.message}`);
    throw error;
  }
  if (validated.permlink !== req.permlink)
    fail('invalid_request', 'tombstone_attest_tx: attest_post.permlink must equal permlink');
  if (validated.signer !== retractSigner)
    fail('invalid_request', 'tombstone_attest_tx must be signed by the key that signed retract_tx');
}
