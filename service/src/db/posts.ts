import type { Queryable } from './client';
import type { PostKind } from './gateways';

/** How a post was removed: the gate's delete_comment, or (L1 refused it) a blank-edit to the tombstone. */
export type DeleteMode = 'l1_delete' | 'tombstone';

export type PostRow = {
  l1_author: string;
  permlink: string;
  did: string;
  kind: PostKind;
  pool: string;
  /** NULL for posts relayed before the gateway recorded parents (they cannot be tombstoned). */
  parent_author: string | null;
  parent_permlink: string | null;
  attest_signer: string;
  /** NULL while the post is booked and its broadcast not answered (bookPost). */
  trx_id: string | null;
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
  delete_mode: DeleteMode | null;
};

export type NewPost = {
  l1Author: string;
  permlink: string;
  did: string;
  kind: PostKind;
  pool: string;
  parentAuthor: string;
  parentPermlink: string;
  attestSigner: string;
};

/**
 * Book a new post's permlink before its broadcast: false when (l1Author, permlink) already has
 * a row, booked or broadcast. Complete the booking with markBroadcast, or give it back with
 * dropBooking.
 */
export async function bookPost(db: Queryable, p: NewPost): Promise<boolean> {
  const rows = await db.query(
    `INSERT INTO lite_gateway.posts (l1_author, permlink, did, kind, pool, parent_author, parent_permlink, attest_signer)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (l1_author, permlink) DO NOTHING
     RETURNING permlink`,
    [p.l1Author, p.permlink, p.did, p.kind, p.pool, p.parentAuthor, p.parentPermlink, p.attestSigner]
  );
  return rows.length > 0;
}

export async function markBroadcast(db: Queryable, l1Author: string, permlink: string, trxId: string): Promise<void> {
  await db.query(
    `UPDATE lite_gateway.posts SET trx_id = $3 WHERE l1_author = $1 AND permlink = $2 AND trx_id IS NULL`,
    [l1Author, permlink, trxId]
  );
}

export async function dropBooking(db: Queryable, l1Author: string, permlink: string): Promise<void> {
  await db.query(`DELETE FROM lite_gateway.posts WHERE l1_author = $1 AND permlink = $2 AND trx_id IS NULL`, [
    l1Author,
    permlink
  ]);
}

export async function findPost(db: Queryable, l1Author: string, permlink: string): Promise<PostRow | undefined> {
  const rows = await db.query<PostRow>(
    `SELECT l1_author, permlink, did, kind, pool, parent_author, parent_permlink, attest_signer, trx_id,
            created_at, edited_at, deleted_at, delete_mode
       FROM lite_gateway.posts WHERE l1_author = $1 AND permlink = $2`,
    [l1Author, permlink]
  );
  return rows[0];
}

export type PostEdit = {
  l1Author: string;
  permlink: string;
  parentAuthor: string;
  parentPermlink: string;
  attestSigner: string;
  trxId: string;
};

export async function markEdited(db: Queryable, e: PostEdit): Promise<void> {
  await db.query(
    `UPDATE lite_gateway.posts
        SET edited_at = now(), parent_author = $3, parent_permlink = $4, attest_signer = $5, trx_id = $6
      WHERE l1_author = $1 AND permlink = $2`,
    [e.l1Author, e.permlink, e.parentAuthor, e.parentPermlink, e.attestSigner, e.trxId]
  );
}

export async function markDeleted(db: Queryable, l1Author: string, permlink: string, mode: DeleteMode): Promise<void> {
  await db.query(
    `UPDATE lite_gateway.posts SET deleted_at = now(), delete_mode = $3 WHERE l1_author = $1 AND permlink = $2`,
    [l1Author, permlink, mode]
  );
}
