import type { GatewayConfig } from '../config';
import type { Queryable } from '../db/client';
import { nextGateway } from '../db/gateways';
import { countEntries } from '../db/root-queue';
import { admissibleDueAt } from './queue';

/** Whether a gate of the pool takes a post of one kind now; `available_in_s` is null when the pool has no usable gate. */
export type KindReadiness = { ready: boolean; available_in_s: number | null };

export type RootReadiness = KindReadiness & {
  /** Entries waiting in the pool's root queue (queued + ready). */
  queue_len: number;
  queue_depth: number;
  /** The queue would take a new root post now; `queue_wait_s` is its estimated wait (null when it would not). */
  can_queue: boolean;
  queue_wait_s: number | null;
};

export type PoolReadiness = { reply: KindReadiness; root: RootReadiness };

/**
 * A pool's posting readiness, from the same selection the relay makes: the gate /gates/next
 * would offer for each kind, and the root queue's admission check. A root post is ready only
 * while nothing waits in the queue, since a free gate goes to the oldest entry first.
 */
async function poolReadiness(db: Queryable, cfg: GatewayConfig, pool: string): Promise<PoolReadiness> {
  const reply = await nextGateway(db, pool, 'reply', cfg.replyIntervalS);
  const root = await nextGateway(db, pool, 'root', cfg.rootIntervalS);
  const counts = await countEntries(db, pool);
  const dueAt = await admissibleDueAt(db, cfg, pool, counts);
  return {
    reply: { ready: reply?.availableInS === 0, available_in_s: reply?.availableInS ?? null },
    root: {
      ready: root?.availableInS === 0 && counts.queued === 0,
      available_in_s: root?.availableInS ?? null,
      queue_len: counts.active,
      queue_depth: cfg.rootQueue.depth,
      can_queue: dueAt !== undefined,
      queue_wait_s: dueAt ? Math.max(0, Math.ceil((dueAt.getTime() - Date.now()) / 1000)) : null
    }
  };
}

/** Readiness of every pool the configuration names. */
export async function readiness(db: Queryable, cfg: GatewayConfig): Promise<Record<string, PoolReadiness>> {
  const pools: Record<string, PoolReadiness> = {};
  for (const pool of new Set(cfg.gates.map((g) => g.pool))) pools[pool] = await poolReadiness(db, cfg, pool);
  return pools;
}
