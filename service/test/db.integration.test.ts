import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db/client';
import { claimGateway, nextGateway, releaseGateway, syncGateways } from '../src/db/gateways';
import { consumeQuota, refundQuota, touchIdentity } from '../src/db/identities';
import { findPost, markDeleted, markEdited, recordPost } from '../src/db/posts';

/**
 * Runs only against a real database with db/install_app.sh applied:
 *   LITE_GATEWAY_TEST_DB_URL=postgresql://lite_gateway_owner@host/haf_block_log pnpm test
 */
const url = process.env.LITE_GATEWAY_TEST_DB_URL;
const log = pino({ level: 'silent' });

describe.skipIf(!url)('lite_gateway schema (integration)', () => {
  let db: Db;
  const gates = [
    { account: 'itest-gate-a', postingWif: 'x', pool: 'itest' },
    { account: 'itest-gate-b', postingWif: 'x', pool: 'itest' }
  ];

  beforeAll(async () => {
    db = createDb(url ?? '');
    await db.query(`DELETE FROM lite_gateway.gateways WHERE account LIKE 'itest-%'`);
    await db.query(`DELETE FROM lite_gateway.identities WHERE did LIKE 'did:lite:itest-%'`);
    await db.query(`DELETE FROM lite_gateway.quota_ledger WHERE did LIKE 'did:lite:itest-%'`);
    await db.query(`DELETE FROM lite_gateway.posts WHERE l1_author LIKE 'itest-%'`);
    await syncGateways(db, gates);
    log.info('prepared');
  });
  afterAll(async () => {
    await db.query(`DELETE FROM lite_gateway.posts WHERE l1_author LIKE 'itest-%'`);
    await db.query(`DELETE FROM lite_gateway.gateways WHERE account LIKE 'itest-%'`);
    await db.query(`DELETE FROM lite_gateway.quota_ledger WHERE did LIKE 'did:lite:itest-%'`);
    await db.query(`DELETE FROM lite_gateway.identities WHERE did LIKE 'did:lite:itest-%'`);
    await db.end();
  });

  it('claims a slot once per interval and gives it back on release', async () => {
    const first = await claimGateway(db, 'itest-gate-a', 'reply', 3600);
    expect(first.claimed).to.equal(true);
    const second = await claimGateway(db, 'itest-gate-a', 'reply', 3600);
    expect(second.claimed).to.equal(false);
    if (!second.claimed) expect(second.availableInS).to.be.greaterThan(3500);
    if (first.claimed) await releaseGateway(db, 'itest-gate-a', 'reply', first.previous);
    const again = await claimGateway(db, 'itest-gate-a', 'reply', 3600);
    expect(again.claimed).to.equal(true);
  });

  it('recommends the account whose slot frees soonest', async () => {
    const next = await nextGateway(db, 'itest', 'reply', 3600);
    expect(next?.account).to.equal('itest-gate-b'); // never used
    expect(next?.availableInS).to.equal(0);
  });

  it('counts quota atomically and refunds', async () => {
    const did = 'did:lite:itest-user';
    const state = await touchIdentity(db, did);
    expect(state.banned).to.equal(false);
    expect(await consumeQuota(db, did, 'root', 2)).to.equal(true);
    expect(await consumeQuota(db, did, 'root', 2)).to.equal(true);
    expect(await consumeQuota(db, did, 'root', 2)).to.equal(false);
    await refundQuota(db, did, 'root');
    expect(await consumeQuota(db, did, 'root', 2)).to.equal(true);
    expect(await consumeQuota(db, did, 'reply', 0)).to.equal(false);
  });

  it('records a post with its parent, follows edits and records how it was deleted', async () => {
    const post = {
      l1Author: 'itest-gate-a',
      permlink: 're-itest-parent',
      did: 'did:lite:itest-user',
      kind: 'reply' as const,
      pool: 'itest',
      parentAuthor: 'alice',
      parentPermlink: 'hello',
      attestSigner: 'STM1',
      trxId: 't1'
    };
    await recordPost(db, post);
    expect(await findPost(db, post.l1Author, post.permlink)).to.include({
      parent_author: 'alice',
      parent_permlink: 'hello',
      deleted_at: null,
      delete_mode: null
    });
    await markEdited(db, { ...post, attestSigner: 'STM2', trxId: 't2' });
    expect(await findPost(db, post.l1Author, post.permlink)).to.include({ attest_signer: 'STM2', trx_id: 't2' });
    await markDeleted(db, post.l1Author, post.permlink, 'tombstone');
    const deleted = await findPost(db, post.l1Author, post.permlink);
    expect(deleted?.delete_mode).to.equal('tombstone');
    expect(deleted?.deleted_at).to.be.instanceOf(Date);
    await expect(
      db.query(`UPDATE lite_gateway.posts SET delete_mode = 'gone' WHERE l1_author = $1`, [post.l1Author])
    ).rejects.toThrow(/posts_delete_mode_check/);
  });

  it('disables accounts whose keys are gone from the configuration', async () => {
    await syncGateways(db, gates.slice(0, 1));
    const rows = await db.query<{ account: string; enabled: boolean }>(
      `SELECT account, enabled FROM lite_gateway.gateways WHERE account LIKE 'itest-%' ORDER BY account`
    );
    expect(rows).to.deep.equal([
      { account: 'itest-gate-a', enabled: true },
      { account: 'itest-gate-b', enabled: false }
    ]);
  });
});
