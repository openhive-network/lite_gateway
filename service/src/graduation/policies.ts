import type { GraduationPolicyName } from '../config';
import { createAllowlistPolicy } from './allowlist-policy';
import type { GraduationPolicy, PolicyDeps } from './policy';
import { createRewardsPolicy } from './rewards-policy';

const POLICIES: Record<GraduationPolicyName, (deps: PolicyDeps) => GraduationPolicy> = {
  rewards: createRewardsPolicy,
  allowlist: createAllowlistPolicy
};

/** The policy LITE_GATEWAY_GRADUATION_POLICY names. */
export function createGraduationPolicy(deps: PolicyDeps): GraduationPolicy {
  return POLICIES[deps.cfg.graduation.policy](deps);
}
