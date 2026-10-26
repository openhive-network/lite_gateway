import type { ApiAccount, NaiAsset, operation } from '@hiveio/wax';
import { unitsOf } from './amounts';
import { broadcastSigned, type Chain } from './hive';

/** The parts of an L1 account graduation and the treasury pass read. Amounts in units (amounts.ts). */
export type L1Account = {
  name: string;
  hive: bigint;
  hbd: bigint;
  vests: bigint;
  rewardHive: bigint;
  rewardHbd: bigint;
  rewardVests: bigint;
  pendingClaimedAccounts: number;
  /** VESTS a running power-down has still to withdraw (0: none running). */
  withdrawingVests: bigint;
  /** Accounts whose own active authority alone satisfies this account's active authority. */
  activeAccountAuthorities: string[];
};

/** A price as base per quote, both in units. */
export type Price = { base: bigint; quote: bigint };

export type ChainEconomics = {
  /** The witnesses' median account_creation_fee (HIVE units). */
  fee: bigint;
  /** The median price feed: HBD (base) per HIVE (quote). */
  median: Price;
  /** HIVE (base) per VESTS (quote) at the current vesting fund. */
  vesting: Price;
};

/** What graduation and the treasury need from hived; tests substitute a fake. */
export type L1 = {
  /** The public-key prefix the transaction serializer accepts (STM). */
  readonly addressPrefix: string;
  /** The named accounts that exist, by name. */
  accounts(names: string[]): Promise<Map<string, L1Account>>;
  economics(): Promise<ChainEconomics>;
  /** HBD units of the account's pending conversions (convert requests not yet filled). */
  hbdConverting(account: string): Promise<bigint>;
  /** One transaction of `ops`, signed by `wif`; resolves with its id. */
  broadcast(ops: operation[], wif: string): Promise<string>;
};

/** The calls the default wax API set does not type. */
type ExtraApi = {
  database_api: {
    get_feed_history: {
      params: Record<string, never>;
      result: { current_median_history: { base: NaiAsset; quote: NaiAsset } };
    };
    find_hbd_conversion_requests: {
      params: { account: string };
      result: { requests: { amount: NaiAsset }[] };
    };
  };
};

function l1Account(a: ApiAccount): L1Account {
  const active = a.active;
  return {
    name: a.name,
    hive: unitsOf(a.balance),
    hbd: unitsOf(a.hbd_balance),
    vests: unitsOf(a.vesting_shares),
    rewardHive: unitsOf(a.reward_hive_balance),
    rewardHbd: unitsOf(a.reward_hbd_balance),
    rewardVests: unitsOf(a.reward_vesting_balance),
    pendingClaimedAccounts: Number(a.pending_claimed_accounts),
    withdrawingVests: unitsOf(a.vesting_withdraw_rate) > 0n ? BigInt(a.to_withdraw) - BigInt(a.withdrawn) : 0n,
    activeAccountAuthorities: active.account_auths
      .filter((auth) => auth[1] >= active.weight_threshold)
      .map((auth) => auth[0])
  };
}

export function createL1(chain: Chain): L1 {
  const api = chain.extend<ExtraApi>().api;
  return {
    addressPrefix: chain.addressPrefix,
    async accounts(names) {
      if (names.length === 0) return new Map();
      const { accounts } = await chain.api.database_api.find_accounts({ accounts: names });
      return new Map(accounts.map((a) => [a.name, l1Account(a)]));
    },
    async economics() {
      const [schedule, feed, globals] = await Promise.all([
        chain.api.database_api.get_witness_schedule({}),
        api.database_api.get_feed_history({}),
        chain.api.database_api.get_dynamic_global_properties({})
      ]);
      return {
        fee: unitsOf(schedule.median_props.account_creation_fee),
        median: {
          base: unitsOf(feed.current_median_history.base),
          quote: unitsOf(feed.current_median_history.quote)
        },
        vesting: { base: unitsOf(globals.total_vesting_fund_hive), quote: unitsOf(globals.total_vesting_shares) }
      };
    },
    async hbdConverting(account) {
      const { requests } = await api.database_api.find_hbd_conversion_requests({ account });
      return requests.reduce((sum, r) => sum + unitsOf(r.amount), 0n);
    },
    async broadcast(ops, wif) {
      const tx = await chain.createTransaction();
      for (const op of ops) tx.pushOperation(op);
      return broadcastSigned(chain, tx, wif);
    }
  };
}
