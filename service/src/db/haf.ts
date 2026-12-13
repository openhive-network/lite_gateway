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

/**
 * Whether `signerKeys` (33-byte compressed public keys) satisfy `did`'s `role` authority as
 * the chain apps decide it: l2_framework's l2.resolve_authority as of lite_account's head
 * block -- weighted thresholds, key members whose `expires` has passed left out, account
 * members resolved at the same role through their own account type's resolver (depth 4).
 * False for an unknown account or role, and when lite_account has no context.
 */
export async function authoritySatisfied(
  db: Queryable,
  did: string,
  role: string,
  signerKeys: Uint8Array[]
): Promise<boolean> {
  const rows = await db.query<{ satisfied: boolean | null }>(
    `SELECT l2.resolve_authority($1, $2, $3::bytea[], c.current_block_num) AS satisfied
       FROM hafd.contexts c WHERE c.name = $4`,
    [did, role, signerKeys.map((k) => Buffer.from(k)), LITE_ACCOUNT_CONTEXT]
  );
  return rows[0]?.satisfied === true;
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

/** A gate as lite_posts indexed its `register_gate`; `gatewayUrl` is null when none was carried. */
export type IndexedGate = { registeredBlock: number; gatewayUrl: string | null };

/**
 * The account's row in lite_posts.bridge_gates, or undefined when it never registered.
 * Reads `gateway_url` through the row's JSON form, so a lite_posts whose table has no such
 * column yet answers with a null URL instead of failing.
 */
export async function indexedGate(db: Queryable, account: string): Promise<IndexedGate | undefined> {
  const rows = await db.query<{ registered_block: number; gateway_url: string | null }>(
    `SELECT g.registered_block, to_jsonb(g) ->> 'gateway_url' AS gateway_url
       FROM lite_posts.bridge_gates g WHERE g.account_name = $1`,
    [account]
  );
  const row = rows[0];
  return row ? { registeredBlock: row.registered_block, gatewayUrl: row.gateway_url } : undefined;
}

/**
 * Whether lite_posts indexed (`l1_author`, `permlink`) as a bridged comment (lite_posts.bridge_posts,
 * deleted or not). It indexes only the gate comments that carried a bridge marker after the
 * gate registered, so a missing row does not mean the gate has no such comment.
 */
export async function bridgedPostIndexed(db: Queryable, l1Author: string, permlink: string): Promise<boolean> {
  const rows = await db.query(`SELECT 1 FROM lite_posts.bridge_posts WHERE l1_author = $1 AND permlink = $2`, [
    l1Author,
    permlink
  ]);
  return rows.length > 0;
}

/**
 * Whether HAF holds a comment_operation by `author` on `permlink` (in an irreversible or a
 * current-fork reversible block). A comment deleted on chain still counts. HAF does not yet
 * hold a comment broadcast to hived but not in a block HAF has synced.
 *
 * HAF has no index on a comment's permlink, so the author's comments in irreversible blocks
 * are kept in lite_gateway.gate_comments, up to an account_op_seq_no in
 * lite_gateway.gate_comment_scans; HAF is read only for the author's comment operations past
 * it (all of them on an author's first check), and the irreversible ones among them are
 * copied over in the same statement.
 */
export async function l1CommentOperationExists(db: Queryable, author: string, permlink: string): Promise<boolean> {
  // The mark is bound as a value, not read in the statement: the planner then expects the few
  // operations past it, not a third of the author's history.
  const marks = await db.query<{ account_op_seq_no: string }>(
    `SELECT account_op_seq_no FROM lite_gateway.gate_comment_scans WHERE author = $1`,
    [author]
  );
  const rows = await db.query(
    `WITH ops AS MATERIALIZED (
       SELECT ao.account_op_seq_no AS seq, ao.block_num,
              -- a subplan per operation, never a join strategy that scans the operations
              (SELECT o.body_value FROM hive.operations_view o WHERE o.id = ao.operation_id) AS body
         FROM hive.account_operations_view ao
        WHERE ao.account_id = (SELECT a.id FROM hive.accounts_view a WHERE a.name = $1::text)
          AND ao.account_op_seq_no > $3::int
          AND ao.op_type_id = (SELECT t.id FROM hafd.operation_types t WHERE t.name = 'hive::protocol::comment_operation')
     ), tail AS (
       SELECT seq, block_num, body ->> 'author' AS author, body ->> 'permlink' AS permlink FROM ops
     ), settled AS (
       SELECT * FROM tail WHERE block_num <= hive.app_get_irreversible_block()
     ), indexed AS (
       INSERT INTO lite_gateway.gate_comments (author, permlink)
       SELECT DISTINCT $1::text, permlink FROM settled WHERE author = $1::text
       ON CONFLICT DO NOTHING
     ), scanned AS (
       INSERT INTO lite_gateway.gate_comment_scans (author, account_op_seq_no)
       SELECT $1::text, max(seq) FROM settled HAVING max(seq) IS NOT NULL
       ON CONFLICT (author) DO UPDATE
         SET account_op_seq_no = GREATEST(gate_comment_scans.account_op_seq_no, EXCLUDED.account_op_seq_no)
     )
     SELECT 1
      WHERE EXISTS (SELECT 1 FROM lite_gateway.gate_comments c WHERE c.author = $1::text AND c.permlink = $2::text)
         OR EXISTS (SELECT 1 FROM tail WHERE tail.author = $1::text AND tail.permlink = $2::text)`,
    [author, permlink, marks[0]?.account_op_seq_no ?? -1]
  );
  return rows.length > 0;
}

/**
 * Whether lite_posts.bridge_gates has a `gateway_url` column (lite_posts indexes the URL of
 * `register_gate`); undefined when the table itself is missing.
 */
export async function bridgeGatesIndexUrl(db: Queryable): Promise<boolean | undefined> {
  const rows = await db.query<{ has_table: boolean; has_column: boolean }>(
    `SELECT to_regclass('lite_posts.bridge_gates') IS NOT NULL AS has_table,
            EXISTS (SELECT 1 FROM pg_attribute
                     WHERE attrelid = to_regclass('lite_posts.bridge_gates')
                       AND attname = 'gateway_url' AND NOT attisdropped) AS has_column`
  );
  const row = rows[0];
  return row?.has_table ? row.has_column : undefined;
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
