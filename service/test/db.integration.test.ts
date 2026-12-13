import { randomUUID } from 'node:crypto';
import {
  buildLiteEditRequest,
  buildLiteReplyRequest,
  createLiteIdentity,
  generateKeyPair,
  l2Expiration,
  MAINNET_CHAIN_ID,
  type CommentContent,
  type LiteIdentity
} from '@hiveio/lite-account';
import type { QueryResultRow } from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { noneCaptcha } from '../src/captcha';
import type { GatewayConfig } from '../src/config';
import { createDb, type Db, type Queryable } from '../src/db/client';
import { claimGateway, nextGateway, releaseGateway, syncGateways } from '../src/db/gateways';
import { bridgeGatesIndexUrl, indexedGate, l1CommentOperationExists } from '../src/db/haf';
import {
  createdAccount,
  dropGraduation,
  markCreated,
  markFailed,
  markLinked,
  takeGraduationSlot
} from '../src/db/graduations';
import { consumeQuota, refundQuota, touchIdentity } from '../src/db/identities';
import { completeL2Relay, dropL2Relay, takeL2RelaySlot } from '../src/db/l2-relays';
import { bookPost, dropBooking, findPost, markBroadcast, markDeleted, markEdited } from '../src/db/posts';
import { findRelayed, insertRelayed, releaseRelayed, type RelayedDigest } from '../src/db/relayed-digests';
import { pruneEntries } from '../src/db/root-queue';
import { GatewayError } from '../src/errors';
import { cancelQueued, postQueued, queueStatus, relayRootPost, type RelayQueued } from '../src/relay/queue';
import { readiness } from '../src/relay/readiness';
import { relayedDigest } from '../src/relay/replay';
import { relayNew, type RelayDeps, type RelayOk } from '../src/relay/service';
import type { RelayNewRequest } from '../src/schema';
import { GRADUATION_OFF } from './fakes';

/**
 * Runs only against a real database with db/install_app.sh applied:
 *   LITE_GATEWAY_TEST_DB_URL=postgresql://lite_gateway_owner@host/haf_block_log pnpm test
 */
const url = process.env.LITE_GATEWAY_TEST_DB_URL;
const log = pino({ level: 'silent' });

/** A replay-store entry of its own (prefix itest-), valid for 10 minutes. */
const digest = (): RelayedDigest => ({
  digest: `itest-${randomUUID()}`,
  app: 'lite_social',
  expiration: l2Expiration(10)
});

/** The stand-in HAF's irreversible block; an operation in a later block is reversible. */
const STAND_IN_IRREVERSIBLE = 100;

/**
 * A bare PostgreSQL has neither HAF nor the lite apps (.aidev/test-stack.compose.yml). Stand
 * in for what a new post's admission reads of them: `names` indexed by lite_account at head
 * block 1, an l2.resolve_authority that accepts any signer (the authority rule is covered
 * by the unit tests and the e2e), an empty lite_posts.bridge_posts, and the HAF relations
 * the gate comment lookup reads, without operations (standInCommentOp adds them). Nothing is
 * created on a database that has any of the real schemas. Returns the cleanup.
 */
async function standInLiteApps(db: Db, names: string[]): Promise<() => Promise<void>> {
  const present = await db.query<{ present: boolean }>(
    `SELECT to_regnamespace('lite_account') IS NOT NULL OR to_regnamespace('l2') IS NOT NULL
         OR to_regnamespace('hafd') IS NOT NULL OR to_regnamespace('lite_posts') IS NOT NULL
         OR to_regnamespace('hive') IS NOT NULL AS present`
  );
  if (present[0]?.present !== false) return async () => undefined;
  await db.query(
    `CREATE SCHEMA lite_account; CREATE SCHEMA l2; CREATE SCHEMA hafd; CREATE SCHEMA lite_posts; CREATE SCHEMA hive`
  );
  await db.query(
    `CREATE TABLE lite_posts.bridge_posts (l1_author TEXT, permlink TEXT, PRIMARY KEY (l1_author, permlink))`
  );
  await db.query(`CREATE TABLE lite_account.lite_accounts (name TEXT PRIMARY KEY)`);
  await db.query(`INSERT INTO lite_account.lite_accounts SELECT unnest($1::text[])`, [names]);
  await db.query(`CREATE TABLE hafd.contexts (name TEXT PRIMARY KEY, current_block_num INT NOT NULL)`);
  await db.query(`INSERT INTO hafd.contexts VALUES ('lite_account', 1)`);
  await db.query(
    `CREATE FUNCTION l2.resolve_authority(TEXT, TEXT, BYTEA[], INT, INT DEFAULT 4) RETURNS BOOLEAN
       LANGUAGE sql AS 'SELECT cardinality($3) > 0'`
  );
  await db.query(`CREATE TABLE hafd.operation_types (id SMALLINT PRIMARY KEY, name TEXT UNIQUE NOT NULL)`);
  await db.query(
    `INSERT INTO hafd.operation_types VALUES (0, 'hive::protocol::vote_operation'), (1, 'hive::protocol::comment_operation')`
  );
  await db.query(`CREATE TABLE hive.accounts_view (id SERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL)`);
  await db.query(
    `CREATE TABLE hive.operations_view (id BIGSERIAL PRIMARY KEY, block_num INT NOT NULL, op_type_id SMALLINT, body_value JSONB)`
  );
  await db.query(
    `CREATE TABLE hive.account_operations_view (account_id INT NOT NULL, account_op_seq_no INT NOT NULL,
       operation_id BIGINT NOT NULL, op_type_id SMALLINT NOT NULL, block_num INT NOT NULL,
       UNIQUE (account_id, account_op_seq_no) INCLUDE (op_type_id))`
  );
  await db.query(`CREATE TABLE hafd.hive_state (consistent_block INT)`);
  await db.query(`INSERT INTO hafd.hive_state VALUES (${STAND_IN_IRREVERSIBLE})`);
  await db.query(
    `CREATE FUNCTION hive.app_get_irreversible_block() RETURNS INT
       LANGUAGE sql STABLE AS 'SELECT COALESCE((SELECT consistent_block FROM hafd.hive_state), 0)'`
  );
  return async () => {
    await db.query(`DROP SCHEMA lite_account, l2, hafd, lite_posts, hive CASCADE`);
  };
}

/**
 * One operation of `type` (a hive::protocol name) with `body` in standInLiteApps' HAF, in block
 * `blockNum` (by default an irreversible one), in the account operations of each of `accounts`
 * (as HAF lists it for every account it impacts, numbered in each account's sequence).
 * Returns the operation's id.
 */
async function standInOperation(
  db: Db,
  type: string,
  body: Record<string, string>,
  accounts: string[],
  blockNum = STAND_IN_IRREVERSIBLE
): Promise<number> {
  await db.query(`INSERT INTO hive.accounts_view (name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, [accounts]);
  const rows = await db.query<{ id: number }>(
    `WITH t AS (SELECT id FROM hafd.operation_types WHERE name = $1),
          o AS (INSERT INTO hive.operations_view (block_num, op_type_id, body_value)
                SELECT $4, t.id, $2 FROM t RETURNING id, op_type_id),
          ao AS (INSERT INTO hive.account_operations_view
                 SELECT a.id, COALESCE((SELECT max(x.account_op_seq_no) FROM hive.account_operations_view x
                                         WHERE x.account_id = a.id), -1) + 1, o.id, o.op_type_id, $4
                   FROM o, hive.accounts_view a WHERE a.name = ANY($3::text[]))
     SELECT id FROM o`,
    [`hive::protocol::${type}`, body, accounts, blockNum]
  );
  return Number(rows[0]?.id);
}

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
    await db.query(`DELETE FROM lite_gateway.l2_relays WHERE did LIKE 'did:lite:itest-%'`);
    await syncGateways(db, gates);
    log.info('prepared');
  });
  afterAll(async () => {
    await db.query(`DELETE FROM lite_gateway.relayed_digests WHERE digest LIKE 'itest-%'`);
    await db.query(`DELETE FROM lite_gateway.l2_relays WHERE did LIKE 'did:lite:itest-%'`);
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

  it('books a post with its parent, records its broadcast, follows edits and records how it was deleted', async () => {
    const post = {
      l1Author: 'itest-gate-a',
      permlink: 're-itest-parent',
      did: 'did:lite:itest-user',
      kind: 'reply' as const,
      pool: 'itest',
      parentAuthor: 'alice',
      parentPermlink: 'hello',
      attestSigner: 'STM1'
    };
    expect(await bookPost(db, post)).to.equal(true);
    expect(await bookPost(db, { ...post, did: 'did:lite:itest-other' })).to.equal(false);
    expect(await findPost(db, post.l1Author, post.permlink)).to.include({ did: post.did, trx_id: null });
    await dropBooking(db, post.l1Author, post.permlink);
    expect(await findPost(db, post.l1Author, post.permlink)).to.equal(undefined);

    expect(await bookPost(db, post)).to.equal(true);
    await markBroadcast(db, post.l1Author, post.permlink, 't1');
    await dropBooking(db, post.l1Author, post.permlink); // a broadcast post is no longer a booking
    expect(await findPost(db, post.l1Author, post.permlink)).to.include({
      parent_author: 'alice',
      parent_permlink: 'hello',
      trx_id: 't1',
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

  it('counts L2 relays per DID and budget within the window, atomically, and frees a dropped one', async () => {
    const limit = { max: 3, windowMs: 600_000 };
    const take = () => takeL2RelaySlot(db, 'did:lite:itest-l2', 'l2', 'lite_social', ['follow'], limit, digest());
    const concurrent = await Promise.all([take(), take(), take(), take(), take()]);
    const taken = concurrent.flatMap((slot) => (slot.taken ? [slot.id] : []));
    expect(taken).to.have.length(3);
    const refused = concurrent.find((slot) => !slot.taken);
    expect(refused).to.deep.include({ taken: false, refusal: 'rate_limited' });
    if (refused && !refused.taken && refused.refusal === 'rate_limited')
      expect(refused.retryAfterS).to.be.within(599, 600);
    const [first, second] = taken;
    await completeL2Relay(db, first ?? '', 'itest-gate-a', 'itest-trx-l2');
    const rows = await db.query<{ gate: string | null; trx_id: string | null; methods: string[] }>(
      `SELECT gate, trx_id, methods FROM lite_gateway.l2_relays WHERE id = $1::bigint`,
      [first]
    );
    expect(rows).to.deep.equal([{ gate: 'itest-gate-a', trx_id: 'itest-trx-l2', methods: ['follow'] }]);
    await dropL2Relay(db, second ?? '');
    expect((await take()).taken).to.equal(true);
    expect((await take()).taken).to.equal(false);
    expect(
      (await takeL2RelaySlot(db, 'did:lite:itest-l2-other', 'l2', 'lite_social', ['follow'], limit, digest())).taken
    ).to.equal(true);
    const authority = await takeL2RelaySlot(
      db,
      'did:lite:itest-l2',
      'authority',
      'lite_account',
      ['update_authority'],
      {
        max: 1,
        windowMs: 600_000
      },
      digest()
    );
    expect(authority.taken).to.equal(true);
    const budgets = await db.query<{ budget: string; n: number }>(
      `SELECT budget, count(*)::int AS n FROM lite_gateway.l2_relays WHERE did = 'did:lite:itest-l2' GROUP BY budget ORDER BY budget`
    );
    expect(budgets).to.deep.equal([
      { budget: 'authority', n: 1 },
      { budget: 'l2', n: 3 }
    ]);
    const authorityAgain = await takeL2RelaySlot(
      db,
      'did:lite:itest-l2',
      'authority',
      'lite_account',
      ['update_authority'],
      {
        max: 1,
        windowMs: 600_000
      },
      digest()
    );
    expect(authorityAgain.taken).to.equal(false);
  });

  it('records a digest once, refuses it again, purges expired rows and forgets a released one', async () => {
    const first = digest();
    expect(await insertRelayed(db, [first])).to.deep.equal([]);
    expect(await findRelayed(db, [first.digest])).to.deep.equal([first.digest]);
    expect(await insertRelayed(db, [first])).to.deep.equal([first.digest]);

    // a refused batch rolls back with its transaction: none of its digests stay recorded
    const fresh = digest();
    await expect(
      db.withTransaction(async (tx) => {
        if ((await insertRelayed(tx, [fresh, first])).length > 0) throw new Error('replayed');
      })
    ).rejects.toThrow('replayed');
    expect(await findRelayed(db, [fresh.digest])).to.deep.equal([]);

    await db.query(
      `INSERT INTO lite_gateway.relayed_digests (digest, app, expiration) VALUES ('itest-expired', 'lite_social', now() - interval '1 second')`
    );
    expect(await findRelayed(db, ['itest-expired'])).to.deep.equal([]);
    await insertRelayed(db, [digest()]);
    expect(await db.query(`SELECT 1 FROM lite_gateway.relayed_digests WHERE digest = 'itest-expired'`)).to.have.length(
      0
    );

    await releaseRelayed(db, [first.digest]);
    expect(await findRelayed(db, [first.digest])).to.deep.equal([]);
    expect(await insertRelayed(db, [first])).to.deep.equal([]);
  });

  it('refuses a replayed L2 relay without counting it against the window', async () => {
    const limit = { max: 5, windowMs: 600_000 };
    const tx = digest();
    const take = () => takeL2RelaySlot(db, 'did:lite:itest-l2-replay', 'l2', 'lite_social', ['follow'], limit, tx);
    expect((await take()).taken).to.equal(true);
    expect(await take()).to.deep.equal({ taken: false, refusal: 'replayed' });
    const rows = await db.query(`SELECT 1 FROM lite_gateway.l2_relays WHERE did = 'did:lite:itest-l2-replay'`);
    expect(rows).to.have.length(1);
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

describe.skipIf(!url)('lite_posts.bridge_gates reads (integration)', () => {
  let db: Db;
  let standIn = false;

  /** A stand-in bridge_gates as a lite_posts older than lite_posts#22 has it (no gateway_url); never on a real lite_posts. */
  beforeAll(async () => {
    db = createDb(url ?? '');
    const present = await db.query<{ present: boolean }>(`SELECT to_regnamespace('lite_posts') IS NOT NULL AS present`);
    standIn = present[0]?.present === false;
    if (!standIn) return;
    await db.query(`CREATE SCHEMA lite_posts`);
    await db.query(
      `CREATE TABLE lite_posts.bridge_gates (account_name TEXT PRIMARY KEY, registered_block INT NOT NULL)`
    );
    await db.query(`INSERT INTO lite_posts.bridge_gates VALUES ('itest-gate-old', 41)`);
  });
  afterAll(async () => {
    if (standIn) await db.query(`DROP SCHEMA lite_posts CASCADE`);
    await db.end();
  });

  it('reads the registered block with a null URL while the column is missing, then the indexed URL', async (ctx) => {
    if (!standIn) ctx.skip();
    expect(await bridgeGatesIndexUrl(db)).to.equal(false);
    expect(await indexedGate(db, 'itest-gate-old')).to.deep.equal({ registeredBlock: 41, gatewayUrl: null });
    expect(await indexedGate(db, 'itest-gate-none')).to.equal(undefined);

    await db.query(`ALTER TABLE lite_posts.bridge_gates ADD COLUMN gateway_url TEXT`);
    await db.query(`INSERT INTO lite_posts.bridge_gates VALUES ('itest-gate-new', 42, 'https://gw.example/api')`);
    expect(await bridgeGatesIndexUrl(db)).to.equal(true);
    expect(await indexedGate(db, 'itest-gate-old')).to.deep.equal({ registeredBlock: 41, gatewayUrl: null });
    expect(await indexedGate(db, 'itest-gate-new')).to.deep.equal({
      registeredBlock: 42,
      gatewayUrl: 'https://gw.example/api'
    });
  });

  it('answers undefined for the column when lite_posts.bridge_gates does not exist', async (ctx) => {
    if (!standIn) ctx.skip();
    await db.query(`ALTER TABLE lite_posts.bridge_gates RENAME TO bridge_gates_renamed`);
    try {
      expect(await bridgeGatesIndexUrl(db)).to.equal(undefined);
    } finally {
      await db.query(`ALTER TABLE lite_posts.bridge_gates_renamed RENAME TO bridge_gates`);
    }
  });
});

describe.skipIf(!url)('graduation attempts (integration)', () => {
  let db: Db;
  const clear = () => db.query(`DELETE FROM lite_gateway.graduations WHERE did LIKE 'did:lite:itest-%'`);
  beforeAll(async () => {
    db = createDb(url ?? '');
    await clear();
  });
  afterAll(async () => {
    await clear();
    await db.end();
  });

  it('allows one attempt per DID per hour and caps creations per 24 h, failed ones excepted', async () => {
    const counted = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM lite_gateway.graduations WHERE NOT failed AND attempted_at > now() - interval '1 day'`
    );
    const cap = (counted[0]?.n ?? 0) + 2;
    const take = (did: string) => takeGraduationSlot(db, `did:lite:${did}`, did, cap);

    // concurrent attempts of one DID: exactly one is admitted
    const concurrent = await Promise.all([take('itest-g1'), take('itest-g1'), take('itest-g1')]);
    const admitted = concurrent.flatMap((slot) => (slot.taken ? [slot.id] : []));
    expect(admitted).to.have.length(1);
    const refused = concurrent.find((slot) => !slot.taken);
    expect(refused).to.deep.include({ taken: false, refusal: 'rate_limited' });
    if (refused && !refused.taken) expect(refused.retryAfterS).to.be.within(3599, 3600);
    await markCreated(db, admitted[0] ?? '', 'claimed', '0.000 HIVE', 'itest-create');
    await markLinked(db, admitted[0] ?? '', 'itest-link');
    const rows = await db.query<{ path: string; fee: string; create_trx_id: string; link_trx_id: string }>(
      `SELECT path, fee, create_trx_id, link_trx_id FROM lite_gateway.graduations WHERE id = $1::bigint`,
      [admitted[0]]
    );
    expect(rows).to.deep.equal([
      { path: 'claimed', fee: '0.000 HIVE', create_trx_id: 'itest-create', link_trx_id: 'itest-link' }
    ]);

    // a creation hived refused keeps its DID's hour but not a place under the cap
    const failed = await take('itest-g2');
    if (!failed.taken) throw new Error('expected a slot');
    await markFailed(db, failed.id);
    expect(await take('itest-g2')).to.deep.include({ taken: false, refusal: 'rate_limited' });
    // an attempt dropped before any broadcast does not count at all
    const dropped = await take('itest-g3');
    if (!dropped.taken) throw new Error('expected a slot');
    await dropGraduation(db, dropped.id);
    expect((await take('itest-g3')).taken).to.equal(true);
    // g1 and g3 now fill the cap
    const capped = await take('itest-g4');
    expect(capped).to.deep.include({ taken: false, refusal: 'daily_cap' });
    if (!capped.taken) expect(capped.retryAfterS).to.be.within(86_399, 86_400);
  });

  it("reads a DID's created account: a creation that went out, not one in flight or refused", async () => {
    const did = 'did:lite:itest-c1';
    const attempt = async (account: string): Promise<string> => {
      const rows = await db.query<{ id: string }>(
        `INSERT INTO lite_gateway.graduations (did, account, attempted_at)
         VALUES ($1, $2, now() - interval '2 hours') RETURNING id::text AS id`,
        [did, account]
      );
      return rows[0]?.id ?? '';
    };
    const refused = await attempt('itest-c1-refused');
    await markFailed(db, refused);
    await attempt('itest-c1-in-flight');
    expect(await createdAccount(db, did)).to.equal(undefined);
    await markCreated(db, await attempt('itest-c1'), 'paid', '3.000 HIVE', 'itest-c1-create');
    expect(await createdAccount(db, did)).to.equal('itest-c1');
    expect(await createdAccount(db, 'did:lite:itest-c2')).to.equal(undefined);
  });
});

describe.skipIf(!url)('root-post queue (integration)', () => {
  let db: Db;
  const GATE = 'itest-gate-q';
  const POOL = 'itestq';
  const gate = { account: GATE, postingWif: generateKeyPair().wif, pool: POOL };
  const cfg: GatewayConfig = {
    host: '::',
    port: 0,
    publicUrl: '/',
    dbUrl: url ?? '',
    hiveApi: 'https://api.hive.blog',
    chainId: MAINNET_CHAIN_ID,
    apps: { account: 'lite_account', posts: 'lite_posts' },
    gates: [gate],
    maxExpirationMinutes: 60,
    maxBodyBytes: 65536,
    rootIntervalS: 300,
    replyIntervalS: 3,
    claimWaitMs: 0,
    quota: { rootPerDay: 10, repliesPerDay: 60 },
    captcha: { provider: 'none' },
    enableEdits: true,
    rateLimit: { ip: { max: 20, windowMs: 600_000 }, client: { max: 5, windowMs: 600_000 } },
    rootQueue: { depth: 50, maxWaitS: 3600, signWindowS: 120, tickMs: 5000, retentionH: 24 },
    l2: {
      apps: { lite_social: ['follow'] },
      rate: { max: 30, windowMs: 600_000 },
      authorityRate: { max: 10, windowMs: 3_600_000 }
    },
    ...GRADUATION_OFF,
    logLevel: 'silent'
  };
  let trx = 0;
  const deps = (rootQueue: Partial<GatewayConfig['rootQueue']> = {}): RelayDeps => ({
    cfg: { ...cfg, rootQueue: { ...cfg.rootQueue, ...rootQueue } },
    db,
    captcha: noneCaptcha(),
    log,
    gates: new Map([[GATE, gate]]),
    broadcaster: {
      bridgedComment: async () => `itest-trx-${(trx += 1)}`,
      deleteComment: async () => 'unused',
      tombstoneComment: async () => 'unused',
      relayL2: async () => 'unused'
    }
  });
  const users = {
    q1: { ...createLiteIdentity('itest-q1'), registered: true },
    q2: { ...createLiteIdentity('itest-q2'), registered: true }
  };

  const rootPost = (who: keyof typeof users, title: string, rootQueue: Partial<GatewayConfig['rootQueue']> = {}) =>
    relayRootPost(
      deps(rootQueue),
      buildLiteReplyRequest({
        identity: users[who],
        gateAccount: GATE,
        chainId: MAINNET_CHAIN_ID,
        comment: { parent_author: '', parent_permlink: 'test', title, body: `${title} body`, tags: [] }
      }).request,
      '127.0.0.1'
    );
  const queued = async (who: keyof typeof users, title: string): Promise<RelayQueued> => {
    const result = await rootPost(who, title);
    if (result.ok) throw new Error(`${title} was posted, not queued`);
    return result;
  };
  const freeSlot = () =>
    db.query(`UPDATE lite_gateway.gateways SET last_root_post_at = now() - interval '301 seconds' WHERE account = $1`, [
      GATE
    ]);
  const rootPostsOf = async (who: keyof typeof users) => {
    const rows = await db.query<{ root_posts: number }>(
      `SELECT root_posts FROM lite_gateway.quota_ledger WHERE did = $1 AND day = (now() AT TIME ZONE 'utc')::date`,
      [`did:lite:itest-${who}`]
    );
    return rows[0]?.root_posts;
  };
  const cleanup = async () => {
    await db.query(`DELETE FROM lite_gateway.root_queue WHERE pool = $1`, [POOL]);
    await db.query(`DELETE FROM lite_gateway.posts WHERE l1_author = $1`, [GATE]);
    await db.query(`DELETE FROM lite_gateway.gateways WHERE account = $1`, [GATE]);
    await db.query(`DELETE FROM lite_gateway.quota_ledger WHERE did LIKE 'did:lite:itest-q%'`);
    await db.query(`DELETE FROM lite_gateway.identities WHERE did LIKE 'did:lite:itest-q%'`);
  };

  let dropLiteApps: () => Promise<void>;

  beforeAll(async () => {
    db = createDb(url ?? '');
    await cleanup();
    await syncGateways(db, [gate]);
    dropLiteApps = await standInLiteApps(
      db,
      Object.values(users).map((u) => u.name)
    );
    await db.query(
      `INSERT INTO lite_gateway.identities (did, registered_at) VALUES ('did:lite:itest-q1', now()), ('did:lite:itest-q2', now())`
    );
  });
  afterAll(async () => {
    await cleanup();
    await dropLiteApps();
    await db.end();
  });

  let first: RelayQueued;
  let second: RelayQueued;

  it('posts at once while the slot is free, then queues FIFO behind the busy gate', async () => {
    const direct = await rootPost('q1', 'Direct post');
    expect(direct).to.include({ ok: true, l1_author: GATE });
    first = await queued('q1', 'First queued');
    second = await queued('q2', 'Second queued');
    expect(Date.parse(first.due_at) - Date.now()).to.be.within(280_000, 301_000);
    expect(Date.parse(second.due_at) - Date.parse(first.due_at)).to.be.within(299_000, 301_000);
    expect(await queueStatus(deps(), first.queue_id)).to.include({ state: 'queued', position: 1 });
    expect(await queueStatus(deps(), second.queue_id)).to.include({ state: 'queued', position: 2 });
    expect(await rootPostsOf('q1')).to.equal(2);
  });

  it('reserves the freed gate for the oldest entry only, and refuses everyone else its slot', async () => {
    await freeSlot();
    expect(await queueStatus(deps(), second.queue_id)).to.include({ state: 'queued', position: 1 });
    expect(await queueStatus(deps(), first.queue_id)).to.include({ state: 'ready', gate_account: GATE });
    const states = await db.query<{ state: string }>(
      `SELECT state FROM lite_gateway.root_queue WHERE pool = $1 AND state = 'ready'`,
      [POOL]
    );
    expect(states).to.have.length(1);
    const other = await claimGateway(db, GATE, 'root', 300);
    expect(other.claimed).to.equal(false);
    if (!other.claimed) expect(other.availableInS).to.be.within(100, 120);
    expect((await claimGateway(db, GATE, 'root', 300, second.queue_id)).claimed).to.equal(false);
    expect((await nextGateway(db, POOL, 'root', 300))?.availableInS).to.be.within(100, 120);
    // a new post cannot take the reserved slot: it queues behind the waiting entries
    const overtaking = await queued('q2', 'Overtaking');
    expect(await queueStatus(deps(), overtaking.queue_id)).to.include({ state: 'queued', position: 2 });
    await cancelQueued(deps(), overtaking.queue_id);
  });

  it('expires an unused reservation, refunds it and hands the slot to the next entry', async () => {
    await db.query(`UPDATE lite_gateway.root_queue SET ready_until = now() - interval '1 second' WHERE queue_id = $1`, [
      first.queue_id
    ]);
    expect(await queueStatus(deps(), second.queue_id)).to.include({ state: 'ready', gate_account: GATE });
    expect(await queueStatus(deps(), first.queue_id)).to.include({ state: 'expired', reason: 'sign_window_elapsed' });
    expect(await rootPostsOf('q1')).to.equal(1);
    await expect(postQueued(deps(), first.queue_id, {})).rejects.toMatchObject({ code: 'queue_expired' });

    const posted: RelayOk = await postQueued(deps(), second.queue_id, {});
    expect(posted).to.include({ ok: true, l1_author: GATE });
    expect(await queueStatus(deps(), second.queue_id)).to.include({
      state: 'done',
      trx_id: posted.trx_id,
      permlink: posted.permlink
    });
    expect(await findPost(db, GATE, posted.permlink)).to.include({ kind: 'root', did: 'did:lite:itest-q2' });
    expect((await claimGateway(db, GATE, 'root', 300)).claimed).to.equal(false); // the post took the slot
  });

  it('refuses a queued root whose permlink another post took meanwhile, broadcasting nothing', async () => {
    const waiting = await queued('q1', 'Permlink taken while queued');
    await freeSlot();
    const ready = await queueStatus(deps(), waiting.queue_id);
    expect(ready).to.include({ state: 'ready', gate_account: GATE });
    const row = await db.query<{ permlink: string }>(
      `SELECT permlink FROM lite_gateway.root_queue WHERE queue_id = $1`,
      [waiting.queue_id]
    );
    const permlink = row[0]?.permlink ?? '';
    const taker = { l1Author: GATE, permlink, did: 'did:lite:itest-q2', kind: 'root' as const, pool: POOL };
    await bookPost(db, { ...taker, parentAuthor: '', parentPermlink: 'test', attestSigner: 'STM1' });
    await markBroadcast(db, GATE, permlink, 'itest-trx-taker');
    const broadcastBefore = trx;
    await expect(postQueued(deps(), waiting.queue_id, {})).rejects.toMatchObject({ code: 'permlink_taken' });
    expect(trx).to.equal(broadcastBefore);
    expect(await findPost(db, GATE, permlink)).to.include({ did: 'did:lite:itest-q2', trx_id: 'itest-trx-taker' });
    expect(await queueStatus(deps(), waiting.queue_id)).to.include({ state: 'ready' });
    await cancelQueued(deps(), waiting.queue_id);
    expect((await claimGateway(db, GATE, 'root', 300)).claimed).to.equal(true); // the refusal held no slot
  });

  it('cancels from queued and from ready, refunding the quota and releasing the reservation', async () => {
    const waiting = await queued('q1', 'Cancelled while queued');
    expect(await rootPostsOf('q1')).to.equal(2);
    expect(await cancelQueued(deps(), waiting.queue_id)).to.include({ state: 'cancelled', reason: 'cancelled' });
    expect(await rootPostsOf('q1')).to.equal(1);
    await expect(cancelQueued(deps(), waiting.queue_id)).rejects.toMatchObject({ code: 'queue_not_ready' });

    const reserved = await queued('q2', 'Cancelled while ready');
    await freeSlot();
    expect(await queueStatus(deps(), reserved.queue_id)).to.include({ state: 'ready' });
    await cancelQueued(deps(), reserved.queue_id);
    const claim = await claimGateway(db, GATE, 'root', 300);
    expect(claim.claimed).to.equal(true);
    if (claim.claimed) await releaseGateway(db, GATE, 'root', claim.previous);
  });

  it('never queues with depth 0', async () => {
    const before = await db.query(`SELECT 1 FROM lite_gateway.root_queue WHERE pool = $1`, [POOL]);
    await rootPost('q1', 'Takes the slot', { depth: 0 });
    const refused = await rootPost('q1', 'Refused', { depth: 0 }).catch((e: unknown) => e);
    expect(refused).to.be.instanceOf(GatewayError);
    expect(refused).to.include({ code: 'pool_busy' });
    const after = await db.query(`SELECT 1 FROM lite_gateway.root_queue WHERE pool = $1`, [POOL]);
    expect(after).to.have.length(before.length);
  });

  it('prunes finished entries after the retention period', async () => {
    await db.query(
      `UPDATE lite_gateway.root_queue SET updated_at = now() - interval '25 hours' WHERE pool = $1 AND state <> 'queued'`,
      [POOL]
    );
    expect(await pruneEntries(db, 24)).to.be.greaterThan(0);
    const left = await db.query<{ state: string }>(`SELECT state FROM lite_gateway.root_queue WHERE pool = $1`, [POOL]);
    expect(left.map((r) => r.state)).to.not.include.members(['done', 'expired', 'cancelled']);
  });
});

describe.skipIf(!url)('new-post admission (integration)', () => {
  let db: Db;
  const GATE = 'itest-gate-n';
  const POOL = 'itestn';
  const gate = { account: GATE, postingWif: generateKeyPair().wif, pool: POOL };
  const cfg: GatewayConfig = {
    host: '::',
    port: 0,
    publicUrl: '/',
    dbUrl: url ?? '',
    hiveApi: 'https://api.hive.blog',
    chainId: MAINNET_CHAIN_ID,
    apps: { account: 'lite_account', posts: 'lite_posts' },
    gates: [gate],
    maxExpirationMinutes: 60,
    maxBodyBytes: 65536,
    rootIntervalS: 300,
    replyIntervalS: 0,
    claimWaitMs: 0,
    quota: { rootPerDay: 10, repliesPerDay: 60 },
    captcha: { provider: 'none' },
    enableEdits: true,
    rateLimit: { ip: { max: 20, windowMs: 600_000 }, client: { max: 5, windowMs: 600_000 } },
    rootQueue: { depth: 0, maxWaitS: 3600, signWindowS: 120, tickMs: 5000, retentionH: 24 },
    l2: {
      apps: { lite_social: ['follow'] },
      rate: { max: 30, windowMs: 600_000 },
      authorityRate: { max: 10, windowMs: 3_600_000 }
    },
    ...GRADUATION_OFF,
    logLevel: 'silent'
  };
  /** What was broadcast. */
  const broadcast: string[] = [];
  const deps = (captcha = noneCaptcha()): RelayDeps => ({
    cfg,
    db,
    captcha,
    log,
    gates: new Map([[GATE, gate]]),
    broadcaster: {
      bridgedComment: async (_gate, c) => {
        broadcast.push(c.permlink);
        return `itest-trx-n-${broadcast.length}`;
      },
      deleteComment: async () => 'unused',
      tombstoneComment: async () => 'unused',
      relayL2: async () => 'unused'
    }
  });
  const users = {
    n1: { ...createLiteIdentity('itest-n1'), registered: true },
    n2: { ...createLiteIdentity('itest-n2'), registered: true }
  };
  const reply: CommentContent = { parent_author: 'alice', parent_permlink: 'hello', title: '', body: 'hi', tags: [] };
  /** A reply's request attesting `permlink` of the gate for `identity`, as anyone can sign one for its own name. */
  const at = (permlink: string, identity: LiteIdentity, comment = reply) => ({
    attester: identity.name,
    comment,
    attest_tx: buildLiteEditRequest({ identity, l1Author: GATE, permlink, content: comment, chainId: MAINNET_CHAIN_ID })
      .request.attest_tx
  });
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => e
    );
  const repliesOf = async (did: string) =>
    (
      await db.query<{ replies: number }>(
        `SELECT replies FROM lite_gateway.quota_ledger WHERE did = $1 AND day = (now() AT TIME ZONE 'utc')::date`,
        [did]
      )
    )[0]?.replies;
  const cleanup = async () => {
    await db.query(`DELETE FROM lite_gateway.gate_comments WHERE author LIKE 'itest-%'`);
    await db.query(`DELETE FROM lite_gateway.gate_comment_scans WHERE author LIKE 'itest-%'`);
    await db.query(`DELETE FROM lite_gateway.posts WHERE l1_author = $1`, [GATE]);
    await db.query(`DELETE FROM lite_gateway.gateways WHERE account = $1`, [GATE]);
    await db.query(`DELETE FROM lite_gateway.quota_ledger WHERE did LIKE 'did:lite:itest-n%'`);
    await db.query(`DELETE FROM lite_gateway.identities WHERE did LIKE 'did:lite:itest-n%'`);
  };

  let dropLiteApps: () => Promise<void>;
  let standIn = false;

  beforeAll(async () => {
    db = createDb(url ?? '');
    await cleanup();
    await syncGateways(db, [gate]);
    dropLiteApps = await standInLiteApps(
      db,
      Object.values(users).map((u) => u.name)
    );
    standIn = (await db.query(`SELECT 1 FROM lite_account.lite_accounts WHERE name = 'itest-n1'`)).length > 0;
  });
  afterAll(async () => {
    await cleanup();
    if (standIn) {
      // The stand-in HAF's ids start over the next time it is created.
      await db.query(`DELETE FROM lite_gateway.gate_comments WHERE author IN (SELECT name FROM hive.accounts_view)`);
      await db.query(
        `DELETE FROM lite_gateway.gate_comment_scans WHERE author IN (SELECT name FROM hive.accounts_view)`
      );
    }
    await dropLiteApps();
    await db.end();
  });

  let first: RelayOk;
  let firstRequest: RelayNewRequest;

  it("refuses another account's permlink, charging and writing nothing for it", async (ctx) => {
    if (!standIn) ctx.skip();
    const built = buildLiteReplyRequest({
      identity: users.n1,
      gateAccount: GATE,
      chainId: MAINNET_CHAIN_ID,
      comment: reply
    });
    firstRequest = built.request;
    first = await relayNew(deps(), firstRequest, 'reply', '127.0.0.1');
    expect(first).to.include({ ok: true, permlink: built.permlink });
    const stored = await db.query<{ expiration: Date }>(
      `SELECT expiration FROM lite_gateway.relayed_digests WHERE app = 'lite_posts' AND expiration > now()`
    );
    expect(stored.length).to.be.greaterThan(0);

    const taken = await refusal(
      relayNew(deps(), at(first.permlink, users.n2, { ...reply, body: 'mine now' }), 'reply', '127.0.0.1')
    );
    expect(taken).to.be.instanceOf(GatewayError);
    expect(taken).to.include({ code: 'permlink_taken' });
    expect(await repliesOf('did:lite:itest-n2')).to.equal(undefined);
    expect(await db.query(`SELECT 1 FROM lite_gateway.identities WHERE did = 'did:lite:itest-n2'`)).to.have.length(0);
    expect(await findPost(db, GATE, first.permlink)).to.include({ did: 'did:lite:itest-n1', trx_id: first.trx_id });
    expect(broadcast).to.deep.equal([first.permlink]);
  });

  it("refuses the same request again and the owner's new attestation of a live or deleted permlink", async (ctx) => {
    if (!standIn) ctx.skip();
    for (const req of [firstRequest, at(first.permlink, users.n1, { ...reply, body: 'again' })])
      expect(await refusal(relayNew(deps(), req, 'reply', '127.0.0.1'))).to.include({ code: 'permlink_taken' });
    await markDeleted(db, GATE, first.permlink, 'l1_delete');
    for (const who of [users.n1, users.n2])
      expect(await refusal(relayNew(deps(), at(first.permlink, who), 'reply', '127.0.0.1'))).to.include({
        code: 'permlink_taken'
      });
    expect(await repliesOf('did:lite:itest-n1')).to.equal(1);
    expect(broadcast).to.have.length(1);
  });

  it('answers from HAF whether the gate has a comment operation on the permlink', async (ctx) => {
    if (!standIn) ctx.skip();
    await standInOperation(db, 'comment_operation', { author: GATE, permlink: 'itest-haf-root' }, [GATE]);
    await standInOperation(
      db,
      'comment_operation',
      { author: 'alice', permlink: 'itest-haf-reply', parent_author: GATE, parent_permlink: 'itest-haf-root' },
      ['alice', GATE]
    );
    await standInOperation(db, 'vote_operation', { voter: GATE, author: GATE, permlink: 'itest-haf-voted' }, [GATE]);
    expect(await l1CommentOperationExists(db, GATE, 'itest-haf-root')).to.equal(true);
    expect(await l1CommentOperationExists(db, 'alice', 'itest-haf-reply')).to.equal(true);
    // A reply to the gate and a vote are in the gate's account operations, but not its comments.
    expect(await l1CommentOperationExists(db, GATE, 'itest-haf-reply')).to.equal(false);
    expect(await l1CommentOperationExists(db, GATE, 'itest-haf-voted')).to.equal(false);
    expect(await l1CommentOperationExists(db, GATE, 'itest-haf-absent')).to.equal(false);
    expect(await l1CommentOperationExists(db, 'itest-no-such-account', 'itest-haf-root')).to.equal(false);
  });

  it('counts a reversible comment until a fork drops it, and keeps the irreversible ones it read', async (ctx) => {
    if (!standIn) ctx.skip();
    const author = 'itest-fork';
    const forget = async (id: number) => {
      await db.query(`DELETE FROM hive.account_operations_view WHERE operation_id = $1`, [id]);
      await db.query(`DELETE FROM hive.operations_view WHERE id = $1`, [id]);
    };
    const settled = await standInOperation(db, 'comment_operation', { author, permlink: 'itest-settled' }, [author]);
    const reversible = STAND_IN_IRREVERSIBLE + 1;
    const dropped = await standInOperation(
      db,
      'comment_operation',
      { author, permlink: 'itest-dropped' },
      [author],
      reversible
    );
    expect(await l1CommentOperationExists(db, author, 'itest-settled')).to.equal(true);
    expect(await l1CommentOperationExists(db, author, 'itest-dropped')).to.equal(true);

    // The fork drops the reversible comment and gives its sequence number to another one.
    await forget(dropped);
    await standInOperation(db, 'comment_operation', { author, permlink: 'itest-refork' }, [author], reversible);
    expect(await l1CommentOperationExists(db, author, 'itest-dropped')).to.equal(false);
    expect(await l1CommentOperationExists(db, author, 'itest-refork')).to.equal(true);

    // Irreversible comments are answered from the gateway's copy, not read from HAF again.
    await forget(settled);
    expect(await l1CommentOperationExists(db, author, 'itest-settled')).to.equal(true);
  });

  it('checks a free permlink of a gate with 50k comment operations in under 50 ms, reading no body of its history', async (ctx) => {
    if (!standIn) ctx.skip();
    const author = 'itest-busy-gate';
    const history = 50_000;
    await db.query(`INSERT INTO hive.accounts_view (name) VALUES ($1)`, [author]);
    await db.query(
      `WITH a AS (SELECT id FROM hive.accounts_view WHERE name = $1),
            o AS (INSERT INTO hive.operations_view (block_num, op_type_id, body_value)
                  SELECT $3, 1, jsonb_build_object('author', $1::text, 'permlink', 'itest-busy-' || g)
                    FROM generate_series(1, $2::int) g RETURNING id)
       INSERT INTO hive.account_operations_view
       SELECT a.id, row_number() OVER (ORDER BY o.id) - 1, o.id, 1, $3 FROM o, a`,
      [author, history, STAND_IN_IRREVERSIBLE]
    );
    await db.query(`ANALYZE hive.operations_view, hive.account_operations_view`);
    // The first check of an author reads its whole history once.
    expect(await l1CommentOperationExists(db, author, 'itest-busy-777')).to.equal(true);

    const started = performance.now();
    expect(await l1CommentOperationExists(db, author, 'itest-busy-free')).to.equal(false);
    const elapsedMs = performance.now() - started;
    expect(await l1CommentOperationExists(db, author, `itest-busy-${history}`)).to.equal(true);

    const sent: { text: string; params?: unknown[] }[] = [];
    const recording: Queryable = {
      query: (text, params) => {
        sent.push({ text, params });
        return db.query(text, params);
      }
    };
    await l1CommentOperationExists(recording, author, 'itest-busy-free');
    const query = sent.find((q) => q.text.includes('hive.account_operations_view'));
    const text = await db.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${query?.text}`, query?.params);
    process.stdout.write(
      `free permlink check of a ${history}-comment gate: ${elapsedMs.toFixed(1)} ms\n` +
        `${text.map((r) => r['QUERY PLAN']).join('\n')}\n`
    );
    type PlanNode = { 'Relation Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; Plans?: PlanNode[] };
    const [explained] = await db.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${query?.text}`,
      query?.params
    );
    const bodiesRead = (node: PlanNode): number =>
      (node['Relation Name'] === 'operations_view' ? (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 0) : 0) +
      (node.Plans ?? []).reduce((sum, child) => sum + bodiesRead(child), 0);
    expect(bodiesRead(explained?.['QUERY PLAN'][0].Plan ?? {})).to.equal(0);
    expect(elapsedMs).to.be.lessThan(50);
  });

  it('refuses a gate comment the gateway never booked: indexed by lite_posts, or only in HAF', async (ctx) => {
    if (!standIn) ctx.skip();
    await standInOperation(db, 'comment_operation', { author: GATE, permlink: 'itest-on-haf' }, [GATE]);
    await db.query(`INSERT INTO lite_posts.bridge_posts VALUES ($1, 'itest-indexed')`, [GATE]);
    for (const permlink of ['itest-on-haf', 'itest-indexed'])
      expect(await refusal(relayNew(deps(), at(permlink, users.n1), 'reply', '127.0.0.1'))).to.include({
        code: 'permlink_taken'
      });
    expect(broadcast).to.have.length(1);
  });

  it('broadcasts one of two concurrent new posts for one free permlink; the other is refunded', async (ctx) => {
    if (!standIn) ctx.skip();
    const permlink = 'itest-race';
    const raced: string[] = [];
    // Both requests pass admission (the HAF lookup) before either takes the slot.
    let arrived = 0;
    let bothAdmitted: () => void = () => undefined;
    const admittedTogether = new Promise<void>((resolve) => (bothAdmitted = resolve));
    const racingDb: Db = {
      query: async <R extends QueryResultRow>(text: string, params?: unknown[]): Promise<R[]> => {
        if (text.includes('hive.account_operations_view')) {
          if ((arrived += 1) === 2) bothAdmitted();
          await admittedTogether;
        }
        return db.query<R>(text, params);
      },
      withTransaction: (fn) => db.withTransaction(fn),
      end: async () => undefined
    };
    const racing: RelayDeps = {
      ...deps(),
      db: racingDb,
      broadcaster: {
        ...deps().broadcaster,
        bridgedComment: async (_gate, c) => {
          raced.push(c.attester);
          return `itest-trx-race-${c.attester}`;
        }
      }
    };
    const requests = [
      at(permlink, users.n1, { ...reply, body: 'n1' }),
      at(permlink, users.n2, { ...reply, body: 'n2' })
    ];
    const repliesBefore = [await repliesOf('did:lite:itest-n1'), await repliesOf('did:lite:itest-n2')];
    const outcomes = await Promise.all(requests.map((req) => refusal(relayNew(racing, req, 'reply', '127.0.0.1'))));

    expect(raced).to.have.length(1);
    const winner = raced[0] === users.n1.name ? 0 : 1;
    const loser = 1 - winner;
    expect(outcomes[winner]).to.equal(undefined);
    expect(outcomes[loser]).to.be.instanceOf(GatewayError);
    expect(outcomes[loser]).to.include({ code: 'permlink_taken' });
    expect(await findPost(db, GATE, permlink)).to.include({
      did: `did:lite:${raced[0]}`,
      trx_id: `itest-trx-race-${raced[0]}`
    });
    const dids = ['did:lite:itest-n1', 'did:lite:itest-n2'];
    expect(await repliesOf(dids[winner] ?? '')).to.equal((repliesBefore[winner] ?? 0) + 1);
    expect(await repliesOf(dids[loser] ?? '')).to.equal(repliesBefore[loser] ?? 0);
    const digests = requests.map((req) => relayedDigest(req.attest_tx, MAINNET_CHAIN_ID).digest);
    expect(await findRelayed(db, digests)).to.deep.equal([digests[winner]]);
  });

  it('writes no identity row for a first post refused its CAPTCHA', async (ctx) => {
    if (!standIn) ctx.skip();
    const captcha = { provider: 'turnstile', required: true, verify: async () => false };
    const newcomer = createLiteIdentity('itest-n3');
    const req = buildLiteReplyRequest({
      identity: newcomer,
      gateAccount: GATE,
      chainId: MAINNET_CHAIN_ID,
      comment: reply
    });
    expect(await refusal(relayNew(deps(captcha), req.request, 'reply', '127.0.0.1'))).to.include({
      code: 'captcha_required'
    });
    expect(await db.query(`SELECT 1 FROM lite_gateway.identities WHERE did = 'did:lite:itest-n3'`)).to.have.length(0);
    expect(await repliesOf('did:lite:itest-n3')).to.equal(undefined);
  });
});

describe.skipIf(!url)('pool readiness (integration)', () => {
  let db: Db;
  const POOL = 'itesth';
  const EMPTY = 'itesth-empty';
  const gates = [
    { account: 'itest-gate-h1', postingWif: 'x', pool: POOL },
    { account: 'itest-gate-h2', postingWif: 'x', pool: POOL }
  ];
  const cfg = (rootQueue: Partial<GatewayConfig['rootQueue']> = {}): GatewayConfig => ({
    host: '::',
    port: 0,
    publicUrl: '/',
    dbUrl: url ?? '',
    hiveApi: 'https://api.hive.blog',
    chainId: MAINNET_CHAIN_ID,
    apps: { account: 'lite_account', posts: 'lite_posts' },
    gates: [...gates, { account: 'itest-gate-h0', postingWif: 'x', pool: EMPTY }],
    maxExpirationMinutes: 60,
    maxBodyBytes: 65536,
    rootIntervalS: 300,
    replyIntervalS: 3,
    claimWaitMs: 0,
    quota: { rootPerDay: 10, repliesPerDay: 60 },
    captcha: { provider: 'none' },
    enableEdits: true,
    rateLimit: { ip: { max: 20, windowMs: 600_000 }, client: { max: 5, windowMs: 600_000 } },
    rootQueue: { depth: 50, maxWaitS: 3600, signWindowS: 120, tickMs: 5000, retentionH: 24, ...rootQueue },
    l2: {
      apps: { lite_social: ['follow'] },
      rate: { max: 30, windowMs: 600_000 },
      authorityRate: { max: 10, windowMs: 3_600_000 }
    },
    ...GRADUATION_OFF,
    logLevel: 'silent'
  });
  const seed = async (sql: string, params: unknown[] = []) => {
    await db.query(sql, params);
  };
  const enqueue = (state: 'queued' | 'ready', gate?: string, readyForS = 60) =>
    seed(
      `INSERT INTO lite_gateway.root_queue (did, pool, request, permlink, content_hash, due_at, state, gate_account, ready_at, ready_until)
       VALUES ('did:lite:itest-h', $1, '{}', 'p', '\\x00', now(), $2, $3,
               CASE WHEN $2 = 'ready' THEN now() END, CASE WHEN $2 = 'ready' THEN now() + make_interval(secs => $4) END)`,
      [POOL, state, gate ?? null, readyForS]
    );
  const cleanup = async () => {
    await seed(`DELETE FROM lite_gateway.root_queue WHERE pool = $1`, [POOL]);
    await seed(`DELETE FROM lite_gateway.gateways WHERE account LIKE 'itest-gate-h%'`);
  };

  beforeAll(async () => {
    db = createDb(url ?? '');
    await cleanup();
  });
  beforeEach(async () => {
    await cleanup();
    // the empty pool's account is configured but has no row: its pool offers no gate
    await syncGateways(db, gates);
  });
  afterAll(async () => {
    await cleanup();
    await db.end();
  });

  it('is ready for both kinds while a gate is free', async () => {
    const pools = await readiness(db, cfg());
    expect(pools[POOL]).to.deep.equal({
      reply: { ready: true, available_in_s: 0 },
      root: { ready: true, available_in_s: 0, queue_len: 0, queue_depth: 50, can_queue: true, queue_wait_s: 0 }
    });
  });

  it('offers nothing when every gate is closed to new posts, nor in a pool without gates', async () => {
    await seed(`UPDATE lite_gateway.gateways SET accepts_new = FALSE WHERE pool = $1`, [POOL]);
    const pools = await readiness(db, cfg());
    for (const pool of [POOL, EMPTY]) {
      expect(pools[pool]).to.deep.equal({
        reply: { ready: false, available_in_s: null },
        root: {
          ready: false,
          available_in_s: null,
          queue_len: 0,
          queue_depth: 50,
          can_queue: false,
          queue_wait_s: null
        }
      });
    }
  });

  it('waits out the interval of the gate that frees soonest, and the queue takes the post meanwhile', async () => {
    await seed(`UPDATE lite_gateway.gateways SET last_root_post_at = now() - interval '100 seconds', last_reply_at = now()
                 WHERE account = 'itest-gate-h1'`);
    await seed(`UPDATE lite_gateway.gateways SET accepts_new = FALSE WHERE account = 'itest-gate-h2'`);
    const pool = (await readiness(db, cfg()))[POOL];
    expect(pool?.reply.ready).to.equal(false);
    expect(pool?.reply.available_in_s).to.be.within(1, 3);
    expect(pool?.root).to.include({ ready: false, can_queue: true, queue_len: 0 });
    expect(pool?.root.available_in_s).to.be.within(195, 200);
    expect(pool?.root.queue_wait_s).to.be.within(195, 200);
  });

  it('does not offer a root slot the queue has reserved, nor one a queued entry is owed', async () => {
    await seed(`UPDATE lite_gateway.gateways SET accepts_new = FALSE WHERE account = 'itest-gate-h2'`);
    await enqueue('ready', 'itest-gate-h1', 60);
    const reserved = (await readiness(db, cfg()))[POOL];
    expect(reserved?.reply).to.deep.equal({ ready: true, available_in_s: 0 });
    expect(reserved?.root).to.include({ ready: false, queue_len: 1 });
    expect(reserved?.root.available_in_s).to.be.within(55, 60);

    await seed(`DELETE FROM lite_gateway.root_queue WHERE pool = $1`, [POOL]);
    await enqueue('queued');
    expect((await readiness(db, cfg()))[POOL]?.root).to.include({ ready: false, available_in_s: 0, queue_len: 1 });
  });

  it('cannot queue once the queue is at its depth, or when the queue is off', async () => {
    await seed(`UPDATE lite_gateway.gateways SET last_root_post_at = now() WHERE pool = $1`, [POOL]);
    await enqueue('queued');
    await enqueue('queued');
    const full = (await readiness(db, cfg({ depth: 2 })))[POOL]?.root;
    expect(full).to.include({ ready: false, queue_len: 2, queue_depth: 2, can_queue: false, queue_wait_s: null });
    expect((await readiness(db, cfg({ depth: 3 })))[POOL]?.root).to.include({ can_queue: true });
    expect((await readiness(db, cfg({ depth: 3, maxWaitS: 60 })))[POOL]?.root).to.include({ can_queue: false });
    expect((await readiness(db, cfg({ depth: 0 })))[POOL]?.root).to.include({ can_queue: false, queue_depth: 0 });
  });
});
