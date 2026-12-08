import type { Db, Queryable } from './client';

export type GraduationPath = 'claimed' | 'paid';

/** Why an attempt was not admitted: the DID's hourly attempt, or the deployment's daily cap. */
export type GraduationSlot =
  { taken: true; id: string } | { taken: false; refusal: 'rate_limited' | 'daily_cap'; retryAfterS: number };

const HOUR_S = 3600;
const DAY_S = 24 * HOUR_S;

/**
 * Record one graduation attempt of `did` for `account`, atomically: only while the DID made no
 * attempt within the last hour and fewer than `dailyCap` creations (rows not failed) fall in
 * the last 24 h. Concurrent attempts serialize on one transaction-scoped advisory lock. Complete
 * the row with markCreated / markLinked, mark it failed with markFailed, or drop it with
 * dropGraduation when nothing was broadcast.
 */
export async function takeGraduationSlot(
  db: Db,
  did: string,
  account: string,
  dailyCap: number
): Promise<GraduationSlot> {
  return db.withTransaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('lite_gateway.graduations'))`);
    // clock_timestamp(): now() is frozen at transaction start, before the lock was granted
    const rows = await tx.query<{ did_retry_s: number | null; created: number; day_retry_s: number | null }>(
      `WITH clock AS (SELECT clock_timestamp() AS at),
            mine AS (SELECT attempted_at FROM lite_gateway.graduations
                      WHERE did = $1 AND attempted_at > (SELECT at FROM clock) - make_interval(secs => $2)),
            day AS (SELECT attempted_at FROM lite_gateway.graduations
                     WHERE NOT failed AND attempted_at > (SELECT at FROM clock) - make_interval(secs => $3))
       SELECT EXTRACT(EPOCH FROM ((SELECT max(attempted_at) FROM mine) + make_interval(secs => $2)
                                  - (SELECT at FROM clock)))::float8 AS did_retry_s,
              (SELECT count(*) FROM day)::int AS created,
              EXTRACT(EPOCH FROM ((SELECT min(attempted_at) FROM day) + make_interval(secs => $3)
                                  - (SELECT at FROM clock)))::float8 AS day_retry_s`,
      [did, HOUR_S, DAY_S]
    );
    const row = rows[0];
    if (row?.did_retry_s !== null && row?.did_retry_s !== undefined)
      return { taken: false, refusal: 'rate_limited', retryAfterS: Math.max(1, Math.ceil(row.did_retry_s)) };
    if (dailyCap <= 0 || (row && row.created >= dailyCap))
      return { taken: false, refusal: 'daily_cap', retryAfterS: Math.max(1, Math.ceil(row?.day_retry_s ?? DAY_S)) };
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO lite_gateway.graduations (did, account, attempted_at)
       VALUES ($1, $2, clock_timestamp()) RETURNING id::text AS id`,
      [did, account]
    );
    const id = inserted[0]?.id;
    if (id === undefined) throw new Error('takeGraduationSlot: insert returned no row');
    return { taken: true, id };
  });
}

/** The account the gateway created for `did` (its latest creation that went out), or undefined. */
export async function createdAccount(db: Queryable, did: string): Promise<string | undefined> {
  const rows = await db.query<{ account: string }>(
    `SELECT account FROM lite_gateway.graduations
      WHERE did = $1 AND create_trx_id IS NOT NULL AND NOT failed
      ORDER BY attempted_at DESC LIMIT 1`,
    [did]
  );
  return rows[0]?.account;
}

export async function markCreated(
  db: Queryable,
  id: string,
  path: GraduationPath,
  fee: string,
  trxId: string
): Promise<void> {
  await db.query(`UPDATE lite_gateway.graduations SET path = $2, fee = $3, create_trx_id = $4 WHERE id = $1::bigint`, [
    id,
    path,
    fee,
    trxId
  ]);
}

export async function markLinked(db: Queryable, id: string, trxId: string): Promise<void> {
  await db.query(`UPDATE lite_gateway.graduations SET link_trx_id = $2 WHERE id = $1::bigint`, [id, trxId]);
}

/** The creation was refused: the row keeps counting against the DID's hour, not the daily cap. */
export async function markFailed(db: Queryable, id: string): Promise<void> {
  await db.query(`UPDATE lite_gateway.graduations SET failed = TRUE WHERE id = $1::bigint`, [id]);
}

/** Nothing was broadcast: the attempt does not count at all. */
export async function dropGraduation(db: Queryable, id: string): Promise<void> {
  await db.query(`DELETE FROM lite_gateway.graduations WHERE id = $1::bigint`, [id]);
}
