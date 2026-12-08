import {
  type CommentContent,
  isValidLiteName,
  JcsError,
  l2Digest,
  LINK_METHOD,
  LITE_DID_PREFIX,
  LiteRelayValidationError,
  recoverPublicKey,
  UPDATE_AUTHORITY_METHOD,
  validateLiteReply,
  type RelayRequest,
  type ValidatedReply
} from '@hiveio/lite-account';
import type { GatewayConfig } from '../config';
import { fail, GatewayError } from '../errors';
import {
  linkKeysSchema,
  type L2RelayRequest,
  type L2TransactionInput,
  type LinkKeys,
  type RelayDeleteRequest,
  type RelayEditRequest,
  type RelayNewRequest
} from '../schema';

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
 * the lite account. Returns the signer; whether it satisfies the authority is the caller's check.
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
 * (l1_author, permlink) over the tombstone content. Returns its signer (undefined without one),
 * whose authority is the caller's check. Any mismatch is invalid_request: it is an attachment
 * to the delete, not a post of its own.
 */
export function validateTombstoneAttest(
  req: RelayDeleteRequest,
  tombstone: CommentContent,
  cfg: Cfg,
  nowMs = Date.now()
): string | undefined {
  const tx = req.tombstone_attest_tx;
  if (!tx) return undefined;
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
  return validated.signer;
}

/** Caps on a relayed L2 transaction (POST /l2): its JSON text and its operation count. */
export const L2_MAX_TX_BYTES = 16 * 1024;
export const L2_MAX_OPERATIONS = 10;

/**
 * A relayable L2 transaction: its one lite actor, its methods, the keys that signed it, the
 * roles its lite_account.update_authority operations edit (empty for any other transaction),
 * how many of its operations are lite_account links (owner-signed), and the L2 digest (hex) its
 * signatures cover.
 */
export type ValidatedL2 = {
  did: string;
  name: string;
  methods: string[];
  signers: string[];
  authorityRoles: string[];
  linkOps: number;
  digest: string;
};

type L2Op = L2RelayRequest['tx']['operations'][number];

/** The lite_account methods that name their lite account in `args.name` instead of `args.actor`. */
const NAMED_ACCOUNT_METHODS = [UPDATE_AUTHORITY_METHOD, LINK_METHOD];

/**
 * The DID an operation acts for: `args.actor`, except for lite_account's update_authority and
 * link, which name the lite account in `args.name`.
 */
function opActor(op: L2Op, namedOp: boolean): unknown {
  if (!namedOp) return op.args.actor;
  const name = op.args.name;
  return typeof name === 'string' ? `${LITE_DID_PREFIX}${name}` : undefined;
}

function l2Actor(actors: unknown[]): { did: string; name: string } {
  if (actors.some((a) => typeof a === 'string' && a.startsWith('did:hive:'))) {
    fail('wrong_signer', 'a did:hive actor signs and broadcasts its own custom_json; the gateway relays did:lite only');
  }
  const [first] = actors;
  if (
    typeof first !== 'string' ||
    !first.startsWith(LITE_DID_PREFIX) ||
    !isValidLiteName(first.slice(LITE_DID_PREFIX.length))
  ) {
    fail(
      'invalid_request',
      'every operation needs args.actor = did:lite:<name> (update_authority, link: args.name = <name>)'
    );
  }
  if (actors.some((a) => a !== first)) fail('mixed_actors', 'every operation must have the same actor');
  return { did: first, name: first.slice(LITE_DID_PREFIX.length) };
}

function authorityRole(op: L2Op): string {
  const role = op.args.role;
  if (typeof role !== 'string' || role === '') fail('invalid_request', 'update_authority needs args.role');
  return role;
}

function l2Signers(
  raw: Record<string, unknown>,
  signatures: string[],
  chainId: string
): { signers: string[]; digest: string } {
  if (signatures.length === 0) fail('auth_failed', 'the transaction carries no signature');
  const { signatures: _signatures, ...signedFields } = raw;
  let digest: string;
  try {
    digest = l2Digest(signedFields, chainId);
  } catch (error) {
    if (error instanceof JcsError) fail('invalid_request', error.message);
    throw error;
  }
  try {
    return { signers: [...new Set(signatures.map((sig) => recoverPublicKey(digest, sig)))], digest };
  } catch (error) {
    return fail('auth_failed', error instanceof Error ? error.message : 'unrecoverable signature');
  }
}

/**
 * The checks of POST /l2 that need no database: caps, the app/method allow-list, one did:lite
 * actor, expiration, and the signer keys recovered over the digest of `raw` (also returned, the
 * replay-store key) -- the transaction exactly as received and as it will be broadcast (`tx` is
 * its schema-checked view). Whether
 * those keys satisfy the actor's authorities is checked against lite_account afterwards.
 */
export function validateL2Relay(
  tx: L2RelayRequest['tx'],
  raw: Record<string, unknown>,
  cfg: Pick<GatewayConfig, 'chainId' | 'apps' | 'maxExpirationMinutes' | 'l2'>,
  nowMs = Date.now()
): ValidatedL2 {
  if (new TextEncoder().encode(JSON.stringify(raw)).length > L2_MAX_TX_BYTES)
    fail('too_large', `the transaction exceeds ${L2_MAX_TX_BYTES} bytes`);
  if (tx.operations.length > L2_MAX_OPERATIONS)
    fail('too_large', `the transaction carries more than ${L2_MAX_OPERATIONS} operations`);
  const allowed = Object.hasOwn(cfg.l2.apps, tx.app) ? cfg.l2.apps[tx.app] : undefined;
  if (!allowed) fail('app_not_relayed', `this gateway does not relay ${tx.app} transactions`);
  const methods = tx.operations.map((op) => op.method);
  const refused = methods.find((m) => !allowed.includes(m));
  if (refused !== undefined) fail('method_not_relayed', `this gateway does not relay ${tx.app}.${refused}`);
  const accountOp = (op: L2Op, methods: string[]): boolean =>
    tx.app === cfg.apps.account && methods.includes(op.method);
  const isAuthorityOp = (op: L2Op): boolean => accountOp(op, [UPDATE_AUTHORITY_METHOD]);
  const actor = l2Actor(tx.operations.map((op) => opActor(op, accountOp(op, NAMED_ACCOUNT_METHODS))));
  const authorityRoles = tx.operations.filter(isAuthorityOp).map(authorityRole);
  const linkOps = tx.operations.filter((op) => accountOp(op, [LINK_METHOD])).length;
  checkExpiration(tx.expiration, cfg.maxExpirationMinutes, nowMs);
  return { ...actor, methods, ...l2Signers(raw, tx.signatures, cfg.chainId), authorityRoles, linkOps };
}

/**
 * A graduation's link transaction: its lite actor and signers (as /l2 validates them), the new
 * L1 account and the keys it is created with.
 */
export type ValidatedLink = ValidatedL2 & { account: string; keys: LinkKeys };

/**
 * POST /graduate's `tx`: exactly one lite_account `link { name, account, keys }` under this
 * deployment's account app id, then every check of POST /l2 with link as the only relayable
 * method (whatever limits.l2.apps lists). Whether `account` is a valid, free L1 name, the keys'
 * grammar and the signers' authority are the caller's checks.
 */
export function validateGraduationLink(
  tx: L2RelayRequest['tx'],
  raw: Record<string, unknown>,
  cfg: Pick<GatewayConfig, 'chainId' | 'apps' | 'maxExpirationMinutes' | 'l2'>,
  nowMs = Date.now()
): ValidatedLink {
  if (tx.app !== cfg.apps.account) fail('invalid_request', `tx.app must be ${cfg.apps.account}`);
  const [op] = tx.operations;
  if (tx.operations.length !== 1 || op?.method !== LINK_METHOD)
    fail('invalid_request', `tx must carry exactly one ${LINK_METHOD} operation`);
  const account = op.args.account;
  if (typeof account !== 'string') fail('invalid_request', `${LINK_METHOD} needs args.account`);
  const keys = linkKeysSchema.safeParse(op.args.keys);
  if (!keys.success)
    fail('invalid_request', `${LINK_METHOD} needs args.keys = { owner, active, posting, memo } (public keys)`);
  const linkOnly = { ...cfg, l2: { ...cfg.l2, apps: { [cfg.apps.account]: [LINK_METHOD] } } };
  return { ...validateL2Relay(tx, raw, linkOnly, nowMs), account, keys: keys.data };
}
