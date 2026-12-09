import {
  buildSocialOp,
  createLiteIdentity,
  generateKeyPair,
  l2Expiration,
  l2SignedFields,
  linkOp,
  MAINNET_CHAIN_ID,
  signL2Operations,
  signL2Transaction,
  singleKeyAuthority,
  updateAuthorityOp,
  type Authority,
  type L2Operation,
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
import type { LiteAuthorityMemberRow } from '../src/db/haf';
import type { RelayDeps } from '../src/relay/service';
import { TreasuryMonitor } from '../src/treasury/pass';
import { FakeAuthorities, FakeRelayedDigests, withGraduation } from './fakes';

const GATE_WIF = generateKeyPair().wif;
const cfg = loadConfig({
  LITE_GATEWAY_DB_URL: 'postgresql://x',
  LITE_GATEWAY_GATE_ACCOUNT: 'gate1',
  LITE_GATEWAY_GATE_POSTING_WIF: GATE_WIF,
  LITE_GATEWAY_CLAIM_WAIT_MS: '0',
  LITE_GATEWAY_L2_RATE: '3/600',
  LITE_GATEWAY_AUTHORITY_RATE: '2/3600'
});

/** The fake answers each statement with rows shaped like that statement's RETURNING / SELECT list. */
function isRows<R>(_rows: unknown[]): _rows is R[] {
  return true;
}

type Relay = {
  id: string;
  did: string;
  app: string;
  methods: string[];
  budget: string;
  gate: string | null;
  trx_id: string | null;
};

/**
 * The rows /l2 reads and writes: lite authorities (as l2.resolve_authority resolves them), the
 * gate's reply slot, l2_relays.
 */
class FakeL2Db implements Db {
  readonly authorities = new FakeAuthorities();
  /** lite_account.authority_view's current rows per name. */
  readonly views = new Map<string, LiteAuthorityMemberRow[]>();
  readonly relays: Relay[] = [];
  released = false;
  private nextId = 1;

  register(identity: LiteIdentity): void {
    this.authorities.register(identity);
  }

  readonly relayed = new FakeRelayedDigests();

  query = async <R>(text: string, params: unknown[] = []): Promise<R[]> => {
    const rows = (r: unknown[]): R[] => (isRows<R>(r) ? r : []);
    const replay = this.relayed.answer(text, params);
    if (replay) return rows(replay);
    const resolved = this.authorities.answer(text, params);
    if (resolved) return rows(resolved);
    if (text.includes('lite_account.authority_view')) return rows(this.views.get(String(params[0])) ?? []);
    if (text.includes('FROM lite_account.lite_accounts'))
      return rows(this.authorities.roles.has(`did:lite:${String(params[0])}`) ? [{ '?column?': 1 }] : []);
    if (text.includes('FROM hafd.contexts c LEFT JOIN'))
      return rows([{ block_num: 120, block_time: '2026-10-23T12:00:00' }]);
    if (text.includes('lite_account.editor_roles_for'))
      return rows([{ editors: ['owner', 'posting'].includes(String(params[0])) ? ['owner'] : null }]);
    if (text.includes('INSERT INTO lite_gateway.identities'))
      return rows([{ tier: 'probation', registered_at: null, banned_at: null, banned_reason: null }]);
    if (text.includes('count(*)')) {
      const hits = this.relays.filter((r) => r.did === params[0] && r.budget === params[3]).length;
      return rows([{ hits, retry_after_s: hits > 0 ? 540.2 : null }]);
    }
    if (text.includes('INSERT INTO lite_gateway.l2_relays')) {
      const id = String(this.nextId++);
      const methods = Array.isArray(params[2]) ? params[2].map(String) : [];
      const [did, app, , budget] = params.map(String);
      this.relays.push({ id, did: did ?? '', app: app ?? '', methods, budget: budget ?? '', gate: null, trx_id: null });
      return rows([{ id }]);
    }
    if (text.includes('UPDATE lite_gateway.l2_relays')) {
      const relay = this.relays.find((r) => r.id === params[0]);
      if (relay) Object.assign(relay, { gate: params[1], trx_id: params[2] });
      return [];
    }
    if (text.includes('DELETE FROM lite_gateway.l2_relays')) {
      this.relays.splice(
        this.relays.findIndex((r) => r.id === params[0]),
        1
      );
      return [];
    }
    if (text.includes('FROM (SELECT g.account')) return rows([{ account: 'gate1', available_in_s: 0 }]);
    if (text.includes('UPDATE lite_gateway.gateways AS g')) return rows([{ previous: null }]);
    if (text.includes('UPDATE lite_gateway.gateways SET')) this.released = true;
    return [];
  };

  withTransaction = async <T>(fn: (tx: Queryable) => Promise<T>): Promise<T> => fn(this);
  end = async () => undefined;
}

type Broadcast = { gate: string; app: string; json: string };

async function l2App(failWith?: Error) {
  const db = new FakeL2Db();
  const broadcasts: Broadcast[] = [];
  const broadcaster: Broadcaster = {
    bridgedComment: async () => 'unused',
    deleteComment: async () => 'unused',
    tombstoneComment: async () => 'unused',
    relayL2: async (gate, app, json) => {
      if (failWith) throw failWith;
      broadcasts.push({ gate: gate.account, app, json });
      return `trx-${broadcasts.length}`;
    },
    commentExists: async () => false
  };
  const deps: RelayDeps = {
    cfg,
    db,
    broadcaster,
    captcha: noneCaptcha(),
    log: pino({ level: 'silent' }),
    gates: new Map(cfg.gates.map((g) => [g.account, g]))
  };
  const hived: HivedProbe = { status: () => ({ ok: true, head_block_age_s: 3, stale: false }) };
  const app = await buildApp(withGraduation(deps), hived, new TreasuryMonitor(cfg));
  return { app, db, broadcasts };
}

const ALICE: LiteIdentity = { ...createLiteIdentity('alice'), registered: true };
const BOB = 'did:lite:bob';
const LINK_KEYS = {
  owner: generateKeyPair().publicKey,
  active: generateKeyPair().publicKey,
  posting: generateKeyPair().publicKey,
  memo: generateKeyPair().publicKey
};

let nonces = 0;

/** A fresh transaction each call (its own nonce): the same operations signed twice in one second differ. */
function signed(ops: L2Operation[], identity = ALICE, app = 'lite_social'): L2Transaction {
  nonces += 1;
  return signL2Operations(ops, identity.postingWif, app, l2Expiration(10), MAINNET_CHAIN_ID, String(nonces));
}

const follow = (actor = `did:lite:${ALICE.name}`) => buildSocialOp('follow', { actor, following: BOB });

async function post(app: Awaited<ReturnType<typeof l2App>>['app'], body: unknown) {
  return app.inject({
    method: 'POST',
    url: '/l2',
    headers: { 'content-type': 'application/json' },
    payload: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

describe('POST /l2', () => {
  it("broadcasts one custom_json under tx.app whose json is the request's tx, and records the relay", async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const tx = signed([follow()]);
    const res = await post(app, { tx, client_id: 'c1' });
    expect(res.statusCode, res.body).to.equal(202);
    expect(res.json()).to.deep.equal({ ok: true, trx_id: 'trx-1', gate: 'gate1', app: 'lite_social' });
    expect(broadcasts).to.deep.equal([{ gate: 'gate1', app: 'lite_social', json: JSON.stringify(tx) }]);
    expect(db.relays).to.deep.equal([
      {
        id: '1',
        did: 'did:lite:alice',
        app: 'lite_social',
        methods: ['follow'],
        budget: 'l2',
        gate: 'gate1',
        trx_id: 'trx-1'
      }
    ]);
    await app.close();
  });

  it('relays the tx text byte for byte, fields unknown to the gateway and key order included', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const fields = { ...l2SignedFields('lite_social', [follow()], l2Expiration(10)), memo: 'kept' };
    const { signatures, ...rest } = signL2Transaction(fields, MAINNET_CHAIN_ID, [ALICE.postingWif]);
    // signatures first and the operation's args reordered: neither changes the signed JCS digest
    const op = { args: { following: BOB, actor: 'did:lite:alice' }, method: 'follow' };
    const txText = JSON.stringify({ signatures, ...rest, operations: [op] });
    const res = await post(app, `{"tx":${txText}}`);
    expect(res.statusCode, res.body).to.equal(202);
    expect(broadcasts[0]?.json).to.equal(txText);
    await app.close();
  });

  it('answers 409 replayed for a transaction it relayed, broadcasting and counting nothing', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const tx = signed([follow()]);
    expect((await post(app, { tx })).statusCode).to.equal(202);
    const again = await post(app, { tx });
    expect(again.statusCode).to.equal(409);
    expect(again.json()).to.include({ code: 'replayed' });
    expect(broadcasts.map((b) => b.json)).to.deep.equal([JSON.stringify(tx)]);
    expect(db.relays).to.have.length(1);
    // the same operations re-signed (another nonce) are a new transaction
    expect((await post(app, { tx: signed([follow()]) })).statusCode).to.equal(202);
    await app.close();
  });

  it('answers replayed, not rate_limited, for a replay at a full window, its budget untouched', async () => {
    const { app, db } = await l2App();
    db.register(ALICE);
    const tx = signed([follow()]);
    expect((await post(app, { tx })).statusCode).to.equal(202);
    for (let i = 0; i < 2; i += 1) expect((await post(app, { tx: signed([follow()]) })).statusCode).to.equal(202);
    const again = await post(app, { tx });
    expect(again.json()).to.include({ code: 'replayed' });
    expect(db.relays).to.have.length(3);
    await app.close();
  });

  it('refuses apps and methods outside the allow-list', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const otherApp = await post(app, { tx: signed([follow()], ALICE, 'lite_posts') });
    expect(otherApp.statusCode).to.equal(403);
    expect(otherApp.json()).to.include({ code: 'app_not_relayed' });
    const hiveSigned = { method: 'community_set_role', args: { actor: 'did:lite:alice', role: 'mod' } };
    const method = await post(app, { tx: signed([follow(), hiveSigned]) });
    expect(method.statusCode).to.equal(403);
    expect(method.json()).to.include({ code: 'method_not_relayed' });
    expect(method.json<{ message: string }>().message).to.contain('community_set_role');
    expect(broadcasts).to.have.length(0);
    await app.close();
  });

  it('answers wrong_signer for a did:hive actor and mixed_actors for two actors', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const hive = await post(app, { tx: signed([follow('did:hive:alice')]) });
    expect(hive.statusCode).to.equal(400);
    expect(hive.json()).to.include({ code: 'wrong_signer' });
    expect(hive.json<{ message: string }>().message).to.contain('broadcasts its own custom_json');
    const mixed = await post(app, { tx: signed([follow(), follow('did:lite:carol')]) });
    expect(mixed.statusCode).to.equal(400);
    expect(mixed.json()).to.include({ code: 'mixed_actors' });
    const none = await post(app, { tx: signed([{ method: 'follow', args: { following: BOB } }]) });
    expect(none.json()).to.include({ code: 'invalid_request' });
    expect(broadcasts).to.have.length(0);
    await app.close();
  });

  it("answers auth_failed, before broadcasting or counting, unless the actor's posting authority signed", async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const otherDevice = { ...createLiteIdentity('alice'), registered: true };
    const wrongKey = await post(app, { tx: signed([follow()], otherDevice) });
    expect(wrongKey.statusCode).to.equal(403);
    expect(wrongKey.json()).to.include({ code: 'auth_failed' });
    const ownerKey = await post(app, {
      tx: signL2Operations([follow()], ALICE.ownerWif, 'lite_social', l2Expiration(10), MAINNET_CHAIN_ID)
    });
    expect(ownerKey.json()).to.include({ code: 'auth_failed' });
    const unknown = await post(app, { tx: signed([follow('did:lite:carol')]) });
    expect(unknown.json()).to.include({ code: 'auth_failed' });
    const unsigned = await post(app, { tx: { ...signed([follow()]), signatures: [] } });
    expect(unsigned.json()).to.include({ code: 'auth_failed' });
    const tampered = {
      ...signed([follow()]),
      operations: [buildSocialOp('follow', { actor: 'did:lite:alice', following: 'did:lite:eve' })]
    };
    expect((await post(app, { tx: tampered })).json()).to.include({ code: 'auth_failed' });
    expect(broadcasts).to.have.length(0);
    expect(db.relays).to.have.length(0);
    await app.close();
  });

  it('caps a transaction at 10 operations and 16 KiB', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const eleven = await post(app, { tx: signed(Array.from({ length: 11 }, () => follow())) });
    expect(eleven.statusCode).to.equal(413);
    expect(eleven.json()).to.include({ code: 'too_large' });
    const about = 'x'.repeat(16 * 1024);
    const big = buildSocialOp('set_profile', { actor: 'did:lite:alice', profile: { about } });
    const huge = await post(app, { tx: signed([big]) });
    expect(huge.statusCode).to.equal(413);
    expect(huge.json()).to.include({ code: 'too_large' });
    expect((await post(app, { tx: signed(Array.from({ length: 10 }, () => follow())) })).statusCode).to.equal(202);
    expect(broadcasts).to.have.length(1);
    await app.close();
  });

  it('rate limits per actor DID with retry_after_s', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    for (let i = 0; i < 3; i += 1) expect((await post(app, { tx: signed([follow()]) })).statusCode).to.equal(202);
    const limited = await post(app, { tx: signed([follow()]) });
    expect(limited.statusCode).to.equal(429);
    expect(limited.json()).to.include({ code: 'rate_limited', retry_after_s: 541 });
    expect(limited.headers['retry-after']).to.equal('541');
    expect(broadcasts).to.have.length(3);
    await app.close();
  });

  it('gives the slot and the rate window back when the broadcast fails', async () => {
    const { app, db } = await l2App(new Error('missing required posting authority'));
    db.register(ALICE);
    const res = await post(app, { tx: signed([follow()]) });
    expect(res.statusCode).to.equal(502);
    expect(res.json()).to.include({ code: 'broadcast_failed', message: 'missing required posting authority' });
    expect(db.released).to.equal(true);
    expect(db.relays).to.have.length(0);
    expect(db.relayed.digests.size).to.equal(0); // the client may send the same transaction again
    await app.close();
  });

  it('advertises what it relays in GET /info', async () => {
    const { app } = await l2App();
    const info = await app.inject({ method: 'GET', url: '/info' });
    const l2 = info.json<{ limits: { l2: { apps: Record<string, string[]>; rate: unknown } } }>().limits.l2;
    expect(Object.keys(l2.apps)).to.deep.equal(['lite_social', 'lite_account']);
    expect(l2.apps.lite_social).to.include('follow');
    expect(l2.apps.lite_account).to.deep.equal(['update_authority', 'link']);
    expect(l2).to.deep.include({
      rate: { max: 3, window_s: 600 },
      authority_rate: { max: 2, window_s: 3600 },
      max_tx_bytes: 16384,
      max_operations: 10
    });
    await app.close();
  });
});

describe('POST /l2 lite_account.update_authority', () => {
  const update = (role: string, authority: Authority, name = ALICE.name) => updateAuthorityOp(name, role, authority);
  const signedBy = (ops: L2Operation[], wifs: string[]) => {
    nonces += 1;
    return signL2Transaction(
      l2SignedFields('lite_account', ops, l2Expiration(10), String(nonces)),
      MAINNET_CHAIN_ID,
      wifs
    );
  };
  const root = generateKeyPair();

  it('relays an owner-signed owner edit for did:lite:<args.name> against the authority window', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const tx = signedBy([update('owner', singleKeyAuthority(root.publicKey))], [ALICE.ownerWif]);
    const res = await post(app, { tx });
    expect(res.statusCode, res.body).to.equal(202);
    expect(res.json()).to.deep.equal({ ok: true, trx_id: 'trx-1', gate: 'gate1', app: 'lite_account' });
    expect(broadcasts).to.deep.equal([{ gate: 'gate1', app: 'lite_account', json: JSON.stringify(tx) }]);
    expect(db.relays.map((r) => [r.did, r.budget, r.methods])).to.deep.equal([
      ['did:lite:alice', 'authority', ['update_authority']]
    ]);
    await app.close();
  });

  it('relays an owner-signed link for did:lite:<args.name> (a graduation link retried) in the social window', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const link = linkOp('alice', 'alice', LINK_KEYS);
    for (const wif of [ALICE.postingWif, generateKeyPair().wif]) {
      const refused = await post(app, { tx: signedBy([link], [wif]) });
      expect(refused.statusCode).to.equal(403);
      expect(refused.json()).to.include({ code: 'auth_failed' });
    }
    expect(broadcasts).to.deep.equal([]);
    const tx = signedBy([link], [ALICE.ownerWif]);
    const res = await post(app, { tx });
    expect(res.statusCode, res.body).to.equal(202);
    expect(broadcasts).to.deep.equal([{ gate: 'gate1', app: 'lite_account', json: JSON.stringify(tx) }]);
    expect(db.relays.map((r) => [r.did, r.budget, r.methods])).to.deep.equal([['did:lite:alice', 'l2', ['link']]]);
    await app.close();
  });

  it('relays a posting-signed posting edit (lite_account decides whether it is a self-removal)', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const removal = update('posting', { weight_threshold: 1, key_auths: [], account_auths: [] });
    expect((await post(app, { tx: signedBy([removal], [ALICE.postingWif]) })).statusCode).to.equal(202);
    const byOwner = await post(app, { tx: signedBy([removal], [ALICE.ownerWif]) });
    expect(byOwner.statusCode).to.equal(202);
    expect(broadcasts).to.have.length(2);
    await app.close();
  });

  it('answers auth_failed for a posting-signed owner edit and for an expired signer, broadcasting nothing', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const ownerEdit = update('owner', singleKeyAuthority(root.publicKey));
    const byPosting = await post(app, { tx: signedBy([ownerEdit], [ALICE.postingWif]) });
    expect(byPosting.statusCode).to.equal(403);
    expect(byPosting.json()).to.include({ code: 'auth_failed' });
    expect(byPosting.json<{ message: string }>().message).to.contain("alice's owner authority");

    db.authorities.expired.add(ALICE.postingPublicKey);
    const removal = update('posting', { weight_threshold: 1, key_auths: [], account_auths: [] });
    const expired = await post(app, { tx: signedBy([removal], [ALICE.postingWif]) });
    expect(expired.json()).to.include({ code: 'auth_failed' });
    expect(expired.json<{ message: string }>().message).to.contain('owner or posting');
    const social = await post(app, { tx: signed([follow()]) });
    expect(social.json()).to.include({ code: 'auth_failed' });
    expect(broadcasts).to.have.length(0);
    expect(db.relays).to.have.length(0);
    await app.close();
  });

  it('refuses an update_authority without a lite name, or for a role lite_account does not know', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const noName = {
      method: 'update_authority',
      args: { role: 'owner', authority: singleKeyAuthority(root.publicKey) }
    };
    expect((await post(app, { tx: signedBy([noName], [ALICE.ownerWif]) })).json()).to.include({
      code: 'invalid_request'
    });
    const unknownRole = await post(app, {
      tx: signedBy([update('battle', singleKeyAuthority(root.publicKey))], [ALICE.ownerWif])
    });
    expect(unknownRole.json()).to.include({ code: 'invalid_request' });
    expect(broadcasts).to.have.length(0);
    await app.close();
  });

  it('accepts an authority met through an account member, at the same role only', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const carol = 'did:lite:carol';
    db.authorities.set(carol, 'posting', { keys: [], accounts: ['did:lite:alice'] });
    db.authorities.set(carol, 'owner', { keys: [], accounts: ['did:lite:alice'] });
    const social = await post(app, { tx: signed([follow(carol)]) });
    expect(social.statusCode, social.body).to.equal(202);
    expect(db.relays[0]).to.include({ did: carol });
    const carolOwner = update('owner', singleKeyAuthority(root.publicKey), 'carol');
    const byOwner = await post(app, { tx: signedBy([carolOwner], [ALICE.ownerWif]) });
    expect(byOwner.statusCode, byOwner.body).to.equal(202);
    // alice's posting key does not meet alice's owner authority, so not carol's either
    const byPosting = await post(app, { tx: signedBy([carolOwner], [ALICE.postingWif]) });
    expect(byPosting.statusCode).to.equal(403);
    expect(byPosting.json()).to.include({ code: 'auth_failed' });
    expect(broadcasts).to.have.length(2);
    await app.close();
  });

  it('limits authority edits in their own window, leaving social ops their own budget', async () => {
    const { app, db, broadcasts } = await l2App();
    db.register(ALICE);
    const edit = () => signedBy([update('owner', singleKeyAuthority(ALICE.ownerPublicKey))], [ALICE.ownerWif]);
    for (let i = 0; i < 2; i += 1) expect((await post(app, { tx: edit() })).statusCode).to.equal(202);
    const limited = await post(app, { tx: edit() });
    expect(limited.statusCode).to.equal(429);
    expect(limited.json()).to.include({ code: 'rate_limited', retry_after_s: 541 });
    expect(limited.json<{ message: string }>().message).to.contain('2 authority edits per 3600 s');
    expect((await post(app, { tx: signed([follow()]) })).statusCode).to.equal(202);
    expect(broadcasts.map((b) => b.app)).to.deep.equal(['lite_account', 'lite_account', 'lite_social']);
    await app.close();
  });
});

describe('GET /names/:name/authority', () => {
  const member = (row: Partial<LiteAuthorityMemberRow> & Pick<LiteAuthorityMemberRow, 'role'>) => ({
    member_type: 'secp256k1',
    public_key: ALICE.postingPublicKey,
    ref_did: null,
    weight: 1,
    weight_threshold: 1,
    expires: null,
    meta: null,
    effective_until: null,
    active: true,
    ...row
  });

  it("answers every role's current members, an expired one with active: false, cacheable", async () => {
    const { app, db } = await l2App();
    db.register(ALICE);
    const meta = { kind: 'device', signer: 'https://signer.example', label: 'laptop' };
    db.views.set('alice', [
      member({ role: 'owner', public_key: ALICE.ownerPublicKey, meta: { kind: 'passkey', signer: 'https://s' } }),
      member({ role: 'posting' }),
      member({
        role: 'posting',
        public_key: 'STM-device',
        expires: '2026-10-23T11:00:00',
        effective_until: '2026-10-23T11:00:00',
        meta,
        active: false
      }),
      member({ role: 'posting', member_type: 'account', public_key: null, ref_did: 'did:hive:bob', weight: 1 })
    ]);
    const res = await app.inject({ method: 'GET', url: '/names/alice/authority' });
    expect(res.statusCode, res.body).to.equal(200);
    expect(res.headers['cache-control']).to.equal('public, max-age=3');
    expect(res.json()).to.deep.equal({
      ok: true,
      name: 'alice',
      head_block_time: '2026-10-23T12:00:00',
      roles: {
        owner: {
          weight_threshold: 1,
          members: [
            {
              type: 'secp256k1',
              value: ALICE.ownerPublicKey,
              weight: 1,
              expires: null,
              meta: { kind: 'passkey', signer: 'https://s' },
              effective_until: null,
              active: true
            }
          ]
        },
        posting: {
          weight_threshold: 1,
          members: [
            {
              type: 'secp256k1',
              value: ALICE.postingPublicKey,
              weight: 1,
              expires: null,
              meta: null,
              effective_until: null,
              active: true
            },
            {
              type: 'secp256k1',
              value: 'STM-device',
              weight: 1,
              expires: '2026-10-23T11:00:00',
              meta,
              effective_until: '2026-10-23T11:00:00',
              active: false
            },
            { account: 'did:hive:bob', weight: 1, effective_until: null, active: true }
          ]
        }
      }
    });
    await app.close();
  });

  it('answers 404 not_found for an unknown or ungrammatical name', async () => {
    const { app } = await l2App();
    for (const name of ['carol', 'NOT_A_NAME']) {
      const res = await app.inject({ method: 'GET', url: `/names/${name}/authority` });
      expect(res.statusCode).to.equal(404);
      expect(res.json()).to.include({ ok: false, code: 'not_found' });
    }
    await app.close();
  });
});
