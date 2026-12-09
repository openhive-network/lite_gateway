import { CONTENT_ALG, l2Digest } from './digest.js';
import type { JcsObject, JcsValue } from './jcs.js';
import { signDigest } from './sign.js';

/** Release app names = the custom_json ids the HAF apps listen on (= the in-body `app`). */
export const LITE_ACCOUNT_APP = 'lite_account';
export const LITE_POSTS_APP = 'lite_posts';
export const L2_VERSION = 1;

/**
 * The on-chain namespace a deployment uses. A test deployment runs under different ids
 * (e.g. lite_account_test / lite_posts_test) so the release never has to filter test
 * data out. The relay advertises its ids (GET /api/lite-reply) and the client builds with them.
 */
export type LiteAppIds = { account: string; posts: string };
export const DEFAULT_LITE_APP_IDS: LiteAppIds = { account: LITE_ACCOUNT_APP, posts: LITE_POSTS_APP };

export type L2Operation = { method: string; args: JcsObject };

/** The fields the L2 signature covers (everything but `signatures`). */
export type L2SignedFields = {
  app: string;
  version: number;
  operations: L2Operation[];
  expiration: string;
  nonce?: string;
};

export type L2Transaction = L2SignedFields & { signatures: string[] };

/**
 * Optional provenance of a key member, stored and returned verbatim by lite_account (at most
 * 2048 bytes in JCS form). Convention: `kind` (passkey / device / backup), `signer` (the
 * signer origin that holds the key) and `label`. Never a credential id.
 */
export type MemberMeta = JcsObject & { kind?: string; signer?: string; label?: string };

/**
 * A key member of an authority. `expires` (UTC, seconds, no zone: the l2Expiration format)
 * makes the member stop counting from that block time on; lite_account refuses it on owner.
 */
export type KeyMember = {
  member: { type: 'secp256k1'; value: string };
  weight: number;
  expires?: string;
  meta?: MemberMeta;
};
export type Authority = { weight_threshold: number; key_auths: KeyMember[]; account_auths: JcsValue[] };

/** L2 expiration timestamp: ISO-8601 seconds precision, UTC, no zone suffix (Hive style). */
export function l2Expiration(minutesFromNow = 10, nowMs = Date.now()): string {
  return new Date(nowMs + minutesFromNow * 60_000).toISOString().slice(0, 19);
}

export function l2SignedFields(
  app: string,
  operations: L2Operation[],
  expiration: string,
  nonce?: string
): L2SignedFields {
  const fields: L2SignedFields = { app, version: L2_VERSION, operations, expiration };
  if (nonce !== undefined) fields.nonce = nonce;
  return fields;
}

/** Sign the fields with each WIF (one signature per key) over the chain-bound digest. */
export function signL2Transaction(fields: L2SignedFields, chainId: string, wifs: string[]): L2Transaction {
  const digest = l2Digest(fields, chainId);
  return { ...fields, signatures: wifs.map((wif) => signDigest(digest, wif)) };
}

/**
 * Build the signed fields of `operations` under `app` and sign them with one key (the usual
 * case: a lite account's posting key). `expiration` is an l2Expiration() timestamp.
 */
export function signL2Operations(
  operations: L2Operation[],
  wif: string,
  app: string,
  expiration: string,
  chainId: string,
  nonce?: string
): L2Transaction {
  return signL2Transaction(l2SignedFields(app, operations, expiration, nonce), chainId, [wif]);
}

/** An L2 transaction authorized solely by the broadcaster's L1 signature (no L2 signatures). */
export function unsignedL2Transaction(fields: L2SignedFields): L2Transaction {
  return { ...fields, signatures: [] };
}

export function singleKeyAuthority(publicKey: string): Authority {
  return {
    weight_threshold: 1,
    key_auths: [{ member: { type: 'secp256k1', value: publicKey }, weight: 1 }],
    account_auths: []
  };
}

/** `register_account` (lite_account app): a new lite account with owner + posting roles. */
export function registerAccountOp(name: string, owner: Authority, posting: Authority): L2Operation {
  return { method: 'register_account', args: { name, owner, posting } };
}

export type AttestPostParams = {
  /** The lite account name (bare, without the did:lite: prefix). */
  author: string;
  /** The gate (broadcaster) account that authored the comment on L1. */
  l1Author: string;
  permlink: string;
  /** Hex digest from contentHash(). */
  contentHash: string;
};

/** `attest_post` (lite_posts app): the lite account claims a bridged comment. */
export function attestPostOp(p: AttestPostParams): L2Operation {
  return {
    method: 'attest_post',
    args: {
      author: p.author,
      l1_author: p.l1Author,
      permlink: p.permlink,
      content_hash: p.contentHash,
      content_alg: CONTENT_ALG
    }
  };
}

export type LiteBridgeMarker = { attester: string; alg: string };

/** The disavowal marker the gate puts in the comment's json_metadata (M2 spec §2.1). */
export function liteBridgeMarker(attester: string): LiteBridgeMarker {
  return { attester, alg: CONTENT_ALG };
}

/**
 * json_metadata of a bridged comment: the marker is keyed by the posts app id, so a
 * comment marked under a test namespace is invisible to the release lite_posts app.
 */
export function bridgedCommentMetadata(apps: LiteAppIds, attester: string, tags: string[]): Record<string, unknown> {
  return { tags, [apps.posts]: liteBridgeMarker(attester) };
}

/**
 * `register_gate` (lite_posts app): an L1 account declares itself a gate, optionally naming the
 * public base URL of the gateway that holds its posting key. Signed by its own L1 posting key.
 * Without `gatewayUrl` the op has no `gateway_url` key.
 */
export function registerGateOp(account: string, gatewayUrl?: string): L2Operation {
  return {
    method: 'register_gate',
    args: gatewayUrl === undefined ? { account } : { account, gateway_url: gatewayUrl }
  };
}

export type RetractPostParams = { author: string; l1Author: string; permlink: string };

/**
 * `retract_post` (lite_posts app, planned): the lite account asks for its bridged comment to be
 * deleted. The gateway deletes (or blank-edits) on L1; the L2 op makes the user's intent auditable
 * even when L1 refuses the delete. Authorized by (did:lite:author, posting).
 */
export function retractPostOp(p: RetractPostParams): L2Operation {
  return { method: 'retract_post', args: { author: p.author, l1_author: p.l1Author, permlink: p.permlink } };
}
