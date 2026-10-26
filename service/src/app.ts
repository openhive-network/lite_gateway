import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type { HivedProbe } from './chain/hived-probe';
import type { GraduationDeps } from './graduation/create';
import { buildOpenApi } from './openapi';
import { RateLimiter } from './rate-limit';
import { registerGraduationRoutes } from './routes/graduation';
import { registerHealthRoutes } from './routes/health';
import { registerInfoRoutes } from './routes/info';
import { registerQueueRoutes } from './routes/queue';
import { registerRelayRoutes } from './routes/relay';
import type { TreasuryMonitor } from './treasury/pass';

/**
 * The HTTP surface. Public and origin-agnostic: any frontend may use a gateway, and a
 * deployment that wants a private one simply does not expose it. trustProxy because the
 * service always sits behind haf_api_node's caddy/varnish/haproxy chain.
 */
export async function buildApp(
  deps: GraduationDeps,
  hived: HivedProbe,
  treasury: TreasuryMonitor,
  limiter = new RateLimiter()
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 1024 * 1024 });
  await app.register(cors, { origin: true, methods: ['GET', 'POST', 'DELETE', 'OPTIONS'] });
  const spec = buildOpenApi(deps.cfg.publicUrl);
  registerInfoRoutes(app, deps, spec);
  registerRelayRoutes(app, deps, limiter);
  registerQueueRoutes(app, deps);
  registerGraduationRoutes(app, deps, limiter);
  registerHealthRoutes(app, deps, hived, treasury);
  return app;
}
