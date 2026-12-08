import type { RateLimit } from '../rate-limit';
import type { Db, Queryable } from './client';
import { insertRelayed, type RelayedDigest } from './relayed-digests';

/** Why a relay was not counted: the DID's window is full, or the transaction was relayed before. */
export type L2RelaySlot =
  | { taken: true; id: string }
  | { taken: false; refusal: 'rate_limited'; retryAfterS: number }
  | { taken: false; refusal: 'replayed' };

/** The per-DID window a relay counts against: social ops, or lite_account authority edits. */
export type L2RelayBudget = 'l2' | 'authority';

/**
 * Count one relay of the transaction `digest` against `did`'s `budget` window, atomically: a
 * row is inserted (gate and trx_id NULL) and the digest recorded in the replay store only
 * while fewer than `limit.max` relays of the DID in that budget fall inside the window and the
 * digest is not recorded yet. Concurrent calls for one DID serialize on a transaction-scoped
 * advisory lock. Complete the row with completeL2Relay after the broadcast, or drop it with
 * dropL2Relay (and release the digest) when the relay fails.
 */
export async function takeL2RelaySlot(
  db: Db,
  did: string,
  budget: L2RelayBudget,
  app: string,
  methods: string[],
  limit: RateLimit,
  digest: RelayedDigest
): Promise<L2RelaySlot> {
  if (limit.max <= 0) return { taken: false, refusal: 'rate_limited', retryAfterS: Math.ceil(limit.windowMs / 1000) };
  return db.withTransaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('lite_gateway.l2_relays:' || $1))`, [did]);
    // clock_timestamp(), not now(): now() is frozen at transaction start, which predates rows
    // committed by the transactions this one waited on for the lock.
    const window = await tx.query<{ hits: number; retry_after_s: number | null }>(
      `WITH clock AS (SELECT clock_timestamp() AS at)
       SELECT count(*)::int AS hits,
              EXTRACT(EPOCH FROM (min(relayed_at) + make_interval(secs => $2) - (SELECT at FROM clock)))::float8
                AS retry_after_s
         FROM (SELECT relayed_at FROM lite_gateway.l2_relays
                WHERE did = $1 AND budget = $4
                  AND relayed_at > (SELECT at FROM clock) - make_interval(secs => $2)
                ORDER BY relayed_at DESC LIMIT $3) AS recent`,
      [did, limit.windowMs / 1000, limit.max, budget]
    );
    const row = window[0];
    if (row && row.hits >= limit.max)
      return { taken: false, refusal: 'rate_limited', retryAfterS: Math.max(1, Math.ceil(row.retry_after_s ?? 1)) };
    if ((await insertRelayed(tx, [digest])).length > 0) return { taken: false, refusal: 'replayed' };
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO lite_gateway.l2_relays (did, app, methods, budget, relayed_at)
       VALUES ($1, $2, $3::text[], $4, clock_timestamp()) RETURNING id::text AS id`,
      [did, app, methods, budget]
    );
    const id = inserted[0]?.id;
    if (id === undefined) throw new Error('takeL2RelaySlot: insert returned no row');
    return { taken: true, id };
  });
}

export async function completeL2Relay(db: Queryable, id: string, gate: string, trxId: string): Promise<void> {
  await db.query(`UPDATE lite_gateway.l2_relays SET gate = $2, trx_id = $3 WHERE id = $1::bigint`, [id, gate, trxId]);
}

export async function dropL2Relay(db: Queryable, id: string): Promise<void> {
  await db.query(`DELETE FROM lite_gateway.l2_relays WHERE id = $1::bigint`, [id]);
}
