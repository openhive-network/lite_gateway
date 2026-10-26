import { LITE_DID_PREFIX } from '@hiveio/lite-account';
import { parseUnits } from '../chain/amounts';
import type { L1 } from '../chain/l1';
import type { GatewayConfig, GraduationPolicyName } from '../config';
import type { Queryable } from '../db/client';
import { liteRewardsHbd } from '../db/haf';
import type { Logger } from '../logger';

/**
 * Whether a lite account may graduate here, and why. Amounts in milli-HBD: the account's
 * rewards through this deployment's pool accounts, and the threshold (null: none applies).
 */
export type Eligibility = {
  eligible: boolean;
  reason: string;
  rewardsMilliHbd: bigint;
  thresholdMilliHbd: bigint | null;
};

/**
 * The graduation policy seam: who may graduate (`eligible`), and what the policy records once a
 * DID did (`onGraduated`, after its link was broadcast). One implementation per
 * LITE_GATEWAY_GRADUATION_POLICY value, selected in policies.ts.
 */
export type GraduationPolicy = {
  readonly name: GraduationPolicyName;
  eligible(did: string): Promise<Eligibility>;
  onGraduated(did: string, account: string): Promise<void>;
};

export type PolicyDeps = { cfg: GatewayConfig; db: Queryable; l1: L1; log: Logger };

export function nameOfDid(did: string): string {
  return did.startsWith(LITE_DID_PREFIX) ? did.slice(LITE_DID_PREFIX.length) : did;
}

/** The DID's ledger total over every pool account of this deployment (milli-HBD). */
export async function deploymentRewards(deps: PolicyDeps, did: string): Promise<bigint> {
  const gates = deps.cfg.gates.map((g) => g.account);
  return parseUnits(await liteRewardsHbd(deps.db, nameOfDid(did), gates));
}
