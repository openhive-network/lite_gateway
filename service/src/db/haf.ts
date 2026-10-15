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
