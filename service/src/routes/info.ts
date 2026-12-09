import {
  isValidHiveAccountName,
  isValidLiteName,
  type AuthorityMemberView,
  type AuthorityRoleView,
  type LiteAuthorityView
} from '@hiveio/lite-account';
import type { FastifyInstance } from 'fastify';
import { listGateways, nextGateway, type PostKind } from '../db/gateways';
import {
  contextHead,
  l1AccountExists,
  LITE_ACCOUNT_CONTEXT,
  liteAuthorityMembers,
  liteNameExists,
  type LiteAuthorityMemberRow
} from '../db/haf';
import { fail } from '../errors';
import type { RelayDeps } from '../relay/service';
import { answer } from './relay';
import { L2_MAX_OPERATIONS, L2_MAX_TX_BYTES } from '../relay/validate';

function kindOf(value: unknown): PostKind {
  return value === 'root' ? 'root' : 'reply';
}

function poolOf(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value : 'default';
}

/** How long a client or cache may reuse a GET /names/{name}/authority answer (about a block). */
const AUTHORITY_MAX_AGE_S = 3;

function memberView(row: LiteAuthorityMemberRow): AuthorityMemberView {
  const common = { weight: row.weight, effective_until: row.effective_until, active: row.active };
  if (row.member_type === 'account') return { account: row.ref_did ?? '', ...common };
  return {
    type: row.member_type,
    value: row.public_key ?? '',
    expires: row.expires,
    meta: row.meta,
    ...common
  };
}

function rolesView(rows: LiteAuthorityMemberRow[]): Record<string, AuthorityRoleView> {
  const roles: Record<string, AuthorityRoleView> = {};
  for (const row of rows) {
    const role = (roles[row.role] ??= { weight_threshold: row.weight_threshold, members: [] });
    role.members.push(memberView(row));
  }
  return roles;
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
      gate_accounts: cfg.gates.map((g) => g.account),
      public_url: cfg.publicUrl,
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
          authority_rate: { max: cfg.l2.authorityRate.max, window_s: cfg.l2.authorityRate.windowMs / 1000 },
          max_tx_bytes: L2_MAX_TX_BYTES,
          max_operations: L2_MAX_OPERATIONS
        }
      },
      features: {
        edits: cfg.enableEdits,
        deletes: cfg.enableEdits,
        tombstone_deletes: cfg.enableEdits,
        graduate_v2: true
      }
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

  app.get<{ Params: { name: string } }>('/names/:name/authority', (request, reply) =>
    answer(deps, request, reply, async (): Promise<LiteAuthorityView> => {
      const name = request.params.name;
      if (!isValidLiteName(name)) fail('not_found', `no lite account ${name}`);
      const rows = await liteAuthorityMembers(db, name);
      if (rows.length === 0 && !(await liteNameExists(db, name))) fail('not_found', `no lite account ${name}`);
      const head = await contextHead(db, LITE_ACCOUNT_CONTEXT);
      reply.header('cache-control', `public, max-age=${AUTHORITY_MAX_AGE_S}`);
      return { ok: true, name, roles: rolesView(rows), head_block_time: head?.blockTime ?? null };
    })
  );
}
