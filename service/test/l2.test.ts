import {
  buildSocialOp,
  createLiteIdentity,
  decodePublicKey,
  generateKeyPair,
  l2Expiration,
  l2SignedFields,
  MAINNET_CHAIN_ID,
  signL2Operations,
  signL2Transaction,
  type L2Operation,
  type L2Transaction,
  type LiteIdentity
} from '@hiveio/lite-account';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { noneCaptcha } from '../src/captcha';
import type { Broadcaster } from '../src/chain/bridge';
import { loadConfig } from '../src/config';
import type { Db, Queryable } from '../src/db/client';
import type { RelayDeps } from '../src/relay/service';

const GATE_WIF = generateKeyPair().wif;
const cfg = loadConfig({
  LITE_GATEWAY_DB_URL: 'postgresql://x',
  LITE_GATEWAY_GATE_ACCOUNT: 'gate1',
  LITE_GATEWAY_GATE_POSTING_WIF: GATE_WIF,
  LITE_GATEWAY_CLAIM_WAIT_MS: '0',
  LITE_GATEWAY_L2_RATE: '3/600'
});

/** The fake answers each statement with rows shaped like that statement's RETURNING / SELECT list. */
function isRows<R>(_rows: unknown[]): _rows is R[] {
  return true;
}

type Relay = { id: string; did: string; app: string; methods: string[]; gate: string | null; trx_id: string | null };

/** The rows /l2 reads and writes: lite posting authorities, the gate's reply slot, l2_relays. */
class FakeL2Db implements Db {
  readonly authorities = new Map<string, string[]>();
  readonly relays: Relay[] = [];
  released = false;
  private nextId = 1;

  query = async <R>(text: string, params: unknown[] = []): Promise<R[]> => {
    const rows = (r: unknown[]): R[] => (isRows<R>(r) ? r : []);
    const keys = this.authorities.get(String(params[0]));
    if (text.includes('FROM lite_account.lite_authority_threshold')) return rows(keys ? [{ weight_threshold: 1 }] : []);
    if (text.includes('FROM lite_account.lite_authority_key'))
      return rows((keys ?? []).map((k) => ({ public_key: decodePublicKey(k), weight: 1 })));
    if (text.includes('INSERT INTO lite_gateway.identities'))
      return rows([{ tier: 'probation', registered_at: null, banned_at: null, banned_reason: null }]);
    if (text.includes('count(*)')) {
      const hits = this.relays.filter((r) => r.did === params[0]).length;
      return rows([{ hits, retry_after_s: hits > 0 ? 540.2 : null }]);
    }
    if (text.includes('INSERT INTO lite_gateway.l2_relays')) {
      const id = String(this.nextId++);
      const methods = Array.isArray(params[2]) ? params[2].map(String) : [];
      this.relays.push({ id, did: String(params[0]), app: String(params[1]), methods, gate: null, trx_id: null });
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
    }
  };
  const deps: RelayDeps = {
    cfg,
    db,
    broadcaster,
    captcha: noneCaptcha(),
    log: pino({ level: 'silent' }),
    gates: new Map(cfg.gates.map((g) => [g.account, g]))
  };
  const app = await buildApp(deps, { status: () => ({ ok: true, head_block_age_s: 3, stale: false }) });
  return { app, db, broadcasts };
}

const ALICE: LiteIdentity = { ...createLiteIdentity('alice'), registered: true };
const BOB = 'did:lite:bob';

function signed(ops: L2Operation[], identity = ALICE, app = 'lite_social'): L2Transaction {
  return signL2Operations(ops, identity.postingWif, app, l2Expiration(10), MAINNET_CHAIN_ID);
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
    db.authorities.set('alice', [ALICE.postingPublicKey]);
    const tx = signed([follow()]);
    const res = await post(app, { tx, client_id: 'c1' });
    expect(res.statusCode, res.body).to.equal(202);
    expect(res.json()).to.deep.equal({ ok: true, trx_id: 'trx-1', gate: 'gate1', app: 'lite_social' });
    expect(broadcasts).to.deep.equal([{ gate: 'gate1', app: 'lite_social', json: JSON.stringify(tx) }]);
    expect(db.relays).to.deep.equal([
      { id: '1', did: 'did:lite:alice', app: 'lite_social', methods: ['follow'], gate: 'gate1', trx_id: 'trx-1' }
    ]);
    await app.close();
  });

  it('relays the tx text byte for byte, fields unknown to the gateway and key order included', async () => {
    const { app, db, broadcasts } = await l2App();
    db.authorities.set('alice', [ALICE.postingPublicKey]);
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

  it('relays the same transaction again: replay is for the app’s receipts to refuse', async () => {
    const { app, db, broadcasts } = await l2App();
    db.authorities.set('alice', [ALICE.postingPublicKey]);
    const tx = signed([follow()]);
    expect((await post(app, { tx })).statusCode).to.equal(202);
    expect((await post(app, { tx })).statusCode).to.equal(202);
    expect(broadcasts.map((b) => b.json)).to.deep.equal([JSON.stringify(tx), JSON.stringify(tx)]);
    await app.close();
  });

  it('refuses apps and methods outside the allow-list', async () => {
    const { app, db, broadcasts } = await l2App();
    db.authorities.set('alice', [ALICE.postingPublicKey]);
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
    db.authorities.set('alice', [ALICE.postingPublicKey]);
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
    db.authorities.set('alice', [ALICE.postingPublicKey]);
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
    db.authorities.set('alice', [ALICE.postingPublicKey]);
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
    db.authorities.set('alice', [ALICE.postingPublicKey]);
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
    db.authorities.set('alice', [ALICE.postingPublicKey]);
    const res = await post(app, { tx: signed([follow()]) });
    expect(res.statusCode).to.equal(502);
    expect(res.json()).to.include({ code: 'broadcast_failed', message: 'missing required posting authority' });
    expect(db.released).to.equal(true);
    expect(db.relays).to.have.length(0);
    await app.close();
  });

  it('advertises what it relays in GET /info', async () => {
    const { app } = await l2App();
    const info = await app.inject({ method: 'GET', url: '/info' });
    const l2 = info.json<{ limits: { l2: { apps: Record<string, string[]>; rate: unknown } } }>().limits.l2;
    expect(Object.keys(l2.apps)).to.deep.equal(['lite_social']);
    expect(l2.apps.lite_social).to.include('follow');
    expect(l2).to.deep.include({ rate: { max: 3, window_s: 600 }, max_tx_bytes: 16384, max_operations: 10 });
    await app.close();
  });
});
