import { convert } from '../chain/amounts';
import { deploymentRewards, type GraduationPolicy, type PolicyDeps } from './policy';

/**
 * Eligible once the lite account's rewards through this deployment's pool accounts reach the
 * threshold: LITE_GATEWAY_GRADUATION_THRESHOLD_HBD, or the chain's median account creation fee
 * in HBD at the median price feed, read at each check.
 */
export function createRewardsPolicy(deps: PolicyDeps): GraduationPolicy {
  async function threshold(): Promise<bigint> {
    const configured = deps.cfg.graduation.thresholdMilliHbd;
    if (configured !== undefined) return configured;
    const { fee, median } = await deps.l1.economics();
    return convert(fee, median);
  }

  return {
    name: 'rewards',
    async eligible(did) {
      const [rewardsMilliHbd, thresholdMilliHbd] = await Promise.all([deploymentRewards(deps, did), threshold()]);
      const eligible = rewardsMilliHbd >= thresholdMilliHbd;
      return { eligible, reason: eligible ? 'rewards_reached' : 'below_threshold', rewardsMilliHbd, thresholdMilliHbd };
    },
    async onGraduated(did, account) {
      const rewards = await deploymentRewards(deps, did);
      deps.log.info({ did, account, rewardsMilliHbd: rewards.toString() }, 'graduated under the rewards policy');
    }
  };
}
