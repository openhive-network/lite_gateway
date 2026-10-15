import type { FastifyInstance } from 'fastify';
import { listGateways } from '../db/gateways';
import { contextHead, LITE_POSTS_CONTEXT, relationReadable } from '../db/haf';
import type { RelayDeps } from '../relay/service';

export function registerHealthRoutes(app: FastifyInstance, deps: RelayDeps): void {
  const { db } = deps;

  app.get('/health', async (_request, reply) => {
    let database = false;
    let gateways = 0;
    try {
      gateways = (await listGateways(db)).filter((g) => g.enabled).length;
      database = true;
    } catch (error) {
      deps.log.warn({ err: error }, 'health: database check failed');
    }
    const apps = database
      ? {
          lite_account: await relationReadable(db, 'lite_account.lite_accounts'),
          lite_posts: await relationReadable(db, 'lite_posts.bridge_gates')
        }
      : { lite_account: false, lite_posts: false };
    const status = !database ? 'down' : apps.lite_account && apps.lite_posts && gateways > 0 ? 'ok' : 'degraded';
    return reply.code(database ? 200 : 503).send({ status, database, apps, gateways });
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
