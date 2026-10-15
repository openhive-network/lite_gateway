import { generateKeyPair, MAINNET_CHAIN_ID } from '@hiveio/lite-account';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { noneCaptcha } from '../src/captcha';
import type { GatewayConfig } from '../src/config';
import type { Db } from '../src/db/client';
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
  enableEdits: false,
  logLevel: 'silent'
};

function deps(): RelayDeps {
  return {
    cfg,
    db: emptyDb,
    captcha: noneCaptcha(),
    log: pino({ level: 'silent' }),
    broadcaster: { bridgedComment: async () => 'trx', deleteComment: async () => 'trx' },
    gates: new Map(cfg.gates.map((g) => [g.account, g]))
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
  it('rejects malformed relay bodies and edits while they are disabled', async () => {
    const app = await buildApp(deps());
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
