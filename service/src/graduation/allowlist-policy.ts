import { deploymentRewards, nameOfDid, type GraduationPolicy, type PolicyDeps } from './policy';

/** Eligible when the lite name is on LITE_GATEWAY_GRADUATION_ALLOWLIST; rewards are reported, not required. */
export function createAllowlistPolicy(deps: PolicyDeps): GraduationPolicy {
  const allowed = new Set(deps.cfg.graduation.allowlist);
  return {
    name: 'allowlist',
    async eligible(did) {
      const eligible = allowed.has(nameOfDid(did));
      return {
        eligible,
        reason: eligible ? 'allowlisted' : 'not_allowlisted',
        rewardsMilliHbd: await deploymentRewards(deps, did),
        thresholdMilliHbd: null
      };
    },
    async onGraduated(did, account) {
      deps.log.info({ did, account }, 'graduated under the allow-list policy');
    }
  };
}
