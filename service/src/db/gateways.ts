import type { GateKey } from '../config';
import type { Db, Queryable } from './client';

export type PostKind = 'root' | 'reply';

export type GatewayRow = {
  account: string;
  pool: string;
  enabled: boolean;
  accepts_new: boolean;
  last_root_post_at: Date | null;
  last_reply_at: Date | null;
  /** End of the root-post queue's active reservation of this gate, if any. */
  reserved_until: Date | null;
};

/** The interval column a post kind is throttled on (hived's per-author root / reply intervals). */
const COLUMN: Record<PostKind, 'last_root_post_at' | 'last_reply_at'> = {
  root: 'last_root_post_at',
  reply: 'last_reply_at'
};

/** Make the database reflect the configured keys: upsert each, disable rows whose key is gone. */
export async function syncGateways(db: Queryable, gates: GateKey[]): Promise<void> {
  const accounts = gates.map((g) => g.account);
  const pools = gates.map((g) => g.pool);
  await db.query(
    `INSERT INTO lite_gateway.pools (name)
       SELECT DISTINCT p FROM unnest($1::text[]) AS p
     ON CONFLICT (name) DO NOTHING`,
    [pools]
  );
  await db.query(
    `INSERT INTO lite_gateway.gateways (account, pool, enabled)
       SELECT a, p, TRUE FROM unnest($1::text[], $2::text[]) AS t(a, p)
     ON CONFLICT (account) DO UPDATE SET pool = EXCLUDED.pool, enabled = TRUE, updated_at = now()`,
    [accounts, pools]
  );
  await db.query(
    `UPDATE lite_gateway.gateways SET enabled = FALSE, updated_at = now()
      WHERE enabled AND NOT (account = ANY($1::text[]))`,
    [accounts]
  );
}

/** The end of `g`'s active root-queue reservation (NULL if none); `g` is a gateways row. */
const RESERVED_UNTIL = `(SELECT q.ready_until FROM lite_gateway.root_queue q
                          WHERE q.gate_account = g.account AND q.state = 'ready' AND q.ready_until > now())`;

const GATEWAY_COLUMNS = `g.account, g.pool, g.enabled, g.accepts_new, g.last_root_post_at, g.last_reply_at,
            ${RESERVED_UNTIL} AS reserved_until`;

export async function listGateways(db: Queryable): Promise<GatewayRow[]> {
  return db.query<GatewayRow>(`SELECT ${GATEWAY_COLUMNS} FROM lite_gateway.gateways g ORDER BY g.account`);
}

export async function findGateway(db: Queryable, account: string): Promise<GatewayRow | undefined> {
  const rows = await db.query<GatewayRow>(
    `SELECT ${GATEWAY_COLUMNS} FROM lite_gateway.gateways g WHERE g.account = $1`,
    [account]
  );
  return rows[0];
}

export type Claim = { claimed: true; previous: Date | null } | { claimed: false; availableInS: number };

/**
 * Atomically take `account`'s slot for one post of `kind`: succeeds only if its interval has
 * elapsed, and bumps the timestamp so a concurrent request cannot take the same slot. On a
 * failed broadcast the caller gives the slot back with releaseGateway(previous).
 *
 * A root slot is also refused while the root-post queue holds an active reservation of the
 * account for another entry than `reservedFor` (the queue_id posting through it). The account
 * row is locked first, so a scheduler pass reserving it concurrently is seen, not raced.
 */
export async function claimGateway(
  db: Db,
  account: string,
  kind: PostKind,
  intervalS: number,
  reservedFor?: string
): Promise<Claim> {
  if (kind === 'reply') return claimSlot(db, account, kind, intervalS);
  return db.withTransaction(async (tx) => {
    await tx.query(`SELECT 1 FROM lite_gateway.gateways WHERE account = $1 FOR UPDATE`, [account]);
    const reserved = await tx.query<{ available_in_s: number }>(
      `SELECT EXTRACT(EPOCH FROM (ready_until - now()))::float8 AS available_in_s
         FROM lite_gateway.root_queue
        WHERE gate_account = $1 AND state = 'ready' AND ready_until > now() AND queue_id IS DISTINCT FROM $2::uuid`,
      [account, reservedFor ?? null]
    );
    const reservation = reserved[0];
    if (reservation) return { claimed: false, availableInS: Math.ceil(reservation.available_in_s) };
    return claimSlot(tx, account, kind, intervalS);
  });
}

async function claimSlot(db: Queryable, account: string, kind: PostKind, intervalS: number): Promise<Claim> {
  const col = COLUMN[kind];
  const claimed = await db.query<{ previous: Date | null }>(
    `UPDATE lite_gateway.gateways AS g SET ${col} = now(), updated_at = now()
       FROM (SELECT account, ${col} AS previous FROM lite_gateway.gateways WHERE account = $1 FOR UPDATE) AS prev
      WHERE g.account = prev.account AND g.enabled
        AND (prev.previous IS NULL OR prev.previous <= now() - make_interval(secs => $2))
      RETURNING prev.previous`,
    [account, intervalS]
  );
  const row = claimed[0];
  if (row) return { claimed: true, previous: row.previous };
  const wait = await db.query<{ available_in_s: number | null }>(
    `SELECT CASE WHEN enabled THEN GREATEST(0, EXTRACT(EPOCH FROM (${col} + make_interval(secs => $2) - now())))::float8 END AS available_in_s
       FROM lite_gateway.gateways WHERE account = $1`,
    [account, intervalS]
  );
  return { claimed: false, availableInS: Math.ceil(wait[0]?.available_in_s ?? intervalS) };
}

export async function releaseGateway(
  db: Queryable,
  account: string,
  kind: PostKind,
  previous: Date | null
): Promise<void> {
  await db.query(`UPDATE lite_gateway.gateways SET ${COLUMN[kind]} = $2, updated_at = now() WHERE account = $1`, [
    account,
    previous
  ]);
}

export type NextGateway = { account: string; availableInS: number };

/**
 * The account a client should sign for next: the one in `pool` whose `kind` slot frees
 * soonest. For a root post, a gate the root-post queue has reserved is offered only when every
 * gate of the pool is reserved (its wait counts to the reservation's end): signing for it then
 * queues the post, which is still better than no answer.
 */
export async function nextGateway(
  db: Queryable,
  pool: string,
  kind: PostKind,
  intervalS: number
): Promise<NextGateway | undefined> {
  const col = COLUMN[kind];
  const rows = await db.query<{ account: string; available_in_s: number }>(
    `SELECT account,
            GREATEST(COALESCE(EXTRACT(EPOCH FROM (${col} + make_interval(secs => $2) - now())), 0),
                     COALESCE(EXTRACT(EPOCH FROM (reserved_until - now())), 0), 0)::float8 AS available_in_s
       FROM (SELECT g.account, g.${col}, CASE WHEN $3 THEN ${RESERVED_UNTIL} END AS reserved_until
               FROM lite_gateway.gateways g
              WHERE g.pool = $1 AND g.enabled AND g.accepts_new) AS candidates
      ORDER BY reserved_until IS NOT NULL, ${col} ASC NULLS FIRST, account
      LIMIT 1`,
    [pool, intervalS, kind === 'root']
  );
  const row = rows[0];
  return row ? { account: row.account, availableInS: Math.ceil(row.available_in_s) } : undefined;
}
