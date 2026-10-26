import { isValidLiteName, liteDid, type LiteGraduationView } from '@hiveio/lite-account';
import { toNumber } from '../chain/amounts';
import { liteLinkedAccount, liteNameExists } from '../db/haf';
import { fail } from '../errors';
import type { GraduationDeps } from './create';

/**
 * GET /names/{name}/graduation: the policy's verdict on the lite account, unless it is linked
 * already (then not eligible, reason `already_linked`). not_found for an unknown lite name.
 */
export async function graduationStatus(deps: GraduationDeps, name: string): Promise<LiteGraduationView> {
  if (!isValidLiteName(name) || !(await liteNameExists(deps.db, name))) fail('not_found', `no lite account ${name}`);
  const [linked, eligibility] = await Promise.all([
    liteLinkedAccount(deps.db, name),
    deps.policy.eligible(liteDid(name))
  ]);
  const { thresholdMilliHbd } = eligibility;
  return {
    ok: true,
    name,
    eligible: linked === undefined && eligibility.eligible,
    reason: linked === undefined ? eligibility.reason : 'already_linked',
    policy: deps.policy.name,
    rewards_hbd: toNumber(eligibility.rewardsMilliHbd),
    threshold_hbd: thresholdMilliHbd === null ? null : toNumber(thresholdMilliHbd),
    linked_account: linked ?? null
  };
}
