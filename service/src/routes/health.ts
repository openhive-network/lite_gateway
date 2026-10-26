import type { FastifyInstance } from 'fastify';
import type { HivedProbe } from '../chain/hived-probe';
import { listGateways } from '../db/gateways';
import { contextHead, LITE_POSTS_CONTEXT, relationReadable } from '../db/haf';
import { readiness, type PoolReadiness } from '../relay/readiness';
import { graduationAvailable } from '../config';
import type { GraduationDeps } from '../graduation/create';
import type { TreasuryMonitor } from '../treasury/pass';

export function registerHealthRoutes(
  app: FastifyInstance,
  deps: GraduationDeps,
  hivedProbe: HivedProbe,
  treasury: TreasuryMonitor
): void {
  const { db } = deps;

  /**
   * `database`, `apps` and `gateways` are what haf_api_node's healthchecks read; `hived` and
   * `pools` are the posting preflight, `graduation` and `treasury` the account creation and the
   * creator's funding (docs/api.md, "Health"). A treasury alert is reported; it does not
   * degrade `status`.
   */
  app.get('/health', async (_request, reply) => {
    const hived = hivedProbe.status();
    let database = false;
    let gateways = 0;
    let pools: Record<string, PoolReadiness> = {};
    try {
      gateways = (await listGateways(db)).filter((g) => g.enabled).length;
      database = true;
    } catch (error) {
      deps.log.warn({ err: error }, 'health: database check failed');
    }
    if (database) {
      try {
        pools = await readiness(db, deps.cfg);
      } catch (error) {
        // Reported as no pool ready (degraded): the database answered, so this is not `down`.
        deps.log.warn({ err: error }, 'health: pool readiness failed');
      }
    }
    const apps = database
      ? {
          lite_account: await relationReadable(db, 'lite_account.lite_accounts'),
          lite_posts: await relationReadable(db, 'lite_posts.bridge_gates')
        }
      : { lite_account: false, lite_posts: false };
    const canPost = Object.values(pools).some((p) => p.reply.ready || p.root.can_queue);
    const graduation = { enabled: graduationAvailable(deps.cfg), created: deps.metrics.snapshot() };
    const status = !database ? 'down' : apps.lite_account && apps.lite_posts && hived.ok && canPost ? 'ok' : 'degraded';
    return reply
      .code(database ? 200 : 503)
      .send({ status, database, apps, gateways, hived, pools, graduation, treasury: treasury.health() });
  });

  /** The uniform HAF-app shape haf_api_node's healthchecks probe; this service follows lite_posts. */
  app.get('/sync-status', async (_request, reply) => {
    try {
      const head = await contextHead(db, LITE_POSTS_CONTEXT);
      if (!head)
        return reply
          .code(503)
          .send({ ok: false, code: 'relay_unavailable', message: 'lite_posts context is not installed' });
      return { last_block_num: head.blockNum, last_block_time: head.blockTime };
    } catch (error) {
      deps.log.warn({ err: error }, 'sync-status failed');
      return reply.code(503).send({ ok: false, code: 'relay_unavailable', message: 'sync status unavailable' });
    }
  });
}
