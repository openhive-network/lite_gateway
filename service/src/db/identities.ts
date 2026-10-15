import type { Queryable } from './client';
import type { PostKind } from './gateways';

export type IdentityState = { tier: string; registered: boolean; banned: boolean; bannedReason: string | null };

/** Upsert the identity's last-seen time and return its gateway-local state. */
export async function touchIdentity(db: Queryable, did: string): Promise<IdentityState> {
  const rows = await db.query<{
    tier: string;
    registered_at: Date | null;
    banned_at: Date | null;
    banned_reason: string | null;
  }>(
    `INSERT INTO lite_gateway.identities (did) VALUES ($1)
     ON CONFLICT (did) DO UPDATE SET last_seen_at = now()
     RETURNING tier, registered_at, banned_at, banned_reason`,
    [did]
  );
  const row = rows[0];
  if (!row) throw new Error('touchIdentity: upsert returned no row');
  return {
    tier: row.tier,
    registered: row.registered_at !== null,
    banned: row.banned_at !== null,
    bannedReason: row.banned_reason
  };
}

export async function markRegistered(db: Queryable, did: string, trxId: string): Promise<void> {
  await db.query(
    `UPDATE lite_gateway.identities SET registered_at = COALESCE(registered_at, now()), registered_trx = COALESCE(registered_trx, $2)
      WHERE did = $1`,
    [did, trxId]
  );
}

const QUOTA_COLUMN: Record<PostKind, 'root_posts' | 'replies'> = { root: 'root_posts', reply: 'replies' };

/**
 * Count one post of `kind` against today's (UTC) quota, atomically: true if it fit, false if
 * the identity is at its limit. Refund with refundQuota() when the broadcast fails.
 */
export async function consumeQuota(db: Queryable, did: string, kind: PostKind, limit: number): Promise<boolean> {
  if (limit <= 0) return false;
  const col = QUOTA_COLUMN[kind];
  const rows = await db.query<{ ok: number }>(
    `INSERT INTO lite_gateway.quota_ledger (did, day, ${col}) VALUES ($1, (now() AT TIME ZONE 'utc')::date, 1)
     ON CONFLICT (did, day) DO UPDATE SET ${col} = lite_gateway.quota_ledger.${col} + 1
       WHERE lite_gateway.quota_ledger.${col} < $2
     RETURNING 1 AS ok`,
    [did, limit]
  );
  return rows.length === 1;
}

export async function refundQuota(db: Queryable, did: string, kind: PostKind): Promise<void> {
  const col = QUOTA_COLUMN[kind];
  await db.query(
    `UPDATE lite_gateway.quota_ledger SET ${col} = GREATEST(0, ${col} - 1)
      WHERE did = $1 AND day = (now() AT TIME ZONE 'utc')::date`,
    [did]
  );
}
