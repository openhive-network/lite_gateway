import { contentHash, type LiteQueueEntry } from '@hiveio/lite-account';
import type { GatewayConfig } from '../config';
import type { Queryable } from '../db/client';
import { claimGateway, listGateways, type Claim } from '../db/gateways';
import { refundQuota } from '../db/identities';
import {
  cancelEntry,
  countEntries,
  expireEntries,
  findEntry,
  insertEntry,
  lockPool,
  markDone,
  pruneEntries,
  refreshDueAt,
  reserveFreeGates,
  type EndedEntry,
  type QueueRow
} from '../db/root-queue';
import type { RelayedDigest } from '../db/relayed-digests';
import { fail } from '../errors';
import { relayNewRequestSchema, type RelayNewRequest } from '../schema';
import { recordRelayed, relayedDigest, releaseDigests, requireNotRelayed } from './replay';
import {
  admitNew,
  admitPost,
  broadcastNew,
  chargeNew,
  recordNew,
  refundNew,
  relayClaimed,
  relayNew,
  requireCaptcha,
  requirePolicy,
  type AdmittedNew,
  type RelayDeps,
  type RelayOk
} from './service';
import { signedGateAccount } from './validate';

/**
 * The root-post queue (implementation plan §1.2, "re-sign at dequeue"). A root post whose
 * gate slot is taken waits in its pool's FIFO queue; when a gate of the pool frees, the head
 * entry gets a reservation of it for the sign window, and the client re-signs its attestation
 * for that gate and posts (or posts nothing, if its original attestation still fits). The
 * scheduling pass runs lazily on every queue request and from a timer.
 */

/** HTTP 202: the post is queued; `queue_id` is the client's ticket. */
export type RelayQueued = {
  ok: false;
  code: 'queued';
  message: string;
  queue_id: string;
  due_at: string;
  retry_after_s: number;
};

/** A stored attestation is reused for the reserved gate only with this much validity left. */
const REUSE_MARGIN_MS = 30_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A gate's root-slot history, as far as the estimate needs it. */
export type SlotSource = { lastRootPostAt: Date | null; reservedUntil: Date | null };

/**
 * When the entry at `position` (1-based, among the pool's queued entries) can expect a gate:
 * every gate yields root slots every `intervalS` from its last root post (from the end of
 * its active reservation, if any), never earlier than now; the merged slots' position-th.
 * An estimate for the client only: the queue is served FIFO, not by due time.
 */
export function estimateDueAt(
  gates: readonly SlotSource[],
  position: number,
  intervalS: number,
  nowMs: number
): Date | undefined {
  if (gates.length === 0 || position < 1) return undefined;
  const step = intervalS * 1000;
  const slots: number[] = [];
  for (const g of gates) {
    const base = g.reservedUntil ?? g.lastRootPostAt;
    const first = base ? Math.max(nowMs, base.getTime() + step) : nowMs;
    for (let k = 0; k < position; k += 1) slots.push(first + k * step);
  }
  slots.sort((a, b) => a - b);
  const slot = slots[position - 1];
  return slot === undefined ? undefined : new Date(slot);
}

async function estimateFor(db: Queryable, cfg: GatewayConfig, pool: string, position: number) {
  const gates = (await listGateways(db))
    .filter((g) => g.pool === pool && g.enabled && g.accepts_new)
    .map((g) => ({ lastRootPostAt: g.last_root_post_at, reservedUntil: g.reserved_until }));
  return estimateDueAt(gates, position, cfg.rootIntervalS, Date.now());
}

/**
 * When a new entry of the pool's queue would be due, if the queue takes one now: its depth
 * (`counts.active`) is below the configured depth and the estimated wait within max_wait_s.
 */
export async function admissibleDueAt(
  db: Queryable,
  cfg: GatewayConfig,
  pool: string,
  counts: { active: number; queued: number }
): Promise<Date | undefined> {
  if (counts.active >= cfg.rootQueue.depth) return undefined;
  const dueAt = await estimateFor(db, cfg, pool, counts.queued + 1);
  if (!dueAt || dueAt.getTime() - Date.now() > cfg.rootQueue.maxWaitS * 1000) return undefined;
  return dueAt;
}

function secondsUntil(at: Date, nowMs = Date.now()): number {
  return Math.max(1, Math.ceil((at.getTime() - nowMs) / 1000));
}

/** The replay-store key of a queued request's attestation, recorded when it was queued. */
function queuedDigest(request: unknown, chainId: string): RelayedDigest {
  return relayedDigest(relayNewRequestSchema.parse(request).attest_tx, chainId);
}

/** Give back the charge of an entry that ended without a post: its quota and its attestation's digest. */
async function refundEntry(tx: Queryable, chainId: string, entry: EndedEntry): Promise<void> {
  await refundQuota(tx, entry.did, 'root');
  await releaseDigests(tx, [queuedDigest(entry.request, chainId)]);
}

/**
 * One scheduling pass over a pool: expire entries whose reservation or wait ran out (their
 * charge refunded), then reserve every free gate for the oldest queued entries.
 */
async function schedulePool(deps: RelayDeps, pool: string): Promise<void> {
  const { cfg } = deps;
  const expired = await deps.db.withTransaction(async (tx) => {
    await lockPool(tx, pool);
    const entries = await expireEntries(tx, pool, cfg.rootQueue.maxWaitS);
    for (const entry of entries) await refundEntry(tx, cfg.chainId, entry);
    await reserveFreeGates(tx, pool, cfg.rootIntervalS, cfg.rootQueue.signWindowS);
    return entries.length;
  });
  if (expired > 0) deps.log.info({ pool, expired }, 'root queue entries expired');
}

/** The queued form of a request: what the client signed, without its one-time CAPTCHA token. */
function storedRequest(req: RelayNewRequest): RelayNewRequest {
  const { captcha_token: _token, ...stored } = req;
  return stored;
}

/** Queue an admitted root post if the pool's queue has room and the wait is acceptable. */
async function enqueue(deps: RelayDeps, a: AdmittedNew, req: RelayNewRequest): Promise<RelayQueued | undefined> {
  const { cfg } = deps;
  const pool = a.gate.pool;
  const entry = await deps.db.withTransaction(async (tx) => {
    await lockPool(tx, pool);
    const dueAt = await admissibleDueAt(tx, cfg, pool, await countEntries(tx, pool));
    if (!dueAt) return undefined;
    const queueId = await insertEntry(tx, {
      did: a.did,
      pool,
      request: storedRequest(req),
      permlink: a.permlink,
      contentHash: contentHash(req.comment, cfg.chainId),
      dueAt
    });
    return { queueId, dueAt };
  });
  if (!entry) return undefined;
  // Another gate of the pool may be free right now: reserve it for this entry at once.
  await schedulePool(deps, pool);
  deps.log.info({ queueId: entry.queueId, did: a.did, pool, dueAt: entry.dueAt }, 'root post queued');
  return {
    ok: false,
    code: 'queued',
    message: `${a.gate.account} posted a root too recently; the post is queued (poll GET /queue/${entry.queueId})`,
    queue_id: entry.queueId,
    due_at: entry.dueAt.toISOString(),
    retry_after_s: secondsUntil(entry.dueAt)
  };
}

/**
 * A root post (POST /post): relayed at once when its gate's root slot is free; queued when
 * it is taken (keeping its charge -- quota and attestation digest -- until it is posted,
 * cancelled or expires); pool_busy when the queue is full, the wait too long, or the queue is
 * off (LITE_GATEWAY_ROOT_QUEUE_DEPTH=0). Admitted and charged as relayNew admits and charges.
 */
export async function relayRootPost(deps: RelayDeps, req: RelayNewRequest, ip: string): Promise<RelayOk | RelayQueued> {
  if (deps.cfg.rootQueue.depth === 0) return relayNew(deps, req, 'root', ip);
  const admitted = await admitNew(deps, req, 'root');
  await requireCaptcha(deps, req, ip);
  await requirePolicy(deps, req, admitted);
  await chargeNew(deps, admitted);
  let claim: Claim;
  let queued: RelayQueued | undefined;
  try {
    // Gates that freed go to the queue first, so a new post cannot overtake waiting ones.
    await schedulePool(deps, admitted.gate.pool);
    claim = await claimGateway(deps.db, admitted.gate.account, 'root', deps.cfg.rootIntervalS);
    if (!claim.claimed) queued = await enqueue(deps, admitted, req);
  } catch (error) {
    await refundNew(deps, admitted);
    throw error;
  }
  if (claim.claimed) return relayClaimed(deps, admitted, req, claim.previous);
  if (queued) return queued;
  await refundNew(deps, admitted);
  return fail('pool_busy', `${admitted.gate.account} posted a root too recently`, claim.availableInS);
}

/** The entry, after a scheduling pass over its pool if it is still waiting. */
async function currentEntry(deps: RelayDeps, queueId: string): Promise<QueueRow> {
  const found = UUID.test(queueId) ? await findEntry(deps.db, queueId) : undefined;
  if (!found) return fail('not_found', 'no queued root post with that id');
  if (found.state !== 'queued' && found.state !== 'ready') return found;
  await schedulePool(deps, found.pool);
  return (await findEntry(deps.db, queueId)) ?? found;
}

function present<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`root_queue row without ${what}`);
  return value;
}

/** The client's view of an entry; a queued entry's due time is re-estimated (and stored). */
async function entryView(deps: RelayDeps, row: QueueRow): Promise<LiteQueueEntry> {
  const id = row.queue_id;
  switch (row.state) {
    case 'queued': {
      const position = present(row.position, 'position');
      const dueAt = (await estimateFor(deps.db, deps.cfg, row.pool, position)) ?? row.due_at;
      await refreshDueAt(deps.db, row.queue_id, dueAt);
      return {
        ok: true,
        id,
        state: 'queued',
        due_at: dueAt.toISOString(),
        position,
        retry_after_s: secondsUntil(dueAt)
      };
    }
    case 'ready':
      return {
        ok: true,
        id,
        state: 'ready',
        due_at: row.due_at.toISOString(),
        gate_account: present(row.gate_account, 'gate_account'),
        ready_until: present(row.ready_until, 'ready_until').toISOString()
      };
    case 'done':
      return {
        ok: true,
        id,
        state: 'done',
        due_at: row.due_at.toISOString(),
        trx_id: present(row.trx_id, 'trx_id'),
        l1_author: present(row.gate_account, 'gate_account'),
        permlink: row.permlink
      };
    case 'expired':
    case 'cancelled':
      return {
        ok: true,
        id,
        state: row.state,
        due_at: row.due_at.toISOString(),
        reason: present(row.reason, 'reason')
      };
  }
}

/** GET /queue/:id */
export async function queueStatus(deps: RelayDeps, queueId: string): Promise<LiteQueueEntry> {
  return entryView(deps, await currentEntry(deps, queueId));
}

function isEmptyBody(body: unknown): boolean {
  return body === undefined || body === null || (typeof body === 'object' && Object.keys(body).length === 0);
}

/** The stored attestation can go out for `gate` if it names that gate and stays valid long enough. */
function attestationFits(req: RelayNewRequest, gate: string, nowMs: number): boolean {
  const expiresMs = Date.parse(`${req.attest_tx.expiration}Z`);
  return signedGateAccount(req.attest_tx) === gate && expiresMs - nowMs > REUSE_MARGIN_MS;
}

/**
 * The request to post for a dequeue (POST /queue/:id/post with `body`): the entry must be
 * `ready` inside its window; an empty body reuses the stored request when its attestation
 * fits the reserved gate (else queue_resign_required); a re-signed request must be for the
 * reserved gate, by the same attester, over the same content.
 */
export function dequeueRequest(row: QueueRow, body: unknown, chainId: string, nowMs: number): RelayNewRequest {
  if (row.state === 'expired') fail('queue_expired', `the queued post expired (${row.reason ?? 'expired'})`);
  if (row.state !== 'ready') fail('queue_not_ready', `the queued post is ${row.state}`);
  const gate = present(row.gate_account, 'gate_account');
  if (present(row.ready_until, 'ready_until').getTime() <= nowMs)
    fail('queue_expired', 'the queued post expired (sign_window_elapsed)');
  const stored = relayNewRequestSchema.parse(row.request);
  if (isEmptyBody(body)) {
    if (!attestationFits(stored, gate, nowMs))
      fail('queue_resign_required', `sign attest_post for ${gate} and post the request again`);
    return stored;
  }
  const parsed = relayNewRequestSchema.safeParse(body);
  if (!parsed.success) return fail('invalid_request', parsed.error.issues[0]?.message ?? 'invalid request');
  const req = parsed.data;
  if (req.attester !== stored.attester) fail('invalid_request', "attester must be the queued post's attester");
  if (contentHash(req.comment, chainId) !== row.content_hash)
    fail('invalid_request', 'comment must be exactly the queued content');
  if (signedGateAccount(req.attest_tx) !== gate)
    fail('invalid_request', `attest_post.l1_author must be the reserved gate ${gate}`);
  return req;
}

/**
 * POST /queue/:id/post: the normal root path through the reserved gate, its permlink checked
 * again (another post may have taken it meanwhile) and booked once the slot is held. The queued attestation was recorded as
 * relayed when it was queued; a re-signed one is recorded now and given back when it does not
 * go out. A failed broadcast gives the slot back and leaves the entry ready until its window
 * ends, so the client may retry; its quota stays counted until then.
 */
export async function postQueued(deps: RelayDeps, queueId: string, body: unknown): Promise<RelayOk> {
  const row = await currentEntry(deps, queueId);
  const req = dequeueRequest(row, body, deps.cfg.chainId, Date.now());
  const admitted = await admitPost(deps, req, 'root');
  const resigned =
    admitted.digest.digest === queuedDigest(row.request, deps.cfg.chainId).digest ? [] : [admitted.digest];
  await requireNotRelayed(deps.db, resigned);
  await requirePolicy(deps, req, admitted);
  await deps.db.withTransaction((tx) => recordRelayed(tx, resigned));
  let trxId: string;
  try {
    const claim = await claimGateway(deps.db, admitted.gate.account, 'root', deps.cfg.rootIntervalS, queueId);
    if (!claim.claimed) fail('pool_busy', `${admitted.gate.account} posted a root too recently`, claim.availableInS);
    trxId = await broadcastNew(deps, admitted, req, claim.previous);
  } catch (error) {
    await releaseDigests(deps.db, resigned);
    throw error;
  }
  const ok = await recordNew(deps, admitted, req, trxId);
  const left = await markDone(deps.db, queueId, trxId, ok.permlink);
  if (left !== 'ready')
    deps.log.warn({ queueId, left, trxId }, 'queued root post broadcast after its entry ended; its quota was refunded');
  return ok;
}

/** DELETE /queue/:id: cancel a queued or ready entry, refund its charge and hand a reserved gate on. */
export async function cancelQueued(deps: RelayDeps, queueId: string): Promise<LiteQueueEntry> {
  const row = await currentEntry(deps, queueId);
  const cancelled = await deps.db.withTransaction(async (tx) => {
    const entry = await cancelEntry(tx, queueId);
    if (entry) await refundEntry(tx, deps.cfg.chainId, entry);
    return entry !== undefined;
  });
  if (!cancelled)
    fail('queue_not_ready', `the queued post is ${(await findEntry(deps.db, queueId))?.state ?? row.state}`);
  await schedulePool(deps, row.pool);
  return queueStatus(deps, queueId);
}

/**
 * The background scheduler: every tick, a scheduling pass over each configured pool (so
 * entries turn ready and expire with nobody polling) and pruning of finished entries.
 * Returns a stop function.
 */
export function startRootQueue(deps: RelayDeps): () => void {
  const pools = [...new Set(deps.cfg.gates.map((g) => g.pool))];
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      for (const pool of pools) await schedulePool(deps, pool);
      await pruneEntries(deps.db, deps.cfg.rootQueue.retentionH);
    } catch (error) {
      // The next tick (and every queue request) runs the same pass again.
      deps.log.warn({ err: error }, 'root queue tick failed');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), deps.cfg.rootQueue.tickMs);
  return () => clearInterval(timer);
}
