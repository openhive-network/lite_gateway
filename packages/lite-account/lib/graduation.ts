import { gatewayPath, postInit, relayOrThrow } from './http.js';
import type { L2Operation, L2Transaction } from './ops.js';

/** The lite_account method that binds a lite account to the L1 account it graduated to (once). */
export const LINK_METHOD = 'link';

/** The new L1 account's public keys (the signer's, in the chain's public-key format). */
export type GraduationKeys = { owner: string; active: string; posting: string; memo: string };

/**
 * `link` (lite_account app): `name` graduated to the L1 account `account`, created with `keys`.
 * Sign it with the lite account's owner key; lite_account applies it once `account` exists on
 * L1 with exactly these keys.
 */
export function linkOp(name: string, account: string, keys: GraduationKeys): L2Operation {
  const { owner, active, posting, memo } = keys;
  return { method: LINK_METHOD, args: { name, account, keys: { owner, active, posting, memo } } };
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

/**
 * `POST /graduate`: `tx` is the lite account's owner-signed lite_account `link` transaction (one
 * linkOp naming the lite name, the new account and its keys). The gateway creates the account
 * with the keys of the signed link only.
 */
export type LiteGraduateRequest = { tx: L2Transaction };

/**
 * The gateway's 202: the account was created (`claimed`: from the creator's claimed-account
 * credit, `paid`: account_create at the fee) with `keys`. Compare `keys` with the signed link's
 * and read the account back (`database_api.find_accounts`) before reporting success.
 * `link_trx_id` is null when the link broadcast failed: relay the same `tx` again through `/l2`
 * (relayL2).
 */
export type LiteGraduated = {
  ok: true;
  account: string;
  keys: GraduationKeys;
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
 * `creator_balance`, `rate_limited`, `broadcast_failed`, ...). A lite account the gateway already
 * created an account for is `not_eligible` naming that account: relay its link through `/l2`.
 */
export function graduate(gatewayUrl: string, request: LiteGraduateRequest): Promise<LiteGraduated> {
  return relayOrThrow(gatewayPath(gatewayUrl, '/graduate'), postInit(request));
}
