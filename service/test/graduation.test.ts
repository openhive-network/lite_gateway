import {
  createLiteIdentity,
  generateKeyPair,
  type JcsObject,
  l2Expiration,
  linkOp,
  MAINNET_CHAIN_ID,
  signL2Operations,
  type L2Transaction,
  type LiteIdentity
} from '@hiveio/lite-account';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { noneCaptcha } from '../src/captcha';
import type { Broadcaster } from '../src/chain/bridge';
import type { HivedProbe } from '../src/chain/hived-probe';
import { loadConfig } from '../src/config';
import type { Db, Queryable } from '../src/db/client';
import { createGraduationPolicy } from '../src/graduation/policies';
import { TreasuryMonitor } from '../src/treasury/pass';
import { FakeAuthorities, FakeL1, FakeRelayedDigests, l1Account, withGraduation } from './fakes';

const CREATOR = 'creator';
const CREATOR_WIF = generateKeyPair().wif;
const BASE_ENV = {
  LITE_GATEWAY_DB_URL: 'postgresql://x',
  LITE_GATEWAY_GATE_ACCOUNT: 'gate1',
  LITE_GATEWAY_GATE_POSTING_WIF: generateKeyPair().wif,
  LITE_GATEWAY_CLAIM_WAIT_MS: '0',
  LITE_GATEWAY_CREATOR_ACCOUNT: CREATOR,
  LITE_GATEWAY_CREATOR_ACTIVE_WIF: CREATOR_WIF,
  LITE_GATEWAY_GRADUATION_ENABLED: 'true',
  LITE_GATEWAY_GRADUATION_THRESHOLD_HBD: '2.5',
  LITE_GATEWAY_GRADUATION_DAILY_CAP: '3'
};

function isRows<R>(_rows: unknown[]): _rows is R[] {
  return true;
}

type Attempt = {
  id: string;
  did: string;
  account: string;
  failed: boolean;
  path?: string;
  fee?: string;
  create?: string;
  link?: string;
};

/** lite_account / lite_posts as graduation reads them, and lite_gateway.graduations. */
class FakeGraduationDb implements Db {
  readonly authorities = new FakeAuthorities();
  readonly linked = new Map<string, string>();
  /** reward_totals: attester -> gateway -> hbd_total */
  readonly rewards = new Map<string, Record<string, string>>();
  readonly attempts: Attempt[] = [];
  private nextId = 1;

  register(identity: LiteIdentity, rewardsHbd = '0'): void {
    this.authorities.register(identity);
    this.rewards.set(identity.name, { gate1: rewardsHbd });
  }

  readonly relayed = new FakeRelayedDigests();

  query = async <R>(text: string, params: unknown[] = []): Promise<R[]> => {
    const rows = (r: unknown[]): R[] => (isRows<R>(r) ? r : []);
    const replay = this.relayed.answer(text, params);
    if (replay) return rows(replay);
    const name = String(params[0]);
    const resolved = this.authorities.answer(text, params);
    if (resolved) return rows(resolved);
    if (text.includes('FROM lite_account.lite_accounts'))
      return rows(this.authorities.roles.has(`did:lite:${name}`) ? [{ x: 1 }] : []);
    if (text.includes('lite_account.linked_account(')) {
      const account = this.linked.get(name);
      return rows(account ? [{ account }] : []);
    }
    if (text.includes('lite_posts.reward_totals')) {
      const gates = Array.isArray(params[1]) ? params[1].map(String) : [];
      const totals = this.rewards.get(name) ?? {};
      const total = gates.reduce((sum, g) => sum + Number(totals[g] ?? 0), 0);
      return rows([{ total: total.toFixed(3) }]);
    }
    if (text.includes('INSERT INTO lite_gateway.identities'))
      return rows([{ tier: 'probation', registered_at: null, banned_at: null, banned_reason: null }]);
    if (text.includes('mine AS')) {
      const mine = this.attempts.some((a) => a.did === params[0]);
      const created = this.attempts.filter((a) => !a.failed).length;
      return rows([{ did_retry_s: mine ? 3540.5 : null, created, day_retry_s: created > 0 ? 86000.2 : null }]);
    }
    if (text.includes('create_trx_id IS NOT NULL')) {
      const created = this.attempts.filter((a) => a.did === params[0] && a.create && !a.failed).at(-1);
      return rows(created ? [{ account: created.account }] : []);
    }
    if (text.includes('INSERT INTO lite_gateway.graduations')) {
      const id = String(this.nextId++);
      this.attempts.push({ id, did: String(params[0]), account: String(params[1]), failed: false });
      return rows([{ id }]);
    }
    const attempt = this.attempts.find((a) => a.id === params[0]);
    if (text.includes('SET path')) Object.assign(attempt ?? {}, { path: params[1], fee: params[2], create: params[3] });
    if (text.includes('SET link_trx_id')) Object.assign(attempt ?? {}, { link: params[1] });
    if (text.includes('SET failed')) Object.assign(attempt ?? {}, { failed: true });
    if (text.includes('DELETE FROM lite_gateway.graduations') && attempt)
      this.attempts.splice(this.attempts.indexOf(attempt), 1);
    if (text.includes('FROM (SELECT g.account')) return rows([{ account: 'gate1', available_in_s: 0 }]);
    if (text.includes('UPDATE lite_gateway.gateways AS g')) return rows([{ previous: null }]);
    return [];
  };

  withTransaction = async <T>(fn: (tx: Queryable) => Promise<T>): Promise<T> => fn(this);
  end = async () => undefined;
}

const hived: HivedProbe = { status: () => ({ ok: true, head_block_age_s: 3, stale: false }) };

async function graduationApp(env: Record<string, string> = {}, linkFails = false) {
  const cfg = loadConfig({ ...BASE_ENV, ...env });
  const db = new FakeGraduationDb();
  const l1 = new FakeL1();
  l1.set(l1Account(CREATOR, { hive: 10_000n }));
  const relayed: { gate: string; app: string; json: string }[] = [];
  const broadcaster: Broadcaster = {
    bridgedComment: async () => 'trx',
    deleteComment: async () => 'trx',
    tombstoneComment: async () => 'trx',
    async relayL2(gate, app, json) {
      if (linkFails) throw new Error('could not reach hived');
      relayed.push({ gate: gate.account, app, json });
      return `link-trx-${relayed.length}`;
    },
    commentExists: async () => false
  };
  const deps = withGraduation(
    {
      cfg,
      db,
      broadcaster,
      captcha: noneCaptcha(),
      log: pino({ level: 'silent' }),
      gates: new Map(cfg.gates.map((g) => [g.account, g]))
    },
    l1
  );
  const app = await buildApp(deps, hived, new TreasuryMonitor(cfg));
  return { app, db, l1, relayed, deps };
}

const ALICE: LiteIdentity = { ...createLiteIdentity('alice'), registered: true };
const BOB: LiteIdentity = { ...createLiteIdentity('bob'), registered: true };

let nonces = 0;

const KEYS = {
  owner: generateKeyPair().publicKey,
  active: generateKeyPair().publicKey,
  posting: generateKeyPair().publicKey,
  memo: generateKeyPair().publicKey
};

/**
 * A fresh link transaction each call (its own nonce), as a client re-signing a retry sends:
 * owner-signed, carrying KEYS.
 */
function linkTx(account = 'alice', wif = ALICE.ownerWif, args: JcsObject = {}): L2Transaction {
  nonces += 1;
  const link = linkOp('alice', account, KEYS);
  return signL2Operations(
    [{ ...link, args: { ...link.args, ...args } }],
    wif,
    'lite_account',
    l2Expiration(10),
    MAINNET_CHAIN_ID,
    String(nonces)
  );
}

type App = Awaited<ReturnType<typeof graduationApp>>['app'];

function postGraduate(app: App, body: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/graduate', payload: body });
}

describe('GET /names/{name}/graduation', () => {
  it('reports the rewards policy: below the configured threshold, then reached, then linked', async () => {
    const { app, db } = await graduationApp();
    db.register(ALICE, '1.250');
    const below = await app.inject({ method: 'GET', url: '/names/alice/graduation' });
    expect(below.statusCode, below.body).to.equal(200);
    expect(below.json()).to.deep.equal({
      ok: true,
      name: 'alice',
      eligible: false,
      reason: 'below_threshold',
      policy: 'rewards',
      rewards_hbd: 1.25,
      threshold_hbd: 2.5,
      linked_account: null
    });
    // another gateway's pool account does not count
    db.rewards.set('alice', { gate1: '2.500', 'other-gate': '9.000' });
    const reached = await app.inject({ method: 'GET', url: '/names/alice/graduation' });
    expect(reached.json()).to.include({ eligible: true, reason: 'rewards_reached', rewards_hbd: 2.5 });
    db.linked.set('alice', 'alice');
    const linked = await app.inject({ method: 'GET', url: '/names/alice/graduation' });
    expect(linked.json()).to.include({ eligible: false, reason: 'already_linked', linked_account: 'alice' });
    expect((await app.inject({ method: 'GET', url: '/names/nobody/graduation' })).statusCode).to.equal(404);
    await app.close();
  });
});

describe('graduation policies', () => {
  const log = pino({ level: 'silent' });
  it('rewards: defaults the threshold to the median account creation fee in HBD at the median price', async () => {
    const cfg = loadConfig({ ...BASE_ENV, LITE_GATEWAY_GRADUATION_THRESHOLD_HBD: '' });
    const db = new FakeGraduationDb();
    db.register(ALICE, '0.749');
    const l1 = new FakeL1(); // fee 3.000 HIVE at 0.250 HBD per HIVE: 0.750 HBD
    const policy = createGraduationPolicy({ cfg, db, l1, log });
    expect(policy.name).to.equal('rewards');
    expect(await policy.eligible('did:lite:alice')).to.deep.equal({
      eligible: false,
      reason: 'below_threshold',
      rewardsMilliHbd: 749n,
      thresholdMilliHbd: 750n
    });
    db.register(ALICE, '0.750');
    expect(await policy.eligible('did:lite:alice')).to.include({ eligible: true, reason: 'rewards_reached' });
  });

  it('allowlist: the configured names only, rewards reported without a threshold', async () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      LITE_GATEWAY_GRADUATION_POLICY: 'allowlist',
      LITE_GATEWAY_GRADUATION_ALLOWLIST: 'carol, alice'
    });
    const db = new FakeGraduationDb();
    db.register(ALICE, '0.100');
    db.register(BOB, '50.000');
    const policy = createGraduationPolicy({ cfg, db, l1: new FakeL1(), log });
    expect(await policy.eligible('did:lite:alice')).to.deep.equal({
      eligible: true,
      reason: 'allowlisted',
      rewardsMilliHbd: 100n,
      thresholdMilliHbd: null
    });
    expect(await policy.eligible('did:lite:bob')).to.include({ eligible: false, reason: 'not_allowlisted' });
  });
});

describe('POST /graduate', () => {
  it('creates the account from a claimed credit, delegates RC, relays the link and records the attempt', async () => {
    const { app, db, l1, relayed, deps } = await graduationApp();
    db.register(ALICE, '3.000');
    l1.set(l1Account(CREATOR, { hive: 0n, pendingClaimedAccounts: 2 }));
    const tx = linkTx();
    const res = await postGraduate(app, { tx });
    expect(res.statusCode, res.body).to.equal(202);
    expect(res.json()).to.deep.equal({
      ok: true,
      account: 'alice',
      create_trx_id: 'l1-trx-1',
      link_trx_id: 'link-trx-1',
      path: 'claimed',
      keys: KEYS
    });
    expect(l1.broadcasts.map((b) => b.wif)).to.deep.equal([CREATOR_WIF, CREATOR_WIF]);
    const [create, rc] = l1.broadcasts.map((b) => b.ops[0]);
    expect(create).to.deep.equal({
      create_claimed_account_operation: {
        creator: CREATOR,
        new_account_name: 'alice',
        owner: { weight_threshold: 1, account_auths: {}, key_auths: { [KEYS.owner]: 1 } },
        active: { weight_threshold: 1, account_auths: {}, key_auths: { [KEYS.active]: 1 } },
        posting: { weight_threshold: 1, account_auths: {}, key_auths: { [KEYS.posting]: 1 } },
        memo_key: KEYS.memo,
        json_metadata: JSON.stringify({ lite_graduation: { did: 'did:lite:alice' } }),
        extensions: []
      }
    });
    expect(rc).to.deep.equal({
      custom_json_operation: {
        id: 'rc',
        json: JSON.stringify(['delegate_rc', { from: CREATOR, delegatees: ['alice'], max_rc: 10_000_000_000 }]),
        required_auths: [],
        required_posting_auths: [CREATOR]
      }
    });
    expect(relayed).to.deep.equal([{ gate: 'gate1', app: 'lite_account', json: JSON.stringify(tx) }]);
    expect(db.attempts).to.deep.equal([
      {
        id: '1',
        did: 'did:lite:alice',
        account: 'alice',
        failed: false,
        path: 'claimed',
        fee: '0.000 HIVE',
        create: 'l1-trx-1',
        link: 'link-trx-1'
      }
    ]);
    expect(deps.metrics.snapshot()).to.deep.equal({ claimed: 1, paid: 0 });
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.json<{ graduation: unknown }>().graduation).to.deep.equal({
      enabled: true,
      created: { claimed: 1, paid: 0 }
    });
    await app.close();
  });

  it('pays the median fee with account_create when the creator has no credit', async () => {
    const { app, db, l1 } = await graduationApp();
    db.register(ALICE, '3.000');
    const res = await postGraduate(app, { tx: linkTx('alice-l1') });
    expect(res.statusCode, res.body).to.equal(202);
    expect(res.json()).to.include({ account: 'alice-l1', path: 'paid' });
    const create = l1.broadcasts[0]?.ops[0];
    expect(create).to.have.property('account_create_operation');
    expect(create).to.deep.include({
      account_create_operation: {
        fee: { amount: '3000', precision: 3, nai: '@@000000021' },
        creator: CREATOR,
        new_account_name: 'alice-l1',
        owner: { weight_threshold: 1, account_auths: {}, key_auths: { [KEYS.owner]: 1 } },
        active: { weight_threshold: 1, account_auths: {}, key_auths: { [KEYS.active]: 1 } },
        posting: { weight_threshold: 1, account_auths: {}, key_auths: { [KEYS.posting]: 1 } },
        memo_key: KEYS.memo,
        json_metadata: JSON.stringify({ lite_graduation: { did: 'did:lite:alice' } })
      }
    });
    expect(db.attempts[0]).to.include({ path: 'paid', fee: '3.000 HIVE' });
    await app.close();
  });

  it('answers 202 with link_trx_id null when the link broadcast fails after the creation', async () => {
    const { app, db, l1 } = await graduationApp({}, true);
    db.register(ALICE, '3.000');
    const res = await postGraduate(app, { tx: linkTx() });
    expect(res.statusCode, res.body).to.equal(202);
    expect(res.json()).to.include({ account: 'alice', create_trx_id: 'l1-trx-1', link_trx_id: null, path: 'paid' });
    expect(l1.opNames()).to.deep.equal(['account_create_operation', 'custom_json_operation']);
    expect(db.relayed.digests.size).to.equal(0); // the client relays the same link through /l2
    await app.close();
  });

  it('answers 409 replayed for a link it relayed, before creating anything', async () => {
    const { app, db, l1, relayed } = await graduationApp();
    db.register(ALICE, '3.000');
    const tx = linkTx();
    expect((await postGraduate(app, { tx })).statusCode).to.equal(202);
    expect(db.relayed.digests.size).to.equal(1);
    const again = await postGraduate(app, { tx });
    expect(again.statusCode).to.equal(409);
    expect(again.json()).to.include({ code: 'replayed' });
    expect(db.attempts).to.have.length(1);
    expect(l1.opNames()).to.deep.equal(['account_create_operation', 'custom_json_operation']);
    expect(relayed).to.have.length(1);
    await app.close();
  });

  it('broadcasts nothing else when the creation fails, and keeps the attempt out of the daily cap', async () => {
    const { app, db, l1, relayed } = await graduationApp();
    db.register(ALICE, '3.000');
    l1.failOn = 'account_create_operation';
    const res = await postGraduate(app, { tx: linkTx() });
    expect(res.statusCode).to.equal(502);
    expect(res.json()).to.include({ code: 'broadcast_failed' });
    expect(l1.broadcasts).to.deep.equal([]);
    expect(relayed).to.deep.equal([]);
    expect(db.attempts).to.deep.equal([{ id: '1', did: 'did:lite:alice', account: 'alice', failed: true }]);
    await app.close();
  });

  type Refusal = {
    case: string;
    env?: Record<string, string>;
    setup?: (s: Awaited<ReturnType<typeof graduationApp>>) => void;
    account?: string;
    signerWif?: string;
    status: number;
    code: string;
  };
  const refusals: Refusal[] = [
    {
      case: 'the kill switch off',
      env: { LITE_GATEWAY_GRADUATION_ENABLED: 'false' },
      status: 503,
      code: 'graduation_disabled'
    },
    {
      case: 'no creator key',
      env: { LITE_GATEWAY_CREATOR_ACCOUNT: '', LITE_GATEWAY_CREATOR_ACTIVE_WIF: '' },
      status: 503,
      code: 'graduation_disabled'
    },
    {
      case: 'the treasury off',
      env: { LITE_GATEWAY_TREASURY_INTERVAL_S: '0' },
      status: 503,
      code: 'graduation_disabled'
    },
    {
      case: 'rewards below the threshold',
      setup: ({ db }) => db.rewards.set('alice', { gate1: '2.499' }),
      status: 403,
      code: 'not_eligible'
    },
    {
      case: 'an already linked account',
      setup: ({ db }) => db.linked.set('alice', 'alice'),
      status: 403,
      code: 'not_eligible'
    },
    { case: 'an invalid L1 name', account: 'Alice!', status: 400, code: 'name_invalid' },
    { case: 'an existing L1 account', setup: ({ l1 }) => l1.set(l1Account('alice')), status: 409, code: 'name_taken' },
    { case: "another lite account's name", account: 'bob', status: 409, code: 'name_taken' },
    {
      case: "a link signed by the lite account's posting key",
      signerWif: ALICE.postingWif,
      status: 403,
      code: 'auth_failed'
    },
    { case: "a link signed by another account's owner key", signerWif: BOB.ownerWif, status: 403, code: 'auth_failed' },
    {
      case: 'a second attempt within the hour',
      setup: ({ db }) => db.attempts.push({ id: '99', did: 'did:lite:alice', account: 'x', failed: true }),
      status: 429,
      code: 'rate_limited'
    },
    {
      case: 'the daily cap reached',
      setup: ({ db }) => {
        for (const id of ['97', '98', '99'])
          db.attempts.push({ id, did: `did:lite:u${id}`, account: `u${id}`, failed: false });
      },
      status: 429,
      code: 'daily_cap'
    },
    {
      case: 'a creator balance below one fee and no credit',
      setup: ({ l1 }) => l1.set(l1Account(CREATOR, { hive: 2_999n })),
      status: 503,
      code: 'creator_balance'
    }
  ];
  for (const r of refusals) {
    it(`refuses ${r.case} (${r.code}) and broadcasts nothing`, async () => {
      const s = await graduationApp(r.env);
      s.db.register(ALICE, '3.000');
      s.db.register(BOB, '0');
      r.setup?.(s);
      const tx = linkTx(r.account ?? 'alice', r.signerWif);
      const attemptsBefore = s.db.attempts.length;
      const res = await postGraduate(s.app, { tx });
      expect(res.statusCode, res.body).to.equal(r.status);
      expect(res.json()).to.include({ ok: false, code: r.code });
      expect(s.l1.broadcasts).to.deep.equal([]);
      expect(s.relayed).to.deep.equal([]);
      expect(s.db.attempts.length).to.equal(attemptsBefore);
      await s.app.close();
    });
  }

  it('refuses a transaction that is not exactly one link with keys under the account app', async () => {
    const { app, db, l1 } = await graduationApp();
    db.register(ALICE, '3.000');
    const link = linkOp('alice', 'alice', KEYS);
    const wrongApp = signL2Operations([link], ALICE.ownerWif, 'lite_posts', l2Expiration(10), MAINNET_CHAIN_ID);
    const twoOps = signL2Operations(
      [link, linkOp('alice', 'alice2', KEYS)],
      ALICE.ownerWif,
      'lite_account',
      l2Expiration(10),
      MAINNET_CHAIN_ID
    );
    const noKeys = signL2Operations(
      [linkOp('alice', 'alice', KEYS)].map((op) => ({ ...op, args: { name: 'alice', account: 'alice' } })),
      ALICE.ownerWif,
      'lite_account',
      l2Expiration(10),
      MAINNET_CHAIN_ID
    );
    const otherPrefix = linkTx('alice', ALICE.ownerWif, { keys: { ...KEYS, owner: `TST${KEYS.owner.slice(3)}` } });
    for (const body of [
      { tx: wrongApp },
      { tx: twoOps },
      { tx: noKeys },
      { tx: otherPrefix },
      { tx: linkTx(), keys: KEYS },
      { tx: linkTx(), memo_key: KEYS.memo }
    ]) {
      const res = await postGraduate(app, body);
      expect(res.statusCode, JSON.stringify(Object.keys(body))).to.equal(400);
      expect(res.json()).to.include({ code: 'invalid_request' });
    }
    expect(l1.broadcasts).to.deep.equal([]);
    expect(db.attempts).to.deep.equal([]);
    await app.close();
  });

  it('creates one account per DID: a second graduation before the link applied names the first account', async () => {
    const { app, db, l1, relayed } = await graduationApp({}, true);
    db.register(ALICE, '3.000');
    const first = await postGraduate(app, { tx: linkTx('alice-l1') });
    expect(first.json()).to.include({ account: 'alice-l1', link_trx_id: null });
    const broadcastsBefore = l1.broadcasts.length;
    const again = await postGraduate(app, { tx: linkTx('alice-two') });
    expect(again.statusCode, again.body).to.equal(403);
    expect(again.json()).to.deep.equal({
      ok: false,
      code: 'not_eligible',
      message: 'alice already graduated to alice-l1; relay the link',
      account: 'alice-l1'
    });
    expect(l1.broadcasts.length).to.equal(broadcastsBefore);
    expect(relayed).to.deep.equal([]);
    expect(db.attempts.map((a) => a.account)).to.deep.equal(['alice-l1']);
    await app.close();
  });
});
