import type { MemberMeta } from '@hiveio/lite-account';
import type { Queryable } from './client';

/**
 * Reads against HAF and the lite apps. The app SCHEMAS are fixed (lite_account, lite_posts)
 * even when a deployment listens on test custom_json ids; only the ids are configurable.
 */
export const LITE_ACCOUNT_CONTEXT = 'lite_account';
export const LITE_POSTS_CONTEXT = 'lite_posts';

export async function liteNameExists(db: Queryable, name: string): Promise<boolean> {
  const rows = await db.query(`SELECT 1 FROM lite_account.lite_accounts WHERE name = $1`, [name]);
  return rows.length > 0;
}

/** A lite account's current authority of one role: its threshold and its direct key members. */
export type LiteAuthority = { threshold: number; keys: { publicKey: Uint8Array; weight: number }[] };

/**
 * The lite account's current (`valid_to IS NULL`) authority for `role` as the lite_account app
 * has indexed it, or undefined when the account or role is unknown. Key members whose
 * `expires` is at or before the time of lite_account's head block are left out (they no
 * longer count on chain). Account members (delegation to another DID) are not read.
 */
export async function liteAuthority(db: Queryable, name: string, role: string): Promise<LiteAuthority | undefined> {
  const thresholds = await db.query<{ weight_threshold: number }>(
    `SELECT weight_threshold FROM lite_account.lite_authority_threshold
      WHERE name = $1 AND role = $2 AND valid_to IS NULL`,
    [name, role]
  );
  const threshold = thresholds[0]?.weight_threshold;
  if (threshold === undefined) return undefined;
  const keys = await db.query<{ public_key: Uint8Array; weight: number }>(
    `WITH head AS (
       SELECT b.created_at AS t
         FROM hafd.contexts c JOIN hive.blocks_view b ON b.num = c.current_block_num
        WHERE c.name = $3)
     SELECT public_key, weight FROM lite_account.lite_authority_key
      WHERE name = $1 AND role = $2 AND member_type = 'secp256k1' AND valid_to IS NULL
        AND (expires IS NULL OR expires > (SELECT t FROM head))`,
    [name, role, LITE_ACCOUNT_CONTEXT]
  );
  return { threshold, keys: keys.map((k) => ({ publicKey: k.public_key, weight: k.weight })) };
}

/**
 * The roles whose authority may edit `role` (lite_account's editor_roles_for: owner for the
 * built-in owner/posting, the declared editors for an app-defined role), or undefined for a
 * role lite_account does not know.
 */
export async function liteEditorRoles(db: Queryable, role: string): Promise<string[] | undefined> {
  const rows = await db.query<{ editors: string[] | null }>(`SELECT lite_account.editor_roles_for($1) AS editors`, [
    role
  ]);
  return rows[0]?.editors ?? undefined;
}

/** One current member of a lite account's authority, as lite_account.authority_view reports it. */
export type LiteAuthorityMemberRow = {
  role: string;
  member_type: string;
  public_key: string | null;
  ref_did: string | null;
  weight: number;
  weight_threshold: number;
  expires: string | null;
  meta: MemberMeta | null;
  effective_until: string | null;
  active: boolean;
};

/**
 * Every member of the account's current authority versions (including members that expired
 * but were not rotated out yet; `active` says whether one still counts at lite_account's head
 * block), ordered by role. Times are UTC, seconds, no zone.
 */
export async function liteAuthorityMembers(db: Queryable, name: string): Promise<LiteAuthorityMemberRow[]> {
  return db.query<LiteAuthorityMemberRow>(
    `SELECT role, member_type, public_key, ref_did, weight, weight_threshold,
            to_char(expires, 'YYYY-MM-DD"T"HH24:MI:SS') AS expires, meta,
            to_char(effective_until, 'YYYY-MM-DD"T"HH24:MI:SS') AS effective_until, active
       FROM lite_account.authority_view($1)
      WHERE valid_to IS NULL`,
    [name]
  );
}

export async function l1AccountExists(db: Queryable, name: string): Promise<boolean> {
  const rows = await db.query(`SELECT 1 FROM hive.accounts_view WHERE name = $1`, [name]);
  return rows.length > 0;
}

export async function gateRegisteredBlock(db: Queryable, account: string): Promise<number | undefined> {
  const rows = await db.query<{ registered_block: number }>(
    `SELECT registered_block FROM lite_posts.bridge_gates WHERE account_name = $1`,
    [account]
  );
  return rows[0]?.registered_block;
}

export type ContextHead = { blockNum: number; blockTime: string | null };

/**
 * A HAF context's head block and its timestamp. hive.blocks_view includes the reversible
 * blocks, so a forking context's freshly processed head still has a time (hafd.blocks alone
 * would flap for a few hundred ms per block, see haf_api_node's check_http_sync_age.sh).
 */
export async function contextHead(db: Queryable, context: string): Promise<ContextHead | undefined> {
  const rows = await db.query<{ block_num: number; block_time: string | null }>(
    `SELECT c.current_block_num AS block_num, to_char(b.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS block_time
       FROM hafd.contexts c LEFT JOIN hive.blocks_view b ON b.num = c.current_block_num
      WHERE c.name = $1`,
    [context]
  );
  const row = rows[0];
  return row ? { blockNum: row.block_num, blockTime: row.block_time } : undefined;
}

/** Whether a relation the service depends on is installed and readable. */
export async function relationReadable(db: Queryable, relation: string): Promise<boolean> {
  try {
    await db.query(`SELECT 1 FROM ${relation} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

/**
 * The lite account's total author payouts in HBD (lite_posts.reward_totals, credited to the
 * attester its gate's marker named) over the given gate accounts, as the decimal text
 * PostgreSQL returns ("0" when there is none).
 */
export async function liteRewardsHbd(db: Queryable, name: string, gates: string[]): Promise<string> {
  const rows = await db.query<{ total: string }>(
    `SELECT COALESCE(sum(hbd_total), 0)::text AS total FROM lite_posts.reward_totals
      WHERE attester = $1 AND gateway = ANY($2::text[])`,
    [name, gates]
  );
  return rows[0]?.total ?? '0';
}

/** The L1 account the lite account is linked to (lite_account.linked_account), or undefined. */
export async function liteLinkedAccount(db: Queryable, name: string): Promise<string | undefined> {
  const rows = await db.query<{ account: string }>(`SELECT account FROM lite_account.linked_account($1)`, [name]);
  return rows[0]?.account;
}
