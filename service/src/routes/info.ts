import { isValidHiveAccountName, isValidLiteName } from '@hiveio/lite-account';
import type { FastifyInstance } from 'fastify';
import { listGateways, nextGateway, type PostKind } from '../db/gateways';
import { l1AccountExists, liteNameExists } from '../db/haf';
import type { RelayDeps } from '../relay/service';
import { L2_MAX_OPERATIONS, L2_MAX_TX_BYTES } from '../relay/validate';

function kindOf(value: unknown): PostKind {
  return value === 'root' ? 'root' : 'reply';
}

function poolOf(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value : 'default';
}

export function registerInfoRoutes(app: FastifyInstance, deps: RelayDeps, spec: Record<string, unknown>): void {
  const { cfg, db } = deps;

  app.get('/', async () => spec);
  app.get('/openapi.json', async () => spec);

  const info = async () => {
    const next = await nextGateway(db, 'default', 'reply', cfg.replyIntervalS);
    return {
      enabled: true,
      gate_account: next?.account ?? cfg.gates[0]?.account ?? '',
      chain_id: cfg.chainId,
      apps: cfg.apps,
      pools: [...new Set(cfg.gates.map((g) => g.pool))],
      captcha: { provider: deps.captcha.provider, required: deps.captcha.required },
      limits: {
        root_posts_per_day: cfg.quota.rootPerDay,
        replies_per_day: cfg.quota.repliesPerDay,
        max_body_bytes: cfg.maxBodyBytes,
        max_expiration_minutes: cfg.maxExpirationMinutes,
        root_queue: {
          depth: cfg.rootQueue.depth,
          max_wait_s: cfg.rootQueue.maxWaitS,
          sign_window_s: cfg.rootQueue.signWindowS
        },
        l2: {
          apps: cfg.l2.apps,
          rate: { max: cfg.l2.rate.max, window_s: cfg.l2.rate.windowMs / 1000 },
          max_tx_bytes: L2_MAX_TX_BYTES,
          max_operations: L2_MAX_OPERATIONS
        }
      },
      features: { edits: cfg.enableEdits, deletes: cfg.enableEdits, tombstone_deletes: cfg.enableEdits }
    };
  };
  app.get('/info', info);
  app.get('/api/lite-reply', info);

  app.get('/gates', async () => ({ gates: await listGateways(db) }));

  app.get<{ Querystring: { kind?: string; pool?: string } }>('/gates/next', async (request, reply) => {
    const kind = kindOf(request.query.kind);
    const interval = kind === 'root' ? cfg.rootIntervalS : cfg.replyIntervalS;
    const next = await nextGateway(db, poolOf(request.query.pool), kind, interval);
    if (!next)
      return reply.code(404).send({ ok: false, code: 'not_found', message: 'no enabled gateway account in that pool' });
    return { account: next.account, available_in_s: next.availableInS };
  });

  app.get<{ Params: { name: string } }>('/names/:name/availability', async (request) => {
    const name = request.params.name;
    const liteGrammarOk = isValidLiteName(name);
    const l1GrammarOk = isValidHiveAccountName(name);
    const [liteTaken, l1Taken] = liteGrammarOk
      ? await Promise.all([liteNameExists(db, name), l1AccountExists(db, name)])
      : [false, false];
    return {
      name,
      available: liteGrammarOk && l1GrammarOk && !liteTaken && !l1Taken,
      lite_grammar_ok: liteGrammarOk,
      l1_grammar_ok: l1GrammarOk,
      lite_taken: liteTaken,
      l1_taken: l1Taken
    };
  });
}
