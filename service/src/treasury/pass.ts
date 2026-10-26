import type { operation } from '@hiveio/wax';
import { convert, formatAsset, nai, toNumber } from '../chain/amounts';
import type { ChainEconomics, L1, L1Account } from '../chain/l1';
import { treasuryEnabled, type CreatorKey, type GatewayConfig } from '../config';
import type { Queryable } from '../db/client';
import { logTreasuryOp } from '../db/treasury-log';
import type { Logger } from '../logger';

export type TreasuryDeps = { cfg: GatewayConfig; db: Queryable; l1: L1; log: Logger };

/** What one pass saw and did. Amounts in units (amounts.ts). */
export type TreasuryPassResult = {
  at: Date;
  /** The creator's liquid HIVE (after this pass's transfers) in account creation fees. */
  bufferFees: number;
  /** HIVE expected from the conversions and power-downs in flight. */
  hiveInFlight: bigint;
  hbdConverting: bigint;
  vestsWithdrawing: bigint;
  /** Pool accounts that do not have the creator as an active account-authority (skipped). */
  refused: string[];
};

/** `/health.treasury`. Amounts in HIVE / HBD / VESTS; null before the first pass. */
export type TreasuryHealth = {
  enabled: boolean;
  buffer_fees: number | null;
  target_fees: number;
  low_water: number;
  hive_in_flight: number | null;
  hbd_converting: number | null;
  vests_withdrawing: number | null;
  last_pass_at: string | null;
  alert: boolean;
};

const TRANSFER_MEMO = 'lite-gateway treasury';

/** The last pass's result, for /health (the pass runs in the background; nothing waits on it). */
export class TreasuryMonitor {
  private last: TreasuryPassResult | undefined;

  constructor(private readonly cfg: Pick<GatewayConfig, 'creator' | 'treasury'>) {}

  record(result: TreasuryPassResult): void {
    this.last = result;
  }

  health(): TreasuryHealth {
    const { bufferFees, lowWaterFees } = this.cfg.treasury;
    const last = this.last;
    return {
      enabled: treasuryEnabled(this.cfg),
      buffer_fees: last ? Math.floor(last.bufferFees * 100) / 100 : null,
      target_fees: bufferFees,
      low_water: lowWaterFees,
      hive_in_flight: last ? toNumber(last.hiveInFlight) : null,
      hbd_converting: last ? toNumber(last.hbdConverting) : null,
      vests_withdrawing: last ? toNumber(last.vestsWithdrawing, 6) : null,
      last_pass_at: last ? last.at.toISOString() : null,
      alert: last !== undefined && last.bufferFees < lowWaterFees
    };
  }
}

function buffer(hive: bigint, fee: bigint): number {
  return fee === 0n ? Number.POSITIVE_INFINITY : Number(hive) / Number(fee);
}

/** One pool account's share of a pass. */
type PoolOutcome = { transferred: bigint; converting: bigint; withdrawing: bigint };

class PoolPass {
  constructor(
    private readonly deps: TreasuryDeps,
    private readonly creator: CreatorKey,
    private readonly pool: L1Account,
    /** The pool account's own posting key (the keys file). */
    private readonly postingWif: string
  ) {}

  /**
   * Broadcast one op and log it with its amount(s). claim_reward_balance is a posting-authority
   * operation, which an active key no longer satisfies: the pool's own posting key signs it. The
   * active operations are signed by the creator's active key, as the pool's account-authority.
   */
  private async op(name: string, op: operation, amount: string): Promise<void> {
    const wif = name === 'claim_reward_balance' ? this.postingWif : this.creator.activeWif;
    const trxId = await this.deps.l1.broadcast([op], wif);
    await logTreasuryOp(this.deps.db, { account: this.pool.name, op: name, amount, trxId });
    this.deps.log.info({ account: this.pool.name, op: name, amount, trxId }, 'treasury: broadcast');
  }

  /**
   * Below target: claim the pending rewards, start converting the claimed HBD, power down the
   * claimed VESTS (on top of a running power-down), and move liquid HIVE above the working
   * balance to the creator. Each step is its own transaction, in this order.
   */
  async recover(working: bigint): Promise<PoolOutcome> {
    const p = this.pool;
    const name = p.name;
    let hive = p.hive;
    let withdrawing = p.withdrawingVests;
    let converting = 0n;
    if (p.rewardHive > 0n || p.rewardHbd > 0n || p.rewardVests > 0n) {
      const claim: operation = {
        claim_reward_balance_operation: {
          account: name,
          reward_hive: nai(p.rewardHive, 'HIVE'),
          reward_hbd: nai(p.rewardHbd, 'HBD'),
          reward_vests: nai(p.rewardVests, 'VESTS')
        }
      };
      const claimed = [
        formatAsset(p.rewardHive, 'HIVE'),
        formatAsset(p.rewardHbd, 'HBD'),
        formatAsset(p.rewardVests, 'VESTS')
      ].join(', ');
      await this.op('claim_reward_balance', claim, claimed);
      hive += p.rewardHive;
      if (p.rewardHbd > 0n) {
        const requestid = Math.floor(Date.now() / 1000) % 2 ** 32;
        const amount = nai(p.rewardHbd, 'HBD');
        await this.op(
          'convert',
          { convert_operation: { owner: name, requestid, amount } },
          formatAsset(p.rewardHbd, 'HBD')
        );
        converting = p.rewardHbd;
      }
      if (p.rewardVests > 0n) {
        // withdraw_vesting replaces a running power-down: restate what it still had to withdraw
        withdrawing += p.rewardVests;
        const vesting_shares = nai(withdrawing, 'VESTS');
        const withdraw: operation = { withdraw_vesting_operation: { account: name, vesting_shares } };
        await this.op('withdraw_vesting', withdraw, formatAsset(withdrawing, 'VESTS'));
      }
    }
    const surplus = hive - working;
    if (surplus > 0n) {
      const transfer: operation = {
        transfer_operation: { from: name, to: this.creator.account, amount: nai(surplus, 'HIVE'), memo: TRANSFER_MEMO }
      };
      await this.op('transfer', transfer, formatAsset(surplus, 'HIVE'));
    }
    return { transferred: surplus > 0n ? surplus : 0n, converting, withdrawing };
  }

  /** At target: stop a running power-down. */
  async settle(): Promise<PoolOutcome> {
    if (this.pool.withdrawingVests > 0n) {
      const stop: operation = {
        withdraw_vesting_operation: { account: this.pool.name, vesting_shares: nai(0n, 'VESTS') }
      };
      await this.op('withdraw_vesting', stop, formatAsset(0n, 'VESTS'));
    }
    return { transferred: 0n, converting: 0n, withdrawing: 0n };
  }
}

function inFlightHive(hbd: bigint, vests: bigint, econ: ChainEconomics): bigint {
  const hivePerHbd = { base: econ.median.quote, quote: econ.median.base };
  return convert(hbd, hivePerHbd) + convert(vests, econ.vesting);
}

/**
 * One treasury pass. The creator's buffer is its liquid HIVE in median account creation fees.
 * Below the target every pool account recovers (PoolPass.recover); at or above it every pool's
 * running power-down is stopped. The active operations are signed by the creator's active key,
 * which the operator made an active account-authority of each pool account (a pool account
 * without it is skipped, one warning per pass); the reward claim by the pool's own posting key.
 * A pool whose op fails is left for the next pass.
 * Logs at ERROR when the buffer ends below the low-water mark.
 */
export async function runTreasuryPass(deps: TreasuryDeps, creator: CreatorKey): Promise<TreasuryPassResult> {
  const { cfg, l1, log } = deps;
  const pools = cfg.gates.filter((g) => g.account !== creator.account);
  const names = pools.map((g) => g.account);
  const [econ, accounts] = await Promise.all([l1.economics(), l1.accounts([creator.account, ...names])]);
  const creatorAccount = accounts.get(creator.account);
  if (!creatorAccount) throw new Error(`treasury: the creator account ${creator.account} does not exist`);
  const below = buffer(creatorAccount.hive, econ.fee) < cfg.treasury.bufferFees;

  const refused: string[] = [];
  let transferred = 0n;
  let hbdConverting = 0n;
  let vestsWithdrawing = 0n;
  for (const { account: name, postingWif } of pools) {
    const pool = accounts.get(name);
    if (!pool) continue;
    const pending = await l1.hbdConverting(name);
    if (!pool.activeAccountAuthorities.includes(creator.account)) {
      refused.push(name);
      hbdConverting += pending;
      vestsWithdrawing += pool.withdrawingVests;
      continue;
    }
    const pass = new PoolPass(deps, creator, pool, postingWif);
    let outcome: PoolOutcome;
    try {
      outcome = below ? await pass.recover(cfg.treasury.workingBalanceMilliHive) : await pass.settle();
    } catch (error) {
      log.error({ err: error, account: name }, 'treasury: a pool operation failed; the pool is retried next pass');
      outcome = { transferred: 0n, converting: 0n, withdrawing: pool.withdrawingVests };
    }
    transferred += outcome.transferred;
    hbdConverting += pending + outcome.converting;
    vestsWithdrawing += outcome.withdrawing;
  }
  if (refused.length > 0)
    log.warn(
      { pools: refused, creator: creator.account },
      'treasury: pool accounts without the creator as active authority'
    );

  const result: TreasuryPassResult = {
    at: new Date(),
    bufferFees: buffer(creatorAccount.hive + transferred, econ.fee),
    hiveInFlight: inFlightHive(hbdConverting, vestsWithdrawing, econ),
    hbdConverting,
    vestsWithdrawing,
    refused
  };
  if (result.bufferFees < cfg.treasury.lowWaterFees)
    log.error(
      { creator: creator.account, bufferFees: result.bufferFees, lowWater: cfg.treasury.lowWaterFees },
      'treasury: the creator buffer is below the low-water mark; top it up'
    );
  return result;
}

/**
 * Run a pass now and then every LITE_GATEWAY_TREASURY_INTERVAL_S, recording each result in
 * `monitor`; returns the stop function. A no-op when the treasury is disabled.
 */
export function startTreasury(deps: TreasuryDeps, monitor: TreasuryMonitor): () => void {
  const creator = deps.cfg.creator;
  if (!creator || !treasuryEnabled(deps.cfg)) return () => undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = async (): Promise<void> => {
    try {
      monitor.record(await runTreasuryPass(deps, creator));
    } catch (error) {
      // the loop boundary: a pass that could not even read the chain is retried next interval
      deps.log.error({ err: error }, 'treasury: pass failed');
    }
    if (!stopped) timer = setTimeout(() => void tick(), deps.cfg.treasury.intervalS * 1000);
  };
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
