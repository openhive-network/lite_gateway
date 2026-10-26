import { gatewayPath, postInit, relayOrThrow } from './http.js';
import type { L2Operation, L2Transaction } from './ops.js';

/** The lite_account method that binds a lite account to the L1 account it graduated to (once). */
export const LINK_METHOD = 'link';

/**
 * `link` (lite_account app): `name` graduated to the L1 account `account`. Sign it with the lite
 * account's posting key; lite_account applies it once `account` exists on L1.
 */
export function linkOp(name: string, account: string): L2Operation {
  return { method: LINK_METHOD, args: { name, account } };
}

/** `GET /names/{name}/graduation`. Amounts in HBD; `threshold_hbd` is null when the policy has none. */
export type LiteGraduationView = {
  ok: true;
  name: string;
  eligible: boolean;
  /** Why (not) eligible, e.g. `rewards_reached`, `below_threshold`, `allowlisted`, `not_allowlisted`, `already_linked`. */
  reason: string;
  /** The gateway's graduation policy: `rewards` or `allowlist`. */
  policy: string;
  rewards_hbd: number;
  threshold_hbd: number | null;
  /** The L1 account the lite account is linked to, or null. */
  linked_account: string | null;
};

/** The new L1 account's public keys (the signer's, in the chain's public-key format). */
export type GraduationKeys = { owner: string; active: string; posting: string; memo?: string };

/**
 * `POST /graduate`: `tx` is the lite account's posting-signed lite_account `link` transaction
 * (one linkOp naming the lite name and the new account). The memo key is `memo_key`, else
 * `keys.memo`, else the posting key.
 */
export type LiteGraduateRequest = { tx: L2Transaction; keys: GraduationKeys; memo_key?: string };

/**
 * The gateway's 202: the account was created (`claimed`: from the creator's claimed-account
 * credit, `paid`: account_create at the fee). `link_trx_id` is null when the link broadcast
 * failed: relay the same `tx` again through `/l2` (relayL2).
 */
export type LiteGraduated = {
  ok: true;
  account: string;
  create_trx_id: string;
  link_trx_id: string | null;
  path: 'claimed' | 'paid';
};

/** GET a lite account's graduation eligibility; throws LiteRelayError (`not_found` for an unknown name). */
export function readGraduation(gatewayUrl: string, name: string): Promise<LiteGraduationView> {
  return relayOrThrow(gatewayPath(gatewayUrl, `/names/${encodeURIComponent(name)}/graduation`));
}

/**
 * POST a graduation. Resolves with the created account, or throws LiteRelayError
 * (`not_eligible`, `name_taken`, `name_invalid`, `graduation_disabled`, `daily_cap`,
 * `creator_balance`, `rate_limited`, `broadcast_failed`, ...).
 */
export function graduate(gatewayUrl: string, request: LiteGraduateRequest): Promise<LiteGraduated> {
  return relayOrThrow(gatewayPath(gatewayUrl, '/graduate'), postInit(request));
}
