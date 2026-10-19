import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import { errorBody, GatewayError } from '../errors';
import type { RateLimiter } from '../rate-limit';
import { relayRootPost, type RelayQueued } from '../relay/queue';
import { relayDelete, relayEdit, relayNew, type RelayDeps, type RelayOk } from '../relay/service';
import { relayDeleteRequestSchema, relayEditRequestSchema, relayNewRequestSchema } from '../schema';

type Handler<T> = (req: T, ip: string) => Promise<RelayOk | RelayQueued>;

/**
 * Run a route body and answer what it returns, or the gateway error it throws; anything
 * else is logged and answered as a 500 relay_unavailable.
 */
export async function answer(
  deps: RelayDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  run: () => Promise<unknown>
): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GatewayError) {
      if (error.retryAfterS !== undefined) reply.header('retry-after', String(error.retryAfterS));
      return reply.code(error.status).send(errorBody(error));
    }
    deps.log.error({ err: error, url: request.url }, 'unhandled relay error');
    return reply.code(500).send({ ok: false, code: 'relay_unavailable', message: 'internal error' });
  }
}

function relayRoute<T extends { client_id?: string }>(
  deps: RelayDeps,
  limiter: RateLimiter,
  schema: ZodType<T>,
  handler: Handler<T>
): (request: FastifyRequest, reply: FastifyReply) => Promise<unknown> {
  return async (request, reply) => {
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'invalid request';
      return reply.code(400).send({ ok: false, code: 'invalid_request', message });
    }
    const req = parsed.data;
    const ip = request.ip;
    const limits = deps.cfg.rateLimit;
    if (
      !limiter.allow(`ip:${ip}`, limits.ip) ||
      (req.client_id && !limiter.allow(`client:${req.client_id}`, limits.client))
    ) {
      return reply.code(429).send({ ok: false, code: 'rate_limited', message: 'too many requests, try again later' });
    }
    return answer(deps, request, reply, async () => {
      const result = await handler(req, ip);
      // queued is not an error: the post was accepted for later (202 + retry_after_s).
      if (!result.ok) return reply.code(202).header('retry-after', String(result.retry_after_s)).send(result);
      return result;
    });
  };
}

export function registerRelayRoutes(app: FastifyInstance, deps: RelayDeps, limiter: RateLimiter): void {
  const reply = relayRoute(deps, limiter, relayNewRequestSchema, (req, ip) => relayNew(deps, req, 'reply', ip));
  app.post('/reply', reply);
  app.post('/api/lite-reply', reply);
  app.post(
    '/post',
    relayRoute(deps, limiter, relayNewRequestSchema, (req, ip) => relayRootPost(deps, req, ip))
  );
  app.post(
    '/edit',
    relayRoute(deps, limiter, relayEditRequestSchema, (req, ip) => relayEdit(deps, req, ip))
  );
  app.post(
    '/delete',
    relayRoute(deps, limiter, relayDeleteRequestSchema, (req, ip) => relayDelete(deps, req, ip))
  );
}
