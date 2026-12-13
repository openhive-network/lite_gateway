import { randomUUID } from 'node:crypto';
import {
  buildLiteDeleteRequest,
  buildLiteEditRequest,
  buildLiteReplyRequest,
  contentHash,
  createLiteIdentity,
  generateKeyPair,
  MAINNET_CHAIN_ID,
  tombstoneContent,
  type CommentContent,
  type LiteIdentity
} from '@hiveio/lite-account';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { noneCaptcha, type CaptchaVerifier } from '../src/captcha';
import type { BridgedComment, Broadcaster } from '../src/chain/bridge';
import type { L2Envelope } from '../src/chain/hive';
import type { HivedProbe, HivedStatus } from '../src/chain/hived-probe';
import type { GatewayConfig } from '../src/config';
import type { Db, Queryable } from '../src/db/client';
import type { PostRow } from '../src/db/posts';
import type { QueueRow } from '../src/db/root-queue';
import type { GraduationDeps } from '../src/graduation/create';
import type { RelayDeps } from '../src/relay/service';
import { TreasuryMonitor } from '../src/treasury/pass';
import { FakeAuthorities, FakeRelayedDigests, GRADUATION_OFF, withGraduation } from './fakes';

/** A database that answers every query with no rows (enough for the routes that do not relay). */
const emptyDb: Db = {
  query: async () => [],
  withTransaction: async (fn) => fn({ query: async () => [] }),
  end: async () => undefined
};

const cfg: GatewayConfig = {
  host: '::',
  port: 0,
  publicUrl: '/lite-gateway-api',
  dbUrl: 'postgresql://x',
  hiveApi: 'https://api.hive.blog',
  chainId: MAINNET_CHAIN_ID,
  apps: { account: 'lite_account', posts: 'lite_posts' },
  gates: [{ account: 'gate1', postingWif: generateKeyPair().wif, pool: 'default' }],
  maxExpirationMinutes: 60,
  maxBodyBytes: 65536,
  rootIntervalS: 300,
  replyIntervalS: 3,
  claimWaitMs: 0,
  quota: { rootPerDay: 3, repliesPerDay: 60 },
  captcha: { provider: 'none' },
  enableEdits: true,
  rateLimit: { ip: { max: 20, windowMs: 600_000 }, client: { max: 5, windowMs: 600_000 } },
  rootQueue: { depth: 50, maxWaitS: 3600, signWindowS: 120, tickMs: 5000, retentionH: 24 },
  l2: {
    apps: { lite_social: ['follow', 'unfollow', 'reblog'] },
    rate: { max: 2, windowMs: 600_000 },
    authorityRate: { max: 10, windowMs: 3_600_000 }
  },
  ...GRADUATION_OFF,
  logLevel: 'silent'
};

const probe = (status: HivedStatus): HivedProbe => ({ status: () => status });
const hivedUp = probe({ ok: true, head_block_age_s: 3, stale: false });

const stubBroadcaster: Broadcaster = {
  bridgedComment: async () => 'trx',
  deleteComment: async () => 'trx',
  tombstoneComment: async () => 'trx',
  relayL2: async () => 'trx'
};

function deps(overrides: Partial<RelayDeps> = {}): GraduationDeps {
  return withGraduation({
    cfg,
    db: emptyDb,
    captcha: noneCaptcha(),
    log: pino({ level: 'silent' }),
    broadcaster: stubBroadcaster,
    gates: new Map(cfg.gates.map((g) => [g.account, g])),
    ...overrides
  });
}

describe('HTTP surface', () => {
  it('serves the OpenAPI document at / and documents every registered route', async () => {
    const app = await buildApp(deps(), hivedUp, new TreasuryMonitor(cfg));
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).to.equal(200);
    const spec = res.json<{ paths: Record<string, unknown>; servers: { url: string }[] }>();
    expect(spec.servers[0]?.url).to.equal('/lite-gateway-api');
    const documented = new Set(Object.keys(spec.paths));
    const routes = app
      .printRoutes({ commonPrefix: false })
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('/'));
    for (const line of routes) {
      const path = line.split(' ')[0] ?? '';
      if (path === '/' || path === '/openapi.json') continue;
      expect(documented.has(path.replace(/:(\w+)/g, '{$1}')), `${path} is documented`).to.equal(true);
    }
    const features = res.json<{
      components: { schemas: { Info: { properties: { features: { required: string[]; properties: object } } } } };
    }>().components.schemas.Info.properties.features;
    expect(features.required).to.include('graduate_v2');
    expect(features.properties).to.have.nested.property('graduate_v2.type', 'boolean');
    await app.close();
  });
  it('answers the v0 info contract and the health routes', async () => {
    const app = await buildApp(deps(), hivedUp, new TreasuryMonitor(cfg));
    const info = await app.inject({ method: 'GET', url: '/api/lite-reply' });
    expect(info.json()).to.include({
      enabled: true,
      gate_account: 'gate1',
      chain_id: MAINNET_CHAIN_ID,
      public_url: '/lite-gateway-api'
    });
    expect(info.json<{ gate_accounts: string[] }>().gate_accounts).to.deep.equal(['gate1']);
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).to.equal(200);
    expect(health.json()).to.include({ status: 'degraded', database: true, gateways: 0 });
    expect(health.json<{ pools: unknown }>().pools).to.deep.equal({
      default: {
        reply: { ready: false, available_in_s: null },
        root: {
          ready: false,
          available_in_s: null,
          queue_len: 0,
          queue_depth: 50,
          can_queue: false,
          queue_wait_s: null
        }
      }
    });
    const sync = await app.inject({ method: 'GET', url: '/sync-status' });
    expect(sync.statusCode).to.equal(503);
    await app.close();
  });
  it('rejects malformed relay bodies, and edits and deletes while the kill switch is off', async () => {
    const app = await buildApp(deps({ cfg: { ...cfg, enableEdits: false } }), hivedUp, new TreasuryMonitor(cfg));
    const off = await app.inject({ method: 'GET', url: '/info' });
    expect(off.json<{ features: unknown }>().features).to.deep.equal({
      edits: false,
      deletes: false,
      tombstone_deletes: false,
      graduate_v2: true
    });
    const bad = await app.inject({ method: 'POST', url: '/reply', payload: { attester: 'x' } });
    expect(bad.statusCode).to.equal(400);
    expect(bad.json()).to.include({ ok: false, code: 'invalid_request' });
    const tx = {
      app: 'lite_posts',
      version: 1,
      operations: [{ method: 'attest_post', args: { l1_author: 'gate1' } }],
      expiration: '2026-10-15T12:00:00',
      signatures: []
    };
    const comment = { parent_author: 'a', parent_permlink: 'p', title: '', body: 'b', tags: [] };
    const edit = await app.inject({
      method: 'POST',
      url: '/edit',
      payload: { attester: 'brave-otter', l1_author: 'gate1', permlink: 'p', comment, attest_tx: tx }
    });
    expect(edit.statusCode).to.equal(501);
    expect(edit.json()).to.include({ code: 'edits_disabled' });
    const del = await app.inject({
      method: 'POST',
      url: '/delete',
      payload: { attester: 'brave-otter', l1_author: 'gate1', permlink: 'p', retract_tx: tx }
    });
    expect(del.statusCode).to.equal(501);
    expect(del.json()).to.include({ code: 'edits_disabled' });
    const other = await app.inject({
      method: 'POST',
      url: '/reply',
      payload: {
        attester: 'brave-otter',
        comment,
        attest_tx: { ...tx, operations: [{ method: 'attest_post', args: { l1_author: 'not-ours' } }] }
      }
    });
    expect(other.statusCode).to.equal(409);
    expect(other.json()).to.include({ code: 'wrong_gateway' });
    await app.close();
  });
});

/**
 * The statements /health makes, answered from one pool's state: gate1's reply and root waits
 * (null: the pool offers no gate) and the root queue's entries.
 */
function healthDb(pool: { reply: number | null; root: number | null; active?: number; queued?: number }): Db {
  const gate = {
    account: 'gate1',
    pool: 'default',
    enabled: true,
    accepts_new: true,
    last_root_post_at: pool.root === null ? null : new Date(Date.now() - (300 - pool.root) * 1000),
    last_reply_at: null,
    reserved_until: null
  };
  const query = async <R>(text: string, params: unknown[] = []): Promise<R[]> => {
    const rows = (r: unknown[]): R[] => (isRows<R>(r) ? r : []);
    if (text.includes('FROM (SELECT g.account')) {
      const wait = params[2] === true ? pool.root : pool.reply;
      return rows(wait === null ? [] : [{ account: 'gate1', available_in_s: wait }]);
    }
    if (text.includes('FROM lite_gateway.root_queue WHERE pool'))
      return rows([{ active: pool.active ?? 0, queued: pool.queued ?? 0 }]);
    if (text.includes('FROM lite_gateway.gateways g')) return rows(pool.root === null ? [] : [gate]);
    return [];
  };
  return { query, withTransaction: async (fn) => fn({ query }), end: async () => undefined };
}

describe('GET /health', () => {
  const health = async (db: Db, hived: HivedProbe, overrides: Partial<GatewayConfig> = {}) => {
    const app = await buildApp(deps({ db, cfg: { ...cfg, ...overrides } }), hived, new TreasuryMonitor(cfg));
    const res = await app.inject({ method: 'GET', url: '/health' });
    await app.close();
    return {
      code: res.statusCode,
      body: res.json<{ status: string; hived: HivedStatus; pools: Record<string, Record<string, unknown>> }>()
    };
  };

  it('is ok while a pool takes replies, and reports the root slot and queue', async () => {
    const { code, body } = await health(healthDb({ reply: 0, root: 212, active: 3, queued: 3 }), hivedUp);
    expect(code).to.equal(200);
    expect(body).to.include({ status: 'ok', database: true, gateways: 1 });
    expect(body.hived).to.deep.equal({ ok: true, head_block_age_s: 3, stale: false });
    expect(body.pools.default?.reply).to.deep.equal({ ready: true, available_in_s: 0 });
    expect(body.pools.default?.root).to.include({ ready: false, available_in_s: 212, queue_len: 3, queue_depth: 50 });
    expect(body.pools.default?.root).to.include({ can_queue: true });
  });

  it('holds a free root slot back from new posts while entries wait in the queue', async () => {
    const waiting = await health(healthDb({ reply: 0, root: 0, active: 1, queued: 1 }), hivedUp);
    expect(waiting.body.pools.default?.root).to.include({ ready: false, available_in_s: 0 });
    const empty = await health(healthDb({ reply: 0, root: 0 }), hivedUp);
    expect(empty.body.pools.default?.root).to.include({ ready: true, can_queue: true, queue_wait_s: 0 });
  });

  it('is degraded when hived does not answer, whatever the pools say', async () => {
    const down = probe({ ok: false, head_block_age_s: null, error: 'connect ECONNREFUSED' });
    const { code, body } = await health(healthDb({ reply: 0, root: 0 }), down);
    expect(code).to.equal(200);
    expect(body.status).to.equal('degraded');
    expect(body.hived).to.include({ ok: false, error: 'connect ECONNREFUSED' });
    expect(body.pools.default?.reply).to.include({ ready: true });
  });

  it('stays ok on a stale head', async () => {
    const stale = probe({ ok: true, head_block_age_s: 600, stale: true });
    expect((await health(healthDb({ reply: 0, root: 0 }), stale)).body.status).to.equal('ok');
  });

  it('is degraded when no pool takes a reply and the root queue is full', async () => {
    const full = await health(healthDb({ reply: 2, root: 200, active: 50, queued: 50 }), hivedUp);
    expect(full.body.status).to.equal('degraded');
    expect(full.body.pools.default?.root).to.include({ can_queue: false, queue_wait_s: null, queue_len: 50 });
    const off = await health(healthDb({ reply: 2, root: 200 }), hivedUp, {
      rootQueue: { ...cfg.rootQueue, depth: 0 }
    });
    expect(off.body.status).to.equal('degraded');
    const queueable = await health(healthDb({ reply: 2, root: 200 }), hivedUp);
    expect(queueable.body.status).to.equal('ok');
    expect(queueable.body.pools.default?.root).to.include({ can_queue: true, queue_wait_s: 200 });
  });

  it('is down (503) only when the database does not answer', async () => {
    const broken: Db = {
      query: async () => {
        throw new Error('connection refused');
      },
      withTransaction: async () => {
        throw new Error('connection refused');
      },
      end: async () => undefined
    };
    const { code, body } = await health(broken, hivedUp);
    expect(code).to.equal(503);
    expect(body).to.include({ status: 'down', database: false });
    expect(body.pools).to.deep.equal({});
  });
});

/** The fake answers each statement with rows shaped like that statement's RETURNING / SELECT list. */
function isRows<R>(_rows: unknown[]): _rows is R[] {
  return true;
}

/**
 * The rows the reply/edit/delete paths touch, kept in memory: the lite authorities (IDENTITY's
 * registered and indexed), the posts, the gate's reply slot and whether it was given back,
 * the identity and quota rows taken, the replay store, and the comments lite_posts indexed.
 */
class FakeGatewayDb implements Db {
  readonly authorities = new FakeAuthorities();
  readonly posts = new Map<string, PostRow>();
  readonly relayed = new FakeRelayedDigests();
  /** lite_posts.bridge_posts, as `<l1_author>/<permlink>`. */
  readonly bridged = new Set<string>();
  /** The comment operations HAF holds, as `<author>/<permlink>`. */
  readonly onChain = new Set<string>();
  /** The (author/permlink) comment operations asked of HAF. */
  readonly lookups: string[] = [];
  /** HAF's comment-operation lookup fails. */
  hafDown = false;
  released = false;
  identityTouches = 0;
  quotaTaken = 0;
  refunds = 0;

  constructor() {
    this.authorities.register(IDENTITY);
  }

  query = async <R>(text: string, params: unknown[] = []): Promise<R[]> => {
    const rows = (r: unknown[]): R[] => (isRows<R>(r) ? r : []);
    const replay = this.relayed.answer(text, params);
    if (replay) return rows(replay);
    const resolved = this.authorities.answer(text, params);
    if (resolved) return rows(resolved);
    const key = `${String(params[0])}/${String(params[1])}`;
    if (text.includes('FROM lite_account.lite_accounts'))
      return rows(this.authorities.roles.has(`did:lite:${String(params[0])}`) ? [{ x: 1 }] : []);
    if (text.includes('lite_posts.bridge_posts')) return rows(this.bridged.has(key) ? [{ x: 1 }] : []);
    if (text.includes('hive.account_operations_view')) {
      this.lookups.push(key);
      if (this.hafDown) throw new Error('canceling statement due to statement timeout');
      return rows(this.onChain.has(key) ? [{ x: 1 }] : []);
    }
    if (text.includes('INSERT INTO lite_gateway.identities')) {
      this.identityTouches += 1;
      return rows([{ tier: 'probation', registered_at: new Date(), banned_at: null, banned_reason: null }]);
    }
    if (text.includes('INSERT INTO lite_gateway.quota_ledger')) {
      this.quotaTaken += 1;
      return rows([{ ok: 1 }]);
    }
    if (text.includes('UPDATE lite_gateway.quota_ledger')) {
      this.refunds += 1;
      return [];
    }
    if (text.includes('INSERT INTO lite_gateway.posts')) {
      if (this.posts.has(key)) return [];
      const [l1_author, permlink, did, kind, pool, parent_author, parent_permlink, attest_signer] = params.map(String);
      this.posts.set(key, {
        ...livePost(),
        l1_author: l1_author ?? '',
        permlink: permlink ?? '',
        did: did ?? '',
        kind: kind === 'root' ? 'root' : 'reply',
        pool: pool ?? '',
        parent_author: parent_author ?? '',
        parent_permlink: parent_permlink ?? '',
        attest_signer: attest_signer ?? '',
        trx_id: null
      });
      return rows([{ permlink }]);
    }
    const booked = this.posts.get(key)?.trx_id === null;
    if (booked && text.includes('SET trx_id')) {
      Object.assign(this.posts.get(key) ?? {}, { trx_id: String(params[2]) });
      return [];
    }
    if (booked && text.includes('DELETE FROM lite_gateway.posts')) {
      this.posts.delete(key);
      return [];
    }
    if (text.includes('FROM lite_gateway.posts')) {
      const post = this.posts.get(key);
      return rows(post ? [{ ...post }] : []);
    }
    if (text.includes('UPDATE lite_gateway.gateways AS g')) return rows([{ previous: null }]);
    if (text.includes('UPDATE lite_gateway.gateways SET')) {
      this.released = true;
      return [];
    }
    const post = this.posts.get(key);
    if (post && text.includes('SET deleted_at')) {
      post.deleted_at = new Date();
      const mode = params[2];
      if (mode === 'l1_delete' || mode === 'tombstone') post.delete_mode = mode;
    } else if (post && text.includes('SET edited_at')) {
      post.edited_at = new Date();
      post.trx_id = String(params[5]);
    }
    return [];
  };

  withTransaction = async <T>(fn: (tx: Queryable) => Promise<T>): Promise<T> => fn(this);
  end = async () => undefined;
}

const IDENTITY = { ...createLiteIdentity('brave-otter'), registered: true };
const PARENT = { author: 'alice', permlink: 'hello-world' };
const PERMLINK = 're-alice-hello-world-abc';
const REFUSALS = [
  'Cannot delete a comment with replies.',
  'Cannot delete a comment with net positive votes.',
  'Cannot delete comment after payout.'
];

function livePost(owner = IDENTITY): PostRow {
  return {
    l1_author: 'gate1',
    permlink: PERMLINK,
    did: `did:lite:${owner.name}`,
    kind: 'reply',
    pool: 'default',
    parent_author: PARENT.author,
    parent_permlink: PARENT.permlink,
    attest_signer: owner.postingPublicKey,
    trx_id: 'trx0',
    created_at: new Date(),
    edited_at: null,
    deleted_at: null,
    delete_mode: null
  };
}

type Calls = {
  comments: BridgedComment[];
  tombstones: { c: BridgedComment; l2: L2Envelope[] }[];
  deletes: L2Envelope[][];
  /** The next this many bridgedComment broadcasts fail. */
  failComments: number;
};

/**
 * A broadcaster that records what it was asked to broadcast; deleteComment fails with
 * `deleteError` if set.
 */
function recordingBroadcaster(deleteError?: Error): { broadcaster: Broadcaster; calls: Calls } {
  const calls: Calls = { comments: [], tombstones: [], deletes: [], failComments: 0 };
  const broadcaster: Broadcaster = {
    bridgedComment: async (_gate, c) => {
      if (calls.failComments > 0) {
        calls.failComments -= 1;
        throw new Error('could not reach hived');
      }
      calls.comments.push(c);
      return 'trx-edit';
    },
    deleteComment: async (_gate, _permlink, l2) => {
      calls.deletes.push(l2);
      if (deleteError) throw deleteError;
      return 'trx-delete';
    },
    tombstoneComment: async (_gate, c, l2) => {
      calls.tombstones.push({ c, l2 });
      return 'trx-tombstone';
    },
    relayL2: async () => 'trx-l2'
  };
  return { broadcaster, calls };
}

async function relayApp(
  post: PostRow | undefined,
  deleteError?: Error,
  opts: { onChain?: string[]; captcha?: CaptchaVerifier } = {}
) {
  const db = new FakeGatewayDb();
  if (post) db.posts.set(`${post.l1_author}/${post.permlink}`, post);
  for (const comment of opts.onChain ?? []) db.onChain.add(comment);
  const { broadcaster, calls } = recordingBroadcaster(deleteError);
  const app = await buildApp(
    deps({ db, broadcaster, ...(opts.captcha ? { captcha: opts.captcha } : {}) }),
    hivedUp,
    new TreasuryMonitor(cfg)
  );
  return { app, db, calls };
}

function deleteRequest(identity = IDENTITY) {
  return buildLiteDeleteRequest({
    identity,
    l1Author: 'gate1',
    permlink: PERMLINK,
    parentAuthor: PARENT.author,
    parentPermlink: PARENT.permlink,
    chainId: MAINNET_CHAIN_ID
  }).request;
}

describe('edits', () => {
  const content: CommentContent = {
    parent_author: PARENT.author,
    parent_permlink: PARENT.permlink,
    title: '',
    body: 'edited body',
    tags: ['t']
  };
  const edit = (identity = IDENTITY) =>
    buildLiteEditRequest({ identity, l1Author: 'gate1', permlink: PERMLINK, content, chainId: MAINNET_CHAIN_ID })
      .request;

  it('re-posts the same permlink with the new content and attestation', async () => {
    const { app, db, calls } = await relayApp(livePost());
    const res = await app.inject({ method: 'POST', url: '/edit', payload: edit() });
    expect(res.statusCode, res.body).to.equal(200);
    expect(res.json()).to.deep.equal({ ok: true, trx_id: 'trx-edit', l1_author: 'gate1', permlink: PERMLINK });
    expect(calls.comments).to.deep.equal([{ kind: 'reply', attester: 'brave-otter', permlink: PERMLINK, content }]);
    expect(db.posts.get(`gate1/${PERMLINK}`)?.edited_at).to.be.instanceOf(Date);
    await app.close();
  });
  it("relays an edit signed by a key added to the account's posting authority after the post", async () => {
    const { app, db, calls } = await relayApp(livePost());
    const newDevice = { ...createLiteIdentity('brave-otter'), registered: true };
    db.authorities.set('did:lite:brave-otter', 'posting', {
      keys: [IDENTITY.postingPublicKey, newDevice.postingPublicKey]
    });
    const res = await app.inject({ method: 'POST', url: '/edit', payload: edit(newDevice) });
    expect(res.statusCode, res.body).to.equal(200);
    expect(calls.comments).to.have.length(1);
    await app.close();
  });
  it('answers auth_failed for a key outside the posting authority, whoever owns the post', async () => {
    for (const owner of [IDENTITY, { ...createLiteIdentity('calm-heron'), registered: true }]) {
      const { app, calls } = await relayApp(livePost(owner));
      const stranger = { ...createLiteIdentity('brave-otter'), registered: true };
      const res = await app.inject({ method: 'POST', url: '/edit', payload: edit(stranger) });
      expect(res.statusCode).to.equal(403);
      expect(res.json()).to.include({ code: 'auth_failed' });
      expect(calls.comments).to.have.length(0);
      await app.close();
    }
  });
  it("answers not_owner for someone else's post signed with the requester's valid posting key", async () => {
    const { app, calls } = await relayApp(livePost({ ...createLiteIdentity('calm-heron'), registered: true }));
    const res = await app.inject({ method: 'POST', url: '/edit', payload: edit() });
    expect(res.statusCode).to.equal(403);
    expect(res.json()).to.include({ code: 'not_owner' });
    expect(calls.comments).to.have.length(0);
    await app.close();
  });
  it('relays an edit for an authority met through an account member', async () => {
    const { app, db, calls } = await relayApp(livePost());
    const delegate = { ...createLiteIdentity('calm-heron'), registered: true };
    db.authorities.register(delegate);
    db.authorities.set('did:lite:brave-otter', 'posting', { keys: [], accounts: ['did:lite:calm-heron'] });
    const res = await app.inject({ method: 'POST', url: '/edit', payload: edit({ ...delegate, name: 'brave-otter' }) });
    expect(res.statusCode, res.body).to.equal(200);
    expect(calls.comments).to.have.length(1);
    await app.close();
  });
});

describe('deletes', () => {
  it("deletes on L1 with the user's retract_post", async () => {
    const { app, db, calls } = await relayApp(livePost());
    const request = deleteRequest();
    const res = await app.inject({ method: 'POST', url: '/delete', payload: request });
    expect(res.statusCode, res.body).to.equal(200);
    expect(res.json()).to.deep.equal({
      ok: true,
      trx_id: 'trx-delete',
      l1_author: 'gate1',
      permlink: PERMLINK,
      mode: 'l1_delete'
    });
    expect(calls.deletes).to.deep.equal([[request.retract_tx]]);
    expect(calls.tombstones).to.have.length(0);
    expect(db.posts.get(`gate1/${PERMLINK}`)).to.include({ delete_mode: 'l1_delete' });
    await app.close();
  });

  for (const refusal of REFUSALS) {
    it(`tombstones when hived answers "${refusal}"`, async () => {
      const error = new Error(
        `Non-typed Error during Wasm call\n10 assert_exception: Assert Exception\n${refusal}\n{...}`
      );
      const { app, db, calls } = await relayApp(livePost(), error);
      const request = deleteRequest();
      const res = await app.inject({ method: 'POST', url: '/delete', payload: request });
      expect(res.statusCode, res.body).to.equal(200);
      expect(res.json()).to.include({ ok: true, trx_id: 'trx-tombstone', mode: 'tombstone' });
      const tombstone = tombstoneContent(PARENT.author, PARENT.permlink);
      expect(calls.tombstones).to.deep.equal([
        {
          c: { kind: 'reply', attester: 'brave-otter', permlink: PERMLINK, content: tombstone },
          l2: [request.retract_tx, request.tombstone_attest_tx]
        }
      ]);
      expect(request.tombstone_attest_tx?.operations[0]?.args.content_hash).to.equal(
        contentHash(tombstone, MAINNET_CHAIN_ID)
      );
      expect(db.posts.get(`gate1/${PERMLINK}`)).to.include({ delete_mode: 'tombstone' });
      expect(db.released).to.equal(false);
      await app.close();
    });
  }

  it('tombstones a root post as a root post, unattested when the client sent no tombstone_attest_tx', async () => {
    const root = { ...livePost(), kind: 'root' as const, parent_author: '', parent_permlink: 'hive-123' };
    const { app, calls } = await relayApp(root, new Error(REFUSALS[0]));
    const { tombstone_attest_tx: _omitted, ...request } = buildLiteDeleteRequest({
      identity: IDENTITY,
      l1Author: 'gate1',
      permlink: PERMLINK,
      parentAuthor: '',
      parentPermlink: 'hive-123',
      chainId: MAINNET_CHAIN_ID
    }).request;
    const res = await app.inject({ method: 'POST', url: '/delete', payload: request });
    expect(res.json()).to.include({ mode: 'tombstone' });
    expect(calls.tombstones[0]?.c).to.deep.equal({
      kind: 'root',
      attester: 'brave-otter',
      permlink: PERMLINK,
      content: tombstoneContent('', 'hive-123')
    });
    expect(calls.tombstones[0]?.l2).to.deep.equal([request.retract_tx]);
    await app.close();
  });

  it('propagates any other broadcast failure, gives the slot back and leaves the post live', async () => {
    const { app, db, calls } = await relayApp(livePost(), new Error('missing required posting authority'));
    const res = await app.inject({ method: 'POST', url: '/delete', payload: deleteRequest() });
    expect(res.statusCode).to.equal(502);
    expect(res.json()).to.include({ code: 'broadcast_failed', message: 'missing required posting authority' });
    expect(calls.tombstones).to.have.length(0);
    expect(db.released).to.equal(true);
    expect(db.posts.get(`gate1/${PERMLINK}`)?.deleted_at).to.equal(null);
    await app.close();
  });

  it('surfaces the refusal for a post relayed before parents were recorded', async () => {
    const legacy = { ...livePost(), parent_author: null, parent_permlink: null };
    const { app, db, calls } = await relayApp(legacy, new Error(REFUSALS[0]));
    const res = await app.inject({ method: 'POST', url: '/delete', payload: deleteRequest() });
    expect(res.statusCode).to.equal(502);
    expect(res.json()).to.include({ code: 'broadcast_failed' });
    expect(calls.tombstones).to.have.length(0);
    expect(db.released).to.equal(true);
    await app.close();
  });

  it('refuses a tombstone attestation over other content', async () => {
    const { app, calls } = await relayApp({ ...livePost(), parent_permlink: 'another-parent' });
    const res = await app.inject({ method: 'POST', url: '/delete', payload: deleteRequest() });
    expect(res.statusCode).to.equal(400);
    expect(res.json()).to.include({ code: 'invalid_request' });
    expect(calls.deletes).to.have.length(0);
    await app.close();
  });

  it('relays a delete whose retraction and tombstone attestation are signed by two keys of the authority', async () => {
    const { app, db, calls } = await relayApp(livePost(), new Error(REFUSALS[0]));
    const phone = { ...createLiteIdentity('brave-otter'), registered: true };
    db.authorities.set('did:lite:brave-otter', 'posting', {
      keys: [IDENTITY.postingPublicKey, phone.postingPublicKey]
    });
    const request = { ...deleteRequest(phone), tombstone_attest_tx: deleteRequest().tombstone_attest_tx };
    const res = await app.inject({ method: 'POST', url: '/delete', payload: request });
    expect(res.statusCode, res.body).to.equal(200);
    expect(res.json()).to.include({ mode: 'tombstone' });
    expect(calls.tombstones[0]?.l2).to.deep.equal([request.retract_tx, request.tombstone_attest_tx]);
    await app.close();
  });

  it('answers auth_failed when the retraction or the tombstone attestation is outside the posting authority', async () => {
    const stranger = { ...createLiteIdentity('brave-otter'), registered: true };
    const badRetract = { ...deleteRequest(stranger), tombstone_attest_tx: deleteRequest().tombstone_attest_tx };
    const badTombstone = { ...deleteRequest(), tombstone_attest_tx: deleteRequest(stranger).tombstone_attest_tx };
    for (const request of [badRetract, badTombstone]) {
      const { app, calls } = await relayApp(livePost(), new Error(REFUSALS[0]));
      const res = await app.inject({ method: 'POST', url: '/delete', payload: request });
      expect(res.statusCode).to.equal(403);
      expect(res.json()).to.include({ code: 'auth_failed' });
      expect(calls.deletes).to.have.length(0);
      expect(calls.tombstones).to.have.length(0);
      await app.close();
    }
  });

  it("answers not_owner for someone else's post and not_found for an unknown or deleted one", async () => {
    const someoneElse = { ...createLiteIdentity('calm-heron'), registered: true };
    const owned = await relayApp(livePost(someoneElse));
    const notOwner = await owned.app.inject({ method: 'POST', url: '/delete', payload: deleteRequest() });
    expect(notOwner.statusCode).to.equal(403);
    expect(notOwner.json()).to.include({ code: 'not_owner' });
    await owned.app.close();

    const unknown = await relayApp(undefined);
    const notFound = await unknown.app.inject({ method: 'POST', url: '/delete', payload: deleteRequest() });
    expect(notFound.statusCode).to.equal(404);
    expect(notFound.json()).to.include({ code: 'not_found' });
    await unknown.app.close();

    const deleted = await relayApp({ ...livePost(), deleted_at: new Date(), delete_mode: 'l1_delete' });
    const again = await deleted.app.inject({ method: 'POST', url: '/delete', payload: deleteRequest() });
    expect(again.json()).to.include({ code: 'not_found' });
    await deleted.app.close();
  });
});

/**
 * The rows the new-post paths touch, in memory: the lite authorities (IDENTITY's registered
 * and indexed), gate1 posted a root 5 s ago (so its slot is taken unless `slotFree`), the
 * identity and quota rows taken, and the queue entries by queue_id.
 */
class FakeQueueDb implements Db {
  readonly authorities = new FakeAuthorities();
  readonly entries = new Map<string, QueueRow>();
  slotFree = false;
  refunds = 0;
  /** Whether this gateway relayed the identity's registration. */
  registered = true;
  identityTouches = 0;
  quotaTaken = 0;

  constructor() {
    this.authorities.register(IDENTITY);
  }

  readonly relayed = new FakeRelayedDigests();

  query = async <R>(text: string, params: unknown[] = []): Promise<R[]> => {
    const rows = (r: unknown[]): R[] => (isRows<R>(r) ? r : []);
    const replay = this.relayed.answer(text, params);
    if (replay) return rows(replay);
    const entry = this.entries.get(String(params[0]));
    const resolved = this.authorities.answer(text, params);
    if (resolved) return rows(resolved);
    if (text.includes('FROM lite_account.lite_accounts'))
      return rows(this.authorities.roles.has(`did:lite:${String(params[0])}`) ? [{ x: 1 }] : []);
    if (text.includes('INSERT INTO lite_gateway.identities')) {
      this.identityTouches += 1;
      const registeredAt = this.registered ? new Date() : null;
      return rows([{ tier: 'probation', registered_at: registeredAt, banned_at: null, banned_reason: null }]);
    }
    if (text.includes('INSERT INTO lite_gateway.quota_ledger')) {
      this.quotaTaken += 1;
      return rows([{ ok: 1 }]);
    }
    if (text.includes('UPDATE lite_gateway.quota_ledger')) {
      this.refunds += 1;
      return [];
    }
    if (text.includes('ready_until - now()')) return []; // no reservation of gate1
    if (text.includes('UPDATE lite_gateway.gateways AS g')) return rows(this.slotFree ? [{ previous: null }] : []);
    if (text.includes('AS available_in_s')) return rows([{ available_in_s: 295 }]);
    if (text.includes('FROM lite_gateway.gateways g ORDER BY'))
      return rows([
        {
          account: 'gate1',
          pool: 'default',
          enabled: true,
          accepts_new: true,
          last_root_post_at: new Date(Date.now() - 5000),
          last_reply_at: null,
          reserved_until: null
        }
      ]);
    if (text.includes('count(*) FILTER')) {
      const active = [...this.entries.values()].filter((e) => e.state === 'queued' || e.state === 'ready').length;
      return rows([{ active, queued: active }]);
    }
    if (text.includes('INSERT INTO lite_gateway.root_queue')) {
      const queueId = randomUUID();
      this.entries.set(queueId, {
        queue_id: queueId,
        did: String(params[0]),
        pool: String(params[1]),
        request: JSON.parse(String(params[2])),
        permlink: String(params[3]),
        content_hash: String(params[4]),
        state: 'queued',
        due_at: params[5] instanceof Date ? params[5] : new Date(),
        gate_account: null,
        ready_at: null,
        ready_until: null,
        trx_id: null,
        reason: null,
        created_at: new Date(),
        position: 1
      });
      return rows([{ queue_id: queueId }]);
    }
    if (text.includes('INSERT INTO lite_gateway.posts')) return rows([{ permlink: params[1] }]);
    if (text.includes('WHERE q.queue_id = $1')) return rows(entry ? [{ ...entry }] : []);
    if (entry && text.includes("SET state = 'done'") && entry.state !== 'done') {
      const previous = entry.state;
      Object.assign(entry, { state: 'done', trx_id: params[1], permlink: params[2], position: null });
      return rows([{ previous }]);
    }
    if (entry && text.includes("SET state = 'cancelled'") && (entry.state === 'queued' || entry.state === 'ready')) {
      Object.assign(entry, { state: 'cancelled', reason: 'cancelled', position: null });
      return rows([{ did: entry.did, request: entry.request }]);
    }
    return [];
  };

  withTransaction = async <T>(fn: (tx: Queryable) => Promise<T>): Promise<T> => fn(this);
  end = async () => undefined;
}

const ROOT = { parent_author: '', parent_permlink: 'test', title: 'A queued post', body: 'root body', tags: ['test'] };

function rootRequest(expirationMinutes = 10) {
  return buildLiteReplyRequest({
    identity: IDENTITY,
    gateAccount: 'gate1',
    chainId: MAINNET_CHAIN_ID,
    comment: ROOT,
    expirationMinutes
  }).request;
}

async function queueApp(rootQueue: Partial<GatewayConfig['rootQueue']> = {}) {
  const db = new FakeQueueDb();
  const app = await buildApp(
    deps({ db, cfg: { ...cfg, rootQueue: { ...cfg.rootQueue, ...rootQueue } } }),
    hivedUp,
    new TreasuryMonitor(cfg)
  );
  return { app, db };
}

/** Queue a root post (gate1's slot is taken) and make the entry ready on gate1 as the scheduler would. */
async function readyEntry(db: FakeQueueDb, app: Awaited<ReturnType<typeof buildApp>>, expirationMinutes: number) {
  const res = await app.inject({ method: 'POST', url: '/post', payload: rootRequest(expirationMinutes) });
  const id = res.json<{ queue_id: string }>().queue_id;
  const entry = db.entries.get(id);
  if (!entry) throw new Error('not queued');
  Object.assign(entry, {
    state: 'ready',
    gate_account: 'gate1',
    ready_at: new Date(),
    ready_until: new Date(Date.now() + 60_000),
    position: null
  });
  db.slotFree = true;
  return id;
}

describe('root-post queue', () => {
  it('advertises its limits in /info', async () => {
    const { app } = await queueApp({ depth: 7, maxWaitS: 900, signWindowS: 30 });
    const info = await app.inject({ method: 'GET', url: '/info' });
    expect(info.json<{ limits: { root_queue: unknown } }>().limits.root_queue).to.deep.equal({
      depth: 7,
      max_wait_s: 900,
      sign_window_s: 30
    });
    await app.close();
  });

  it('queues a root post whose slot is taken (202) and reports it while it waits', async () => {
    const { app, db } = await queueApp();
    const res = await app.inject({ method: 'POST', url: '/post', payload: rootRequest() });
    expect(res.statusCode, res.body).to.equal(202);
    const queued = res.json<{ queue_id: string; due_at: string; retry_after_s: number }>();
    expect(queued).to.include({ ok: false, code: 'queued' });
    expect(queued.queue_id).to.match(/^[0-9a-f-]{36}$/);
    expect(queued.retry_after_s).to.be.within(290, 300);
    expect(res.headers['retry-after']).to.equal(String(queued.retry_after_s));
    expect(db.entries.get(queued.queue_id)?.request).to.not.have.property('captcha_token');

    const status = await app.inject({ method: 'GET', url: `/queue/${queued.queue_id}` });
    expect(status.statusCode).to.equal(200);
    expect(status.json()).to.include({ ok: true, id: queued.queue_id, state: 'queued', position: 1 });
    expect(status.json()).to.have.keys('ok', 'id', 'state', 'position', 'due_at', 'retry_after_s');
    const early = await app.inject({ method: 'POST', url: `/queue/${queued.queue_id}/post`, payload: {} });
    expect(early.statusCode).to.equal(409);
    expect(early.json()).to.include({ code: 'queue_not_ready' });
    await app.close();
  });

  it('answers pool_busy, refunding the quota, when the queue is off or full', async () => {
    const off = await queueApp({ depth: 0 });
    const busy = await off.app.inject({ method: 'POST', url: '/post', payload: rootRequest() });
    expect(busy.statusCode).to.equal(503);
    expect(busy.json()).to.include({ ok: false, code: 'pool_busy', retry_after_s: 295 });
    expect(off.db.entries.size).to.equal(0);
    expect(off.db.refunds).to.equal(1);
    await off.app.close();

    const full = await queueApp({ depth: 1 });
    expect((await full.app.inject({ method: 'POST', url: '/post', payload: rootRequest() })).statusCode).to.equal(202);
    const second = await full.app.inject({ method: 'POST', url: '/post', payload: rootRequest() });
    expect(second.statusCode).to.equal(503);
    expect(second.json()).to.include({ code: 'pool_busy' });
    expect(full.db.entries.size).to.equal(1);
    await full.app.close();

    const tooLong = await queueApp({ maxWaitS: 60 });
    const far = await tooLong.app.inject({ method: 'POST', url: '/post', payload: rootRequest() });
    expect(far.json()).to.include({ code: 'pool_busy' });
    await tooLong.app.close();
  });

  it('answers not_found for an unknown or malformed queue id', async () => {
    const { app } = await queueApp();
    for (const id of [randomUUID(), 'not-a-uuid']) {
      const res = await app.inject({ method: 'GET', url: `/queue/${id}` });
      expect(res.statusCode).to.equal(404);
      expect(res.json()).to.include({ ok: false, code: 'not_found' });
    }
    await app.close();
  });

  it('asks for a re-signature when the original attestation runs out, then posts the re-signed request', async () => {
    const { app, db } = await queueApp();
    const id = await readyEntry(db, app, 0.25);
    const ready = await app.inject({ method: 'GET', url: `/queue/${id}` });
    expect(ready.json()).to.include({ state: 'ready', gate_account: 'gate1' });
    expect(ready.json()).to.have.property('ready_until');

    const empty = await app.inject({ method: 'POST', url: `/queue/${id}/post`, payload: {} });
    expect(empty.statusCode).to.equal(409);
    expect(empty.json()).to.include({ code: 'queue_resign_required' });

    const resigned = rootRequest();
    const posted = await app.inject({ method: 'POST', url: `/queue/${id}/post`, payload: resigned });
    expect(posted.statusCode, posted.body).to.equal(200);
    const permlink = resigned.attest_tx.operations[0]?.args.permlink;
    expect(posted.json()).to.deep.equal({ ok: true, trx_id: 'trx', l1_author: 'gate1', permlink });
    const done = await app.inject({ method: 'GET', url: `/queue/${id}` });
    expect(done.json()).to.include({ state: 'done', trx_id: 'trx', l1_author: 'gate1', permlink });

    const again = await app.inject({ method: 'POST', url: `/queue/${id}/post`, payload: {} });
    expect(again.statusCode).to.equal(409);
    expect(again.json()).to.include({ code: 'queue_not_ready' });
    const cancel = await app.inject({ method: 'DELETE', url: `/queue/${id}` });
    expect(cancel.statusCode).to.equal(409);
    expect(cancel.json()).to.include({ code: 'queue_not_ready' });
    await app.close();
  });

  it('posts the queued request itself when its attestation still fits the reserved gate', async () => {
    const { app, db } = await queueApp();
    const id = await readyEntry(db, app, 10);
    const posted = await app.inject({ method: 'POST', url: `/queue/${id}/post`, payload: {} });
    expect(posted.statusCode, posted.body).to.equal(200);
    expect(posted.json()).to.include({ ok: true, l1_author: 'gate1', permlink: db.entries.get(id)?.permlink });
    await app.close();
  });

  it('answers queue_expired (410) for an expired entry and cancels a waiting one', async () => {
    const { app, db } = await queueApp();
    const id = await readyEntry(db, app, 10);
    Object.assign(db.entries.get(id) ?? {}, { state: 'expired', reason: 'sign_window_elapsed' });
    const late = await app.inject({ method: 'POST', url: `/queue/${id}/post`, payload: {} });
    expect(late.statusCode).to.equal(410);
    expect(late.json()).to.include({ code: 'queue_expired' });
    expect((await app.inject({ method: 'GET', url: `/queue/${id}` })).json()).to.include({
      state: 'expired',
      reason: 'sign_window_elapsed'
    });

    db.slotFree = false;
    const queued = await app.inject({ method: 'POST', url: '/post', payload: rootRequest() });
    const other = queued.json<{ queue_id: string }>().queue_id;
    const refundsBefore = db.refunds;
    const cancel = await app.inject({ method: 'DELETE', url: `/queue/${other}` });
    expect(cancel.statusCode, cancel.body).to.equal(200);
    expect(cancel.json()).to.include({ ok: true, id: other, state: 'cancelled', reason: 'cancelled' });
    expect(db.refunds).to.equal(refundsBefore + 1);
    await app.close();
  });
});

async function newPostApp() {
  const db = new FakeQueueDb();
  db.slotFree = true;
  const { broadcaster, calls } = recordingBroadcaster();
  const app = await buildApp(deps({ db, broadcaster }), hivedUp, new TreasuryMonitor(cfg));
  return { app, db, calls };
}

const REPLY: CommentContent = {
  parent_author: PARENT.author,
  parent_permlink: PARENT.permlink,
  title: '',
  body: 'a reply',
  tags: []
};

const newPost = (identity: typeof IDENTITY, comment = REPLY) =>
  buildLiteReplyRequest({ identity, gateAccount: 'gate1', chainId: MAINNET_CHAIN_ID, comment }).request;

describe("new posts: the attestation against the account's posting authority", () => {
  it('relays a reply or root post signed by a key of the posting authority', async () => {
    const { app, calls } = await newPostApp();
    const res = await app.inject({ method: 'POST', url: '/reply', payload: newPost(IDENTITY) });
    expect(res.statusCode, res.body).to.equal(200);
    expect(calls.comments).to.have.length(1);
    await app.close();
  });

  it('answers auth_failed for a key outside it, broadcasting nothing and taking no quota or identity row', async () => {
    for (const [url, comment] of [
      ['/reply', REPLY],
      ['/post', ROOT]
    ] as const) {
      const { app, db, calls } = await newPostApp();
      const impostor = { ...createLiteIdentity('brave-otter'), registered: true };
      const res = await app.inject({ method: 'POST', url, payload: newPost(impostor, comment) });
      expect(res.statusCode).to.equal(403);
      expect(res.json()).to.include({ code: 'auth_failed' });
      expect(calls.comments).to.have.length(0);
      expect(db.quotaTaken).to.equal(0);
      expect(db.identityTouches).to.equal(0);
      expect(db.entries.size).to.equal(0);
      await app.close();
    }
  });

  it('answers auth_failed for a posting key whose membership has expired', async () => {
    const { app, db, calls } = await newPostApp();
    db.authorities.expired.add(IDENTITY.postingPublicKey);
    const res = await app.inject({ method: 'POST', url: '/reply', payload: newPost(IDENTITY) });
    expect(res.json()).to.include({ code: 'auth_failed' });
    expect(calls.comments).to.have.length(0);
    await app.close();
  });

  it('relays a post whose authority is met through an account member', async () => {
    const { app, db, calls } = await newPostApp();
    const delegate = { ...createLiteIdentity('calm-heron'), registered: true };
    db.authorities.register(delegate);
    db.authorities.set('did:lite:brave-otter', 'posting', { keys: [], accounts: ['did:lite:calm-heron'] });
    const res = await app.inject({
      method: 'POST',
      url: '/reply',
      payload: newPost({ ...delegate, name: 'brave-otter' })
    });
    expect(res.statusCode, res.body).to.equal(200);
    expect(calls.comments).to.have.length(1);
    expect(calls.comments[0]).to.include({ kind: 'reply', attester: 'brave-otter' });
    await app.close();
  });

  it('relays a first post by its register_tx, with no authority to look up yet', async () => {
    const { app, db, calls } = await newPostApp();
    db.registered = false;
    const fresh = { ...createLiteIdentity('quiet-lynx'), registered: false };
    const res = await app.inject({ method: 'POST', url: '/reply', payload: newPost(fresh) });
    expect(res.statusCode, res.body).to.equal(200);
    expect(calls.comments).to.have.length(1);
    await app.close();
  });

  it('answers relay_unavailable with retry_after_s for an account registered here but not indexed yet', async () => {
    const { app, calls } = await newPostApp();
    const justRegistered = { ...createLiteIdentity('quiet-lynx'), registered: true };
    const res = await app.inject({ method: 'POST', url: '/reply', payload: newPost(justRegistered) });
    expect(res.statusCode).to.equal(503);
    expect(res.json()).to.include({ code: 'relay_unavailable', retry_after_s: 3 });
    expect(calls.comments).to.have.length(0);
    await app.close();
  });
});

const OTHER = { ...createLiteIdentity('calm-heron'), registered: true };
/** A new post's request attesting `permlink` of gate1 by `identity`: what anyone can sign for its own name. */
function newPostAt(permlink: string, identity: LiteIdentity, comment: CommentContent) {
  const { attest_tx } = buildLiteEditRequest({
    identity,
    l1Author: 'gate1',
    permlink,
    content: comment,
    chainId: MAINNET_CHAIN_ID
  }).request;
  return { attester: identity.name, comment, attest_tx };
}

describe('a new post takes only a free permlink', () => {
  const overwrite = { ...REPLY, body: 'overwritten' };

  it("refuses another account's live permlink: nothing charged or broadcast, the post unchanged", async () => {
    const { app, db, calls } = await relayApp(livePost());
    db.authorities.register(OTHER);
    const res = await app.inject({ method: 'POST', url: '/reply', payload: newPostAt(PERMLINK, OTHER, overwrite) });
    expect(res.statusCode).to.equal(409);
    expect(res.json()).to.include({ code: 'permlink_taken' });
    expect(calls.comments).to.have.length(0);
    expect(db.quotaTaken).to.equal(0);
    expect(db.identityTouches).to.equal(0);
    expect(db.relayed.digests.size).to.equal(0);
    expect(db.posts.get(`gate1/${PERMLINK}`)).to.include({
      did: 'did:lite:brave-otter',
      trx_id: 'trx0',
      edited_at: null
    });
    await app.close();
  });

  it("refuses the owner's own live permlink: an edit goes through /edit", async () => {
    const { app, calls } = await relayApp(livePost());
    const res = await app.inject({ method: 'POST', url: '/reply', payload: newPostAt(PERMLINK, IDENTITY, overwrite) });
    expect(res.statusCode).to.equal(409);
    expect(res.json<{ message: string }>()).to.include({ code: 'permlink_taken' });
    expect(res.json<{ message: string }>().message).to.match(/\/edit/);
    expect(calls.comments).to.have.length(0);
    await app.close();
  });

  it('refuses a deleted permlink whoever attests it', async () => {
    for (const who of [IDENTITY, OTHER]) {
      const { app, db, calls } = await relayApp({ ...livePost(), deleted_at: new Date(), delete_mode: 'l1_delete' });
      db.authorities.register(OTHER);
      const res = await app.inject({ method: 'POST', url: '/reply', payload: newPostAt(PERMLINK, who, REPLY) });
      expect(res.json()).to.include({ code: 'permlink_taken' });
      expect(calls.comments).to.have.length(0);
      await app.close();
    }
  });

  it('refuses a comment of the gate this gateway never booked: lite_posts first, else HAF', async () => {
    const root = { parent_author: '', parent_permlink: 'test', title: 'T', body: 'root', tags: ['test'] };
    const onChain = await relayApp(undefined, undefined, { onChain: [`gate1/${PERMLINK}`] });
    const res = await onChain.app.inject({
      method: 'POST',
      url: '/post',
      payload: newPostAt(PERMLINK, IDENTITY, root)
    });
    expect(res.statusCode).to.equal(409);
    expect(res.json()).to.include({ code: 'permlink_taken' });
    expect(onChain.db.lookups).to.deep.equal([`gate1/${PERMLINK}`]);
    expect(onChain.calls.comments).to.have.length(0);
    expect(onChain.db.quotaTaken).to.equal(0);
    await onChain.app.close();

    const indexed = await relayApp(undefined);
    indexed.db.bridged.add(`gate1/${PERMLINK}`);
    const again = await indexed.app.inject({
      method: 'POST',
      url: '/reply',
      payload: newPostAt(PERMLINK, IDENTITY, REPLY)
    });
    expect(again.json()).to.include({ code: 'permlink_taken' });
    expect(indexed.db.lookups).to.deep.equal([]);
    await indexed.app.close();
  });

  it('relays a free permlink once HAF says it is free', async () => {
    const { app, db, calls } = await relayApp(undefined);
    const req = newPost(IDENTITY);
    const res = await app.inject({ method: 'POST', url: '/reply', payload: req });
    expect(res.statusCode, res.body).to.equal(200);
    expect(db.lookups).to.have.length(1);
    expect(calls.comments).to.have.length(1);
    expect(db.quotaTaken).to.equal(1);
    expect(db.relayed.digests.size).to.equal(1);
    await app.close();
  });

  it('answers relay_unavailable when HAF cannot say whether the permlink is free, charging nothing', async () => {
    const { app, db, calls } = await relayApp(undefined);
    db.hafDown = true;
    const res = await app.inject({ method: 'POST', url: '/reply', payload: newPostAt(PERMLINK, IDENTITY, REPLY) });
    expect(res.statusCode).to.equal(503);
    expect(res.json()).to.include({ code: 'relay_unavailable' });
    expect(db.lookups).to.deep.equal([`gate1/${PERMLINK}`]);
    expect(calls.comments).to.have.length(0);
    expect(db.quotaTaken).to.equal(0);
    expect(db.relayed.digests.size).to.equal(0);
    await app.close();
  });

  it('refuses a permlink another post booked while it waited for the slot, giving back slot and charge', async () => {
    const { app, db, calls } = await relayApp(undefined);
    db.authorities.register(OTHER);
    const query = db.query;
    db.query = async <R>(text: string, params: unknown[] = []): Promise<R[]> => {
      if (text.includes('UPDATE lite_gateway.gateways AS g'))
        db.posts.set(`gate1/${PERMLINK}`, { ...livePost(OTHER), trx_id: null });
      return query<R>(text, params);
    };
    const res = await app.inject({ method: 'POST', url: '/reply', payload: newPostAt(PERMLINK, IDENTITY, REPLY) });
    expect(res.statusCode).to.equal(409);
    expect(res.json()).to.include({ code: 'permlink_taken' });
    expect(db.lookups).to.have.length(1);
    expect(calls.comments).to.have.length(0);
    expect(db.released).to.equal(true);
    expect(db.refunds).to.equal(1);
    expect(db.relayed.digests.size).to.equal(0);
    expect(db.posts.get(`gate1/${PERMLINK}`)).to.include({ did: 'did:lite:calm-heron', trx_id: null });
    await app.close();
  });

  it('answers not_found for an edit of a post booked but not yet broadcast', async () => {
    const { app, calls } = await relayApp({ ...livePost(), trx_id: null });
    const edit = buildLiteEditRequest({
      identity: IDENTITY,
      l1Author: 'gate1',
      permlink: PERMLINK,
      content: { ...REPLY, body: 'edited' },
      chainId: MAINNET_CHAIN_ID
    }).request;
    const res = await app.inject({ method: 'POST', url: '/edit', payload: edit });
    expect(res.statusCode).to.equal(404);
    expect(res.json()).to.include({ code: 'not_found' });
    expect(calls.comments).to.have.length(0);
    await app.close();
  });
});

describe('a relayed transaction is relayed once', () => {
  it('answers 409 replayed for a byte-identical edit, charging and broadcasting nothing', async () => {
    const { app, calls } = await relayApp(livePost());
    const edit = buildLiteEditRequest({
      identity: IDENTITY,
      l1Author: 'gate1',
      permlink: PERMLINK,
      content: { ...REPLY, body: 'edited' },
      chainId: MAINNET_CHAIN_ID
    }).request;
    expect((await app.inject({ method: 'POST', url: '/edit', payload: edit })).statusCode).to.equal(200);
    const again = await app.inject({ method: 'POST', url: '/edit', payload: edit });
    expect(again.statusCode).to.equal(409);
    expect(again.json()).to.include({ code: 'replayed' });
    expect(calls.comments).to.have.length(1);
    await app.close();
  });

  it('answers replayed for a delete sent again, and permlink_taken for the deleted reply sent again', async () => {
    const { app, db, calls } = await relayApp(undefined);
    const reply = buildLiteReplyRequest({
      identity: IDENTITY,
      gateAccount: 'gate1',
      chainId: MAINNET_CHAIN_ID,
      comment: REPLY
    });
    expect((await app.inject({ method: 'POST', url: '/reply', payload: reply.request })).statusCode).to.equal(200);
    const del = buildLiteDeleteRequest({
      identity: IDENTITY,
      l1Author: 'gate1',
      permlink: reply.permlink,
      parentAuthor: PARENT.author,
      parentPermlink: PARENT.permlink,
      chainId: MAINNET_CHAIN_ID
    }).request;
    expect((await app.inject({ method: 'POST', url: '/delete', payload: del })).statusCode).to.equal(200);
    const deleteAgain = await app.inject({ method: 'POST', url: '/delete', payload: del });
    expect(deleteAgain.statusCode).to.equal(409);
    expect(deleteAgain.json()).to.include({ code: 'replayed' });
    const replyAgain = await app.inject({ method: 'POST', url: '/reply', payload: reply.request });
    expect(replyAgain.json()).to.include({ code: 'permlink_taken' });
    expect(calls.comments).to.have.length(1);
    expect(calls.deletes).to.have.length(1);
    expect(db.quotaTaken).to.equal(1);
    await app.close();
  });

  it('gives the charge back when the broadcast fails, so the same request can be retried', async () => {
    const { app, db, calls } = await relayApp(undefined);
    calls.failComments = 1;
    const req = newPost(IDENTITY);
    const failed = await app.inject({ method: 'POST', url: '/reply', payload: req });
    expect(failed.statusCode).to.equal(502);
    expect(db.relayed.digests.size).to.equal(0);
    expect(db.refunds).to.equal(1);
    const retried = await app.inject({ method: 'POST', url: '/reply', payload: req });
    expect(retried.statusCode, retried.body).to.equal(200);
    await app.close();
  });

  it('writes no identity row and charges nothing for a first post refused its CAPTCHA', async () => {
    const captcha: CaptchaVerifier = { provider: 'turnstile', required: true, verify: async () => false };
    const { app, db, calls } = await relayApp(undefined, undefined, { captcha });
    const newcomer = createLiteIdentity('shy-newt');
    const res = await app.inject({ method: 'POST', url: '/reply', payload: newPost(newcomer) });
    expect(res.statusCode).to.equal(400);
    expect(res.json()).to.include({ code: 'captcha_required' });
    expect(db.identityTouches).to.equal(0);
    expect(db.quotaTaken).to.equal(0);
    expect(db.relayed.digests.size).to.equal(0);
    expect(calls.comments).to.have.length(0);
    await app.close();
  });
});
