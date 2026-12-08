import type { Queryable } from './client';

/** A relayed L2 transaction as the replay store keys it: its L2 digest (hex), app and expiration (UTC, no zone). */
export type RelayedDigest = { digest: string; app: string; expiration: string };

/** The digests among `digests` that were relayed and have not expired. */
export async function findRelayed(db: Queryable, digests: string[]): Promise<string[]> {
  const rows = await db.query<{ digest: string }>(
    `SELECT digest FROM lite_gateway.relayed_digests WHERE digest = ANY($1::text[]) AND expiration > now()`,
    [digests]
  );
  return rows.map((r) => r.digest);
}

/**
 * Record `digests` as relayed (purging rows past their expiration first) and return those that
 * were already recorded, i.e. the replays; their rows are left as they were. Run it in the
 * transaction that charges the relay, so a refusal can roll the new rows back.
 */
export async function insertRelayed(db: Queryable, digests: RelayedDigest[]): Promise<string[]> {
  await db.query(`DELETE FROM lite_gateway.relayed_digests WHERE expiration <= now()`);
  const rows = await db.query<{ digest: string }>(
    `WITH ins AS (
       INSERT INTO lite_gateway.relayed_digests (digest, app, expiration)
       SELECT d, a, (e || 'Z')::timestamptz FROM unnest($1::text[], $2::text[], $3::text[]) AS t(d, a, e)
       ON CONFLICT (digest) DO NOTHING
       RETURNING digest
     )
     SELECT d AS digest FROM unnest($1::text[]) AS d WHERE d NOT IN (SELECT digest FROM ins)`,
    [digests.map((d) => d.digest), digests.map((d) => d.app), digests.map((d) => d.expiration)]
  );
  return rows.map((r) => r.digest);
}

/** Forget digests whose relay did not go out, so the client may send the same transaction again. */
export async function releaseRelayed(db: Queryable, digests: string[]): Promise<void> {
  await db.query(`DELETE FROM lite_gateway.relayed_digests WHERE digest = ANY($1::text[])`, [digests]);
}
