import type { FastifyInstance } from 'fastify';
import { cancelQueued, postQueued, queueStatus } from '../relay/queue';
import type { RelayDeps } from '../relay/service';
import { answer } from './relay';

type QueueRequest = { Params: { id: string } };

/** The root-post queue: a queued post's ticket (`queue_id`) is all these routes need. */
export function registerQueueRoutes(app: FastifyInstance, deps: RelayDeps): void {
  app.get<QueueRequest>('/queue/:id', (request, reply) =>
    answer(deps, request, reply, () => queueStatus(deps, request.params.id))
  );
  app.post<QueueRequest>('/queue/:id/post', (request, reply) =>
    answer(deps, request, reply, () => postQueued(deps, request.params.id, request.body))
  );
  app.delete<QueueRequest>('/queue/:id', (request, reply) =>
    answer(deps, request, reply, () => cancelQueued(deps, request.params.id))
  );
}
