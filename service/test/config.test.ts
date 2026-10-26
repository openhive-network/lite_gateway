import { describe, expect, it } from 'vitest';
import { graduationAvailable, loadConfig, treasuryEnabled } from '../src/config';

const BASE = { LITE_GATEWAY_DB_URL: 'postgresql://lite_gateway_owner@localhost/haf_block_log' };

describe('loadConfig', () => {
  it('reads a single-account deployment from the environment with defaults', () => {
    const cfg = loadConfig({
      ...BASE,
      LITE_GATEWAY_GATE_ACCOUNT: 'test-broadcaster',
      LITE_GATEWAY_GATE_POSTING_WIF: '5K'
    });
    expect(cfg.gates).to.deep.equal([{ account: 'test-broadcaster', postingWif: '5K', pool: 'default' }]);
    expect(cfg.apps).to.deep.equal({ account: 'lite_account', posts: 'lite_posts' });
    expect(cfg.rootIntervalS).to.equal(300);
    expect(cfg.replyIntervalS).to.equal(3);
    expect(cfg.quota).to.deep.equal({ rootPerDay: 3, repliesPerDay: 60 });
    expect(cfg.enableEdits).to.equal(true);
    expect(cfg.rateLimit).to.deep.equal({
      ip: { max: 20, windowMs: 600_000 },
      client: { max: 5, windowMs: 600_000 }
    });
    expect(cfg.captcha.provider).to.equal('none');
    expect(cfg.publicUrl).to.equal('/lite-gateway-api');
    expect(cfg.rootQueue).to.deep.equal({ depth: 50, maxWaitS: 3600, signWindowS: 120, tickMs: 5000, retentionH: 24 });
  });
  it('relays lite_social, update_authority and link under the deployed namespace by default, or the configured allow-list and rates', () => {
    const single = { ...BASE, LITE_GATEWAY_GATE_ACCOUNT: 'test-broadcaster', LITE_GATEWAY_GATE_POSTING_WIF: '5K' };
    const release = loadConfig(single).l2;
    expect(Object.keys(release.apps)).to.deep.equal(['lite_social', 'lite_account']);
    expect(release.apps.lite_account).to.deep.equal(['update_authority', 'link']);
    expect(release.apps.lite_social).to.include.members(['follow', 'unfollow', 'reblog', 'subscribe', 'set_profile']);
    expect(release.apps.lite_social).to.not.include('community_set_role');
    expect(release.apps.lite_social).to.not.include('community_mute_post');
    expect(release.rate).to.deep.equal({ max: 30, windowMs: 600_000 });
    expect(release.authorityRate).to.deep.equal({ max: 10, windowMs: 3_600_000 });
    const test = loadConfig({
      ...single,
      LITE_GATEWAY_POSTS_APP: 'lite_posts_test',
      LITE_GATEWAY_ACCOUNT_APP: 'lite_account_test'
    }).l2;
    expect(Object.keys(test.apps)).to.deep.equal(['lite_social_test', 'lite_account_test']);
    const custom = loadConfig({
      ...single,
      LITE_GATEWAY_L2_APPS: '{"lite_social":["follow"],"my_game":["move"]}',
      LITE_GATEWAY_L2_RATE: '5/60',
      LITE_GATEWAY_AUTHORITY_RATE: '2/86400'
    }).l2;
    expect(custom).to.deep.equal({
      apps: { lite_social: ['follow'], my_game: ['move'] },
      rate: { max: 5, windowMs: 60_000 },
      authorityRate: { max: 2, windowMs: 86_400_000 }
    });
    expect(() => loadConfig({ ...single, LITE_GATEWAY_L2_APPS: '{' })).to.throw(/L2_APPS is not JSON/);
    expect(() => loadConfig({ ...single, LITE_GATEWAY_L2_APPS: '{"Bad App":["x"]}' })).to.throw(/L2_APPS/);
    expect(() => loadConfig({ ...single, LITE_GATEWAY_L2_RATE: '30 per 10m' })).to.throw(/LITE_GATEWAY_L2_RATE/);
    expect(() => loadConfig({ ...single, LITE_GATEWAY_AUTHORITY_RATE: '10' })).to.throw(/LITE_GATEWAY_AUTHORITY_RATE/);
  });
  it('reads graduation and the treasury: off without a creator key or the kill switch, the creator key in pairs', () => {
    const single = { ...BASE, LITE_GATEWAY_GATE_ACCOUNT: 'test-broadcaster', LITE_GATEWAY_GATE_POSTING_WIF: '5K' };
    const defaults = loadConfig(single);
    expect(defaults.creator).to.equal(undefined);
    expect(defaults.graduation).to.deep.equal({
      enabled: false,
      policy: 'rewards',
      allowlist: [],
      dailyCap: 20,
      rcDelegation: 10_000_000_000
    });
    expect(defaults.treasury).to.deep.equal({
      intervalS: 3600,
      bufferFees: 100,
      lowWaterFees: 20,
      workingBalanceMilliHive: 5000n
    });
    expect(graduationAvailable(defaults)).to.equal(false);
    expect(treasuryEnabled(defaults)).to.equal(false);

    const creator = { LITE_GATEWAY_CREATOR_ACCOUNT: 'lite-creator', LITE_GATEWAY_CREATOR_ACTIVE_WIF: '5J' };
    const on = loadConfig({
      ...single,
      ...creator,
      LITE_GATEWAY_GRADUATION_ENABLED: 'true',
      LITE_GATEWAY_GRADUATION_POLICY: 'allowlist',
      LITE_GATEWAY_GRADUATION_ALLOWLIST: 'alice, bob,,',
      LITE_GATEWAY_GRADUATION_THRESHOLD_HBD: '1.5',
      LITE_GATEWAY_TREASURY_WORKING_BALANCE_HIVE: '2.25'
    });
    expect(on.creator).to.deep.equal({ account: 'lite-creator', activeWif: '5J' });
    expect(on.graduation).to.include({ enabled: true, policy: 'allowlist', thresholdMilliHbd: 1500n });
    expect(on.graduation.allowlist).to.deep.equal(['alice', 'bob']);
    expect(on.treasury.workingBalanceMilliHive).to.equal(2250n);
    expect(graduationAvailable(on)).to.equal(true);
    expect(treasuryEnabled(on)).to.equal(true);
    // the treasury keeps the creator funded: without it graduation is off too
    const noTreasury = loadConfig({
      ...single,
      ...creator,
      LITE_GATEWAY_GRADUATION_ENABLED: 'true',
      LITE_GATEWAY_TREASURY_INTERVAL_S: '0'
    });
    expect(graduationAvailable(noTreasury)).to.equal(false);
    expect(treasuryEnabled(noTreasury)).to.equal(false);

    expect(() => loadConfig({ ...single, LITE_GATEWAY_CREATOR_ACCOUNT: 'lite-creator' })).to.throw(/both/);
    expect(() => loadConfig({ ...single, LITE_GATEWAY_GRADUATION_THRESHOLD_HBD: '1.2345' })).to.throw(/THRESHOLD_HBD/);
    expect(() => loadConfig({ ...single, LITE_GATEWAY_GRADUATION_POLICY: 'paid' })).to.throw(/GRADUATION_POLICY/);
  });
  it('reads the root-post queue settings; depth 0 turns the queue off, a zero tick is refused', () => {
    const single = { ...BASE, LITE_GATEWAY_GATE_ACCOUNT: 'test-broadcaster', LITE_GATEWAY_GATE_POSTING_WIF: '5K' };
    const cfg = loadConfig({
      ...single,
      LITE_GATEWAY_ROOT_QUEUE_DEPTH: '0',
      LITE_GATEWAY_ROOT_QUEUE_MAX_WAIT_S: '600',
      LITE_GATEWAY_QUEUE_SIGN_WINDOW_S: '15',
      LITE_GATEWAY_QUEUE_TICK_MS: '1000',
      LITE_GATEWAY_QUEUE_RETENTION_H: '2'
    });
    expect(cfg.rootQueue).to.deep.equal({ depth: 0, maxWaitS: 600, signWindowS: 15, tickMs: 1000, retentionH: 2 });
    expect(() => loadConfig({ ...single, LITE_GATEWAY_QUEUE_TICK_MS: '0' })).to.throw(/LITE_GATEWAY_QUEUE_TICK_MS/);
    expect(() => loadConfig({ ...single, LITE_GATEWAY_ROOT_QUEUE_DEPTH: '-1' })).to.throw(/ROOT_QUEUE_DEPTH/);
  });
  it('reads a pool from the keys file and rejects duplicate accounts', () => {
    const file = JSON.stringify({
      accounts: [
        { account: 'gate-a', posting_wif: 'A' },
        { account: 'gate-b', posting_wif: 'B', pool: 'trusted' }
      ]
    });
    const cfg = loadConfig(
      {
        ...BASE,
        LITE_GATEWAY_KEYS_FILE: '/keys.json',
        LITE_GATEWAY_ENABLE_EDITS: 'false',
        LITE_GATEWAY_RATE_LIMIT_IP: '200',
        LITE_GATEWAY_RATE_LIMIT_CLIENT: '100',
        LITE_GATEWAY_RATE_LIMIT_WINDOW_S: '60'
      },
      () => file
    );
    expect(cfg.gates.map((g) => `${g.account}@${g.pool}`)).to.deep.equal(['gate-a@default', 'gate-b@trusted']);
    expect(cfg.enableEdits).to.equal(false);
    expect(cfg.rateLimit).to.deep.equal({ ip: { max: 200, windowMs: 60_000 }, client: { max: 100, windowMs: 60_000 } });
    const dup = JSON.stringify({
      accounts: [
        { account: 'gate-a', posting_wif: 'A' },
        { account: 'gate-a', posting_wif: 'B' }
      ]
    });
    expect(() => loadConfig({ ...BASE, LITE_GATEWAY_KEYS_FILE: '/k' }, () => dup)).to.throw(/listed twice/);
  });
  it('treats empty optional variables as unset (docker compose renders unset `${VAR:-}` as "")', () => {
    const cfg = loadConfig({
      ...BASE,
      LITE_GATEWAY_GATE_ACCOUNT: 'test-broadcaster',
      LITE_GATEWAY_GATE_POSTING_WIF: '5K',
      LITE_GATEWAY_KEYS_FILE: '',
      LITE_GATEWAY_TURNSTILE_SECRET: '',
      LITE_GATEWAY_LOG_LEVEL: ''
    });
    expect(cfg.captcha).to.deep.equal({ provider: 'none' });
    expect(cfg.gates).to.have.length(1);
    expect(() =>
      loadConfig({
        ...BASE,
        LITE_GATEWAY_GATE_ACCOUNT: 'test-broadcaster',
        LITE_GATEWAY_GATE_POSTING_WIF: '5K',
        LITE_GATEWAY_CAPTCHA: 'turnstile',
        LITE_GATEWAY_TURNSTILE_SECRET: ''
      })
    ).to.throw(/needs LITE_GATEWAY_TURNSTILE_SECRET/);
  });
  it('refuses to start without keys, with a bad chain id, or turnstile without a secret', () => {
    expect(() => loadConfig({ ...BASE })).to.throw(/LITE_GATEWAY_KEYS_FILE/);
    expect(() =>
      loadConfig({
        ...BASE,
        LITE_GATEWAY_GATE_ACCOUNT: 'x',
        LITE_GATEWAY_GATE_POSTING_WIF: '5',
        LITE_GATEWAY_CHAIN_ID: 'zz'
      })
    ).to.throw(/bad configuration/);
    expect(() =>
      loadConfig({
        ...BASE,
        LITE_GATEWAY_GATE_ACCOUNT: 'gate',
        LITE_GATEWAY_GATE_POSTING_WIF: '5',
        LITE_GATEWAY_CAPTCHA: 'turnstile'
      })
    ).to.throw(/TURNSTILE_SECRET/);
  });
});
