import type { Queryable } from './client';
import type { PostKind } from './gateways';

export type PostRow = {
  l1_author: string;
  permlink: string;
  did: string;
  kind: PostKind;
  pool: string;
  attest_signer: string;
  trx_id: string;
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
};

export type NewPost = {
  l1Author: string;
  permlink: string;
  did: string;
  kind: PostKind;
  pool: string;
  attestSigner: string;
  trxId: string;
};

export async function recordPost(db: Queryable, p: NewPost): Promise<void> {
  await db.query(
    `INSERT INTO lite_gateway.posts (l1_author, permlink, did, kind, pool, attest_signer, trx_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (l1_author, permlink) DO NOTHING`,
    [p.l1Author, p.permlink, p.did, p.kind, p.pool, p.attestSigner, p.trxId]
  );
}

export async function findPost(db: Queryable, l1Author: string, permlink: string): Promise<PostRow | undefined> {
  const rows = await db.query<PostRow>(
    `SELECT l1_author, permlink, did, kind, pool, attest_signer, trx_id, created_at, edited_at, deleted_at
       FROM lite_gateway.posts WHERE l1_author = $1 AND permlink = $2`,
    [l1Author, permlink]
  );
  return rows[0];
}

export async function markEdited(
  db: Queryable,
  l1Author: string,
  permlink: string,
  attestSigner: string,
  trxId: string
): Promise<void> {
  await db.query(
    `UPDATE lite_gateway.posts SET edited_at = now(), attest_signer = $3, trx_id = $4 WHERE l1_author = $1 AND permlink = $2`,
    [l1Author, permlink, attestSigner, trxId]
  );
}

export async function markDeleted(db: Queryable, l1Author: string, permlink: string): Promise<void> {
  await db.query(`UPDATE lite_gateway.posts SET deleted_at = now() WHERE l1_author = $1 AND permlink = $2`, [
    l1Author,
    permlink
  ]);
}
