import { generateKeyPair } from '@hiveio/lite-account';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { loadConfig, type GatewayConfig } from '../src/config';
import type { Queryable } from '../src/db/client';
import { runTreasuryPass, TreasuryMonitor } from '../src/treasury/pass';
import { FakeL1, l1Account } from './fakes';

const CREATOR = 'creator';
const CREATOR_WIF = generateKeyPair().wif;

function treasuryConfig(env: Record<string, string> = {}): GatewayConfig {
  return loadConfig(
    {
      LITE_GATEWAY_DB_URL: 'postgresql://x',
      LITE_GATEWAY_KEYS_FILE: 'keys.json',
      LITE_GATEWAY_CREATOR_ACCOUNT: CREATOR,
      LITE_GATEWAY_CREATOR_ACTIVE_WIF: CREATOR_WIF,
      LITE_GATEWAY_TREASURY_BUFFER_FEES: '10',
      LITE_GATEWAY_TREASURY_LOW_WATER_FEES: '4',
      ...env
    },
    () =>
      JSON.stringify({
        accounts: ['pool-a', 'pool-b', 'pool-c'].map((account) => ({ account, posting_wif: `${account}-posting` }))
      })
  );
}

/** lite_gateway.treasury_log rows. */
function logDb(): Queryable & { log: unknown[][] } {
  const log: unknown[][] = [];
  return {
    log,
    query: async (text: string, params: unknown[] = []) => {
      if (text.includes('INSERT INTO lite_gateway.treasury_log')) log.push(params);
      return [];
    }
  };
}

const silent = pino({ level: 'silent' });

describe('treasury pass', () => {
  it('below target: claims, converts the HBD, powers down the VESTS, moves liquid HIVE; skips a pool without the authority', async () => {
    const cfg = treasuryConfig();
    const l1 = new FakeL1(); // fee 3.000 HIVE
    l1.set(l1Account(CREATOR, { hive: 9_000n })); // 3 fees: below the target (10) and the low-water mark (4)
    l1.set(
      l1Account('pool-a', {
        hive: 6_000n,
        rewardHive: 500n,
        rewardHbd: 2_000n,
        rewardVests: 4_000_000_000n,
        withdrawingVests: 1_000_000_000n,
        activeAccountAuthorities: [CREATOR]
      })
    );
    l1.set(l1Account('pool-b', { hive: 4_000n, activeAccountAuthorities: [CREATOR] })); // nothing to move
    l1.set(l1Account('pool-c', { hive: 50_000n, rewardHbd: 1_000n, withdrawingVests: 2_000_000_000n }));
    l1.converting.set('pool-c', 3_000n);
    const db = logDb();
    const result = await runTreasuryPass({ cfg, db, l1, log: silent }, { account: CREATOR, activeWif: CREATOR_WIF });

    // the claim is a posting operation: the pool's own posting key; the rest the creator's active key
    expect(l1.broadcasts.map((b) => [b.wif, b.ops.length])).to.deep.equal([
      ['pool-a-posting', 1],
      [CREATOR_WIF, 1],
      [CREATOR_WIF, 1],
      [CREATOR_WIF, 1]
    ]);
    expect(l1.broadcasts.map((b) => b.ops[0])).to.deep.equal([
      {
        claim_reward_balance_operation: {
          account: 'pool-a',
          reward_hive: { amount: '500', precision: 3, nai: '@@000000021' },
          reward_hbd: { amount: '2000', precision: 3, nai: '@@000000013' },
          reward_vests: { amount: '4000000000', precision: 6, nai: '@@000000037' }
        }
      },
      {
        convert_operation: {
          owner: 'pool-a',
          requestid: l1.broadcasts[1]?.ops[0]?.convert_operation?.requestid,
          amount: { amount: '2000', precision: 3, nai: '@@000000013' }
        }
      },
      {
        withdraw_vesting_operation: {
          account: 'pool-a',
          vesting_shares: { amount: '5000000000', precision: 6, nai: '@@000000037' }
        }
      },
      {
        transfer_operation: {
          from: 'pool-a',
          to: CREATOR,
          amount: { amount: '1500', precision: 3, nai: '@@000000021' },
          memo: 'lite-gateway treasury'
        }
      }
    ]);
    expect(db.log).to.deep.equal([
      ['pool-a', 'claim_reward_balance', '0.500 HIVE, 2.000 HBD, 4000.000000 VESTS', 'l1-trx-1'],
      ['pool-a', 'convert', '2.000 HBD', 'l1-trx-2'],
      ['pool-a', 'withdraw_vesting', '5000.000000 VESTS', 'l1-trx-3'],
      ['pool-a', 'transfer', '1.500 HIVE', 'l1-trx-4']
    ]);
    expect(result.refused).to.deep.equal(['pool-c']);
    expect(result.bufferFees).to.equal(3.5); // (9.000 + 1.500) / 3.000
    expect(result.hbdConverting).to.equal(5_000n); // pool-a's 2.000 + pool-c's pending 3.000
    expect(result.vestsWithdrawing).to.equal(7_000_000_000n); // pool-a 5000 + pool-c 2000 VESTS
    // 5.000 HBD at 0.250 HBD/HIVE = 20.000 HIVE, 7000 VESTS at 2000 VESTS/HIVE = 3.500 HIVE
    expect(result.hiveInFlight).to.equal(23_500n);

    const monitor = new TreasuryMonitor(cfg);
    expect(monitor.health()).to.deep.equal({
      enabled: true,
      buffer_fees: null,
      target_fees: 10,
      low_water: 4,
      hive_in_flight: null,
      hbd_converting: null,
      vests_withdrawing: null,
      last_pass_at: null,
      alert: false
    });
    monitor.record(result);
    expect(monitor.health()).to.deep.include({
      enabled: true,
      buffer_fees: 3.5,
      hive_in_flight: 23.5,
      hbd_converting: 5,
      vests_withdrawing: 7000,
      last_pass_at: result.at.toISOString(),
      alert: true
    });
  });

  it('at target: stops running power-downs and moves nothing', async () => {
    const cfg = treasuryConfig();
    const l1 = new FakeL1();
    l1.set(l1Account(CREATOR, { hive: 30_000n }));
    l1.set(
      l1Account('pool-a', {
        hive: 9_000n,
        rewardHbd: 1_000n,
        withdrawingVests: 5n,
        activeAccountAuthorities: [CREATOR]
      })
    );
    l1.set(l1Account('pool-b', { activeAccountAuthorities: [CREATOR] }));
    const db = logDb();
    const result = await runTreasuryPass({ cfg, db, l1, log: silent }, { account: CREATOR, activeWif: CREATOR_WIF });
    expect(l1.broadcasts.map((b) => b.ops[0])).to.deep.equal([
      {
        withdraw_vesting_operation: {
          account: 'pool-a',
          vesting_shares: { amount: '0', precision: 6, nai: '@@000000037' }
        }
      }
    ]);
    expect(db.log).to.deep.equal([['pool-a', 'withdraw_vesting', '0.000000 VESTS', 'l1-trx-1']]);
    expect(result).to.include({ bufferFees: 10, vestsWithdrawing: 0n });
  });

  it('leaves a pool whose operation fails for the next pass and goes on with the others', async () => {
    const cfg = treasuryConfig();
    const l1 = new FakeL1();
    l1.set(l1Account(CREATOR, { hive: 0n }));
    l1.set(l1Account('pool-a', { rewardHbd: 1_000n, activeAccountAuthorities: [CREATOR] }));
    l1.set(l1Account('pool-b', { hive: 8_000n, activeAccountAuthorities: [CREATOR] }));
    l1.failOn = 'claim_reward_balance_operation';
    const result = await runTreasuryPass(
      { cfg, db: logDb(), l1, log: silent },
      { account: CREATOR, activeWif: CREATOR_WIF }
    );
    expect(l1.opNames()).to.deep.equal(['transfer_operation']);
    expect(result.bufferFees).to.equal(1); // pool-b's 3.000 HIVE above its working balance
  });

  it('is disabled without a creator key or with interval 0', () => {
    expect(new TreasuryMonitor(treasuryConfig({ LITE_GATEWAY_TREASURY_INTERVAL_S: '0' })).health().enabled).to.equal(
      false
    );
    const noCreator = treasuryConfig({ LITE_GATEWAY_CREATOR_ACCOUNT: '', LITE_GATEWAY_CREATOR_ACTIVE_WIF: '' });
    expect(new TreasuryMonitor(noCreator).health()).to.include({ enabled: false, alert: false });
  });
});
