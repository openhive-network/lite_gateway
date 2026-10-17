import {
  buildLiteDeleteRequest,
  buildLiteEditRequest,
  contentHash,
  createLiteIdentity,
  generateKeyPair,
  MAINNET_CHAIN_ID,
  tombstoneContent,
  type CommentContent
} from '@hiveio/lite-account';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { noneCaptcha } from '../src/captcha';
import type { BridgedComment, Broadcaster } from '../src/chain/bridge';
import type { L2Envelope } from '../src/chain/hive';
import type { GatewayConfig } from '../src/config';
import type { Db, Queryable } from '../src/db/client';
import type { PostRow } from '../src/db/posts';
import type { RelayDeps } from '../src/relay/service';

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
  logLevel: 'silent'
};

const stubBroadcaster: Broadcaster = {
  bridgedComment: async () => 'trx',
  deleteComment: async () => 'trx',
  tombstoneComment: async () => 'trx'
};

function deps(overrides: Partial<RelayDeps> = {}): RelayDeps {
  return {
    cfg,
    db: emptyDb,
    captcha: noneCaptcha(),
    log: pino({ level: 'silent' }),
    broadcaster: stubBroadcaster,
    gates: new Map(cfg.gates.map((g) => [g.account, g])),
    ...overrides
  };
}

describe('HTTP surface', () => {
  it('serves the OpenAPI document at / and documents every registered route', async () => {
    const app = await buildApp(deps());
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
    await app.close();
  });
  it('answers the v0 info contract and the health routes', async () => {
    const app = await buildApp(deps());
    const info = await app.inject({ method: 'GET', url: '/api/lite-reply' });
    expect(info.json()).to.include({ enabled: true, gate_account: 'gate1', chain_id: MAINNET_CHAIN_ID });
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).to.equal(200);
    expect(health.json()).to.include({ status: 'degraded', database: true, gateways: 0 });
    const sync = await app.inject({ method: 'GET', url: '/sync-status' });
    expect(sync.statusCode).to.equal(503);
    await app.close();
  });
  it('rejects malformed relay bodies, and edits and deletes while the kill switch is off', async () => {
    const app = await buildApp(deps({ cfg: { ...cfg, enableEdits: false } }));
    const off = await app.inject({ method: 'GET', url: '/info' });
    expect(off.json<{ features: unknown }>().features).to.deep.equal({
      edits: false,
      deletes: false,
      tombstone_deletes: false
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

/** The fake answers each statement with rows shaped like that statement's RETURNING / SELECT list. */
function isRows<R>(_rows: unknown[]): _rows is R[] {
  return true;
}

/**
 * The lite_gateway rows the edit/delete paths touch, kept in memory: one post, the gate's
 * reply slot, and whether the slot was given back.
 */
class FakeGatewayDb implements Db {
  readonly posts = new Map<string, PostRow>();
  released = false;

  query = async <R>(text: string, params: unknown[] = []): Promise<R[]> => {
    const rows = (r: unknown[]): R[] => (isRows<R>(r) ? r : []);
    if (text.includes('INSERT INTO lite_gateway.identities'))
      return rows([{ tier: 'probation', registered_at: new Date(), banned_at: null, banned_reason: null }]);
    if (text.includes('FROM lite_gateway.posts')) {
      const post = this.posts.get(`${String(params[0])}/${String(params[1])}`);
      return rows(post ? [{ ...post }] : []);
    }
    if (text.includes('UPDATE lite_gateway.gateways AS g')) return rows([{ previous: null }]);
    if (text.includes('UPDATE lite_gateway.gateways SET')) {
      this.released = true;
      return [];
    }
    const post = this.posts.get(`${String(params[0])}/${String(params[1])}`);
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
};

/** A broadcaster that records what it was asked to broadcast; deleteComment fails with `deleteError` if set. */
function recordingBroadcaster(deleteError?: Error): { broadcaster: Broadcaster; calls: Calls } {
  const calls: Calls = { comments: [], tombstones: [], deletes: [] };
  const broadcaster: Broadcaster = {
    bridgedComment: async (_gate, c) => {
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
    }
  };
  return { broadcaster, calls };
}

async function relayApp(post: PostRow | undefined, deleteError?: Error) {
  const db = new FakeGatewayDb();
  if (post) db.posts.set(`${post.l1_author}/${post.permlink}`, post);
  const { broadcaster, calls } = recordingBroadcaster(deleteError);
  const app = await buildApp(deps({ db, broadcaster }));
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
  it('refuses an edit signed by another key than the one that attested the post', async () => {
    const { app, calls } = await relayApp(livePost());
    const otherDevice = { ...createLiteIdentity('brave-otter'), registered: true };
    const res = await app.inject({ method: 'POST', url: '/edit', payload: edit(otherDevice) });
    expect(res.statusCode).to.equal(400);
    expect(res.json()).to.include({ code: 'bad_signature' });
    expect(calls.comments).to.have.length(0);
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
