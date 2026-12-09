import type { Queryable } from './client';

export type QueueState = 'queued' | 'ready' | 'done' | 'expired' | 'cancelled';
export type QueueReason = 'sign_window_elapsed' | 'wait_exceeded' | 'cancelled';

export type QueueRow = {
  queue_id: string;
  did: string;
  pool: string;
  /** The validated relay request as it was queued (JSONB). */
  request: unknown;
  permlink: string;
  /** Hex content hash of the queued comment. */
  content_hash: string;
  state: QueueState;
  due_at: Date;
  gate_account: string | null;
  ready_at: Date | null;
  ready_until: Date | null;
  trx_id: string | null;
  reason: QueueReason | null;
  created_at: Date;
  /** 1-based place among the pool's `queued` entries (FIFO by created_at); NULL in any other state. */
  position: number | null;
};

const ROW_COLUMNS = `q.queue_id, q.did, q.pool, q.request, q.permlink, encode(q.content_hash, 'hex') AS content_hash,
       q.state, q.due_at, q.gate_account, q.ready_at, q.ready_until, q.trx_id, q.reason, q.created_at,
       CASE WHEN q.state = 'queued' THEN (
         SELECT count(*) + 1 FROM lite_gateway.root_queue o
          WHERE o.pool = q.pool AND o.state = 'queued' AND (o.created_at, o.id) < (q.created_at, q.id)
       )::int END AS position`;

export async function findEntry(db: Queryable, queueId: string): Promise<QueueRow | undefined> {
  const rows = await db.query<QueueRow>(`SELECT ${ROW_COLUMNS} FROM lite_gateway.root_queue q WHERE q.queue_id = $1`, [
    queueId
  ]);
  return rows[0];
}

/**
 * Serialize queue changes of one pool: enqueueing (its depth check) and scheduling passes
 * take the pool's row lock for the rest of the transaction.
 */
export async function lockPool(tx: Queryable, pool: string): Promise<void> {
  await tx.query(`SELECT 1 FROM lite_gateway.pools WHERE name = $1 FOR UPDATE`, [pool]);
}

/** Entries waiting in the pool: `active` = queued + ready (the depth), `queued` = ahead of a new entry. */
export async function countEntries(tx: Queryable, pool: string): Promise<{ active: number; queued: number }> {
  const rows = await tx.query<{ active: number; queued: number }>(
    `SELECT count(*) FILTER (WHERE state IN ('queued', 'ready'))::int AS active,
            count(*) FILTER (WHERE state = 'queued')::int AS queued
       FROM lite_gateway.root_queue WHERE pool = $1`,
    [pool]
  );
  return rows[0] ?? { active: 0, queued: 0 };
}

export type NewQueueEntry = {
  did: string;
  pool: string;
  request: unknown;
  permlink: string;
  contentHash: string;
  dueAt: Date;
};

export async function insertEntry(tx: Queryable, e: NewQueueEntry): Promise<string> {
  const rows = await tx.query<{ queue_id: string }>(
    `INSERT INTO lite_gateway.root_queue (did, pool, request, permlink, content_hash, due_at)
     VALUES ($1, $2, $3::jsonb, $4, decode($5, 'hex'), $6)
     RETURNING queue_id`,
    [e.did, e.pool, JSON.stringify(e.request), e.permlink, e.contentHash, e.dueAt]
  );
  const row = rows[0];
  if (!row) throw new Error('insertEntry: insert returned no row');
  return row.queue_id;
}

/** An entry that ended without a post: its identity and its request, whose charge the caller refunds. */
export type EndedEntry = { did: string; request: unknown };

/**
 * Expire the pool's entries whose reservation ran out unused (sign_window_elapsed) or that
 * waited longer than `maxWaitS` (wait_exceeded). Returns the expired entries.
 */
export async function expireEntries(tx: Queryable, pool: string, maxWaitS: number): Promise<EndedEntry[]> {
  return tx.query<EndedEntry>(
    `UPDATE lite_gateway.root_queue
        SET state = 'expired', updated_at = now(),
            reason = CASE WHEN state = 'ready' THEN 'sign_window_elapsed' ELSE 'wait_exceeded' END
      WHERE pool = $1
        AND ((state = 'ready' AND ready_until <= now())
          OR (state = 'queued' AND created_at <= now() - make_interval(secs => $2)))
      RETURNING did, request`,
    [pool, maxWaitS]
  );
}

/**
 * Reserve each gate of the pool whose root slot is free and that holds no reservation for
 * the oldest `queued` entries, one gate each, in one statement: the entries become `ready`
 * until now + `signWindowS`. Locks the pool's gate rows first, so a concurrent claim of a
 * gate either committed before (the slot is taken) or waits until the reservation is visible.
 */
export async function reserveFreeGates(
  tx: Queryable,
  pool: string,
  intervalS: number,
  signWindowS: number
): Promise<void> {
  await tx.query(`SELECT 1 FROM lite_gateway.gateways WHERE pool = $1 ORDER BY account FOR UPDATE`, [pool]);
  await tx.query(
    `WITH free AS (
       SELECT g.account, row_number() OVER (ORDER BY g.last_root_post_at ASC NULLS FIRST, g.account) AS n
         FROM lite_gateway.gateways g
        WHERE g.pool = $1 AND g.enabled AND g.accepts_new
          AND (g.last_root_post_at IS NULL OR g.last_root_post_at <= now() - make_interval(secs => $2))
          AND NOT EXISTS (SELECT 1 FROM lite_gateway.root_queue r WHERE r.gate_account = g.account AND r.state = 'ready')
     ), heads AS (
       SELECT q.id, row_number() OVER (ORDER BY q.created_at, q.id) AS n
         FROM lite_gateway.root_queue q
        WHERE q.pool = $1 AND q.state = 'queued'
        ORDER BY q.created_at, q.id
        LIMIT (SELECT count(*) FROM free)
     )
     UPDATE lite_gateway.root_queue q
        SET state = 'ready', gate_account = free.account, ready_at = now(),
            ready_until = now() + make_interval(secs => $3), updated_at = now()
       FROM heads JOIN free USING (n)
      WHERE q.id = heads.id AND q.state = 'queued'`,
    [pool, intervalS, signWindowS]
  );
}

export async function refreshDueAt(db: Queryable, queueId: string, dueAt: Date): Promise<void> {
  await db.query(
    `UPDATE lite_gateway.root_queue SET due_at = $2, updated_at = now() WHERE queue_id = $1 AND state = 'queued'`,
    [queueId, dueAt]
  );
}

/**
 * Record the broadcast of an entry. Returns the state it left: `ready` normally; `expired` or
 * `cancelled` when that happened while the broadcast was in flight (its quota was refunded).
 */
export async function markDone(
  db: Queryable,
  queueId: string,
  trxId: string,
  permlink: string
): Promise<QueueState | undefined> {
  const rows = await db.query<{ previous: QueueState }>(
    `UPDATE lite_gateway.root_queue AS q SET state = 'done', trx_id = $2, permlink = $3, reason = NULL, updated_at = now()
       FROM (SELECT id, state AS previous FROM lite_gateway.root_queue WHERE queue_id = $1 FOR UPDATE) AS prev
      WHERE q.id = prev.id AND q.state <> 'done'
      RETURNING prev.previous`,
    [queueId, trxId, permlink]
  );
  return rows[0]?.previous;
}

/** Cancel a `queued` or `ready` entry (releasing any reservation); returns it, or undefined if it was neither. */
export async function cancelEntry(db: Queryable, queueId: string): Promise<EndedEntry | undefined> {
  const rows = await db.query<EndedEntry>(
    `UPDATE lite_gateway.root_queue SET state = 'cancelled', reason = 'cancelled', updated_at = now()
      WHERE queue_id = $1 AND state IN ('queued', 'ready')
      RETURNING did, request`,
    [queueId]
  );
  return rows[0];
}

/** Delete finished entries (done / expired / cancelled) older than `retentionH` hours. */
export async function pruneEntries(db: Queryable, retentionH: number): Promise<number> {
  const rows = await db.query<{ queue_id: string }>(
    `DELETE FROM lite_gateway.root_queue
      WHERE state IN ('done', 'expired', 'cancelled') AND updated_at <= now() - make_interval(hours => $1)
      RETURNING queue_id`,
    [retentionH]
  );
  return rows.length;
}
