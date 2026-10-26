import type { FastifyInstance } from 'fastify';
import { graduate, type GraduationDeps } from '../graduation/create';
import { graduationStatus } from '../graduation/status';
import type { RateLimiter } from '../rate-limit';
import { graduateRequestSchema } from '../schema';
import { admit, answer } from './relay';

export function registerGraduationRoutes(app: FastifyInstance, deps: GraduationDeps, limiter: RateLimiter): void {
  app.get<{ Params: { name: string } }>('/names/:name/graduation', (request, reply) =>
    answer(deps, request, reply, () => graduationStatus(deps, request.params.name))
  );

  // As /l2: the schema-checked body is used for the checks, the body's own `tx` is what is relayed.
  app.post<{ Body: { tx: Record<string, unknown> } }>('/graduate', async (request, reply) => {
    const req = admit(deps, limiter, graduateRequestSchema, request, reply);
    if (!req) return reply;
    return answer(deps, request, reply, async () => reply.code(202).send(await graduate(deps, req, request.body.tx)));
  });
}
