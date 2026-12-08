import type { GateKey } from '../config';
import { nextGateway, releaseGateway } from '../db/gateways';
import { completeL2Relay, dropL2Relay, takeL2RelaySlot, type L2RelayBudget } from '../db/l2-relays';
import { fail, GatewayError, shortErrorMessage } from '../errors';
import type { L2RelayRequest } from '../schema';
import { requireSignerAuthority } from './authority';
import { failReplayed, releaseDigests, requireNotRelayed } from './replay';
import { claimWithWait, requireNotBanned, type RelayDeps } from './service';
import { validateL2Relay } from './validate';

export type L2Relayed = { ok: true; trx_id: string; gate: string; app: string };

/** The pool relayed L2 transactions go out through (the pool /info's gate_account is from). */
const L2_POOL = 'default';

/** The pool's next gate, its reply slot claimed (waiting briefly, as a reply does). */
async function claimL2Gate(deps: RelayDeps): Promise<{ gate: GateKey; previous: Date | null }> {
  const next = await nextGateway(deps.db, L2_POOL, 'reply', deps.cfg.replyIntervalS);
  const gate = next ? deps.gates.get(next.account) : undefined;
  if (!gate) fail('pool_busy', `no gate account of pool ${L2_POOL} accepts new posts`);
  return { gate, previous: await claimWithWait(deps, gate.account, 'reply') };
}

/**
 * Broadcast `raw` as ONE custom_json `app` through the default pool's next gate, its reply slot
 * claimed (hived's per-author custom_json budget is shared with replies and their
 * attestations). Throws the GatewayError of a busy pool, or the broadcast's own error after
 * giving the slot back.
 */
export async function broadcastL2(
  deps: RelayDeps,
  app: string,
  raw: Record<string, unknown>
): Promise<{ gate: GateKey; trxId: string }> {
  const { gate, previous } = await claimL2Gate(deps);
  try {
    return { gate, trxId: await deps.broadcaster.relayL2(gate, app, JSON.stringify(raw)) };
  } catch (error) {
    await releaseGateway(deps.db, gate.account, 'reply', previous);
    throw error;
  }
}

/**
 * Relay a lite-signed L2 transaction: validated, its signers checked against the actor's
 * authorities and the replay store (a transaction is relayed once: replayed) before anything
 * is spent, counted against the actor's window (authority edits have their own) together with
 * its digest, then broadcast through a gate (broadcastL2). `raw` is the transaction as received;
 * its JSON text is the custom_json `json`, and the signatures cover the JCS form of that same
 * value, which is what the L2 apps recompute.
 */
export async function relayL2(deps: RelayDeps, req: L2RelayRequest, raw: Record<string, unknown>): Promise<L2Relayed> {
  const { cfg, db } = deps;
  const app = req.tx.app;
  const v = validateL2Relay(req.tx, raw, cfg);
  await requireSignerAuthority(deps, v);
  const digest = { digest: v.digest, app, expiration: req.tx.expiration };
  await requireNotRelayed(db, [digest]);
  await requireNotBanned(deps, v.did);

  const budget: L2RelayBudget = v.authorityRoles.length > 0 ? 'authority' : 'l2';
  const limit = budget === 'authority' ? cfg.l2.authorityRate : cfg.l2.rate;
  const slot = await takeL2RelaySlot(db, v.did, budget, app, v.methods, limit, digest);
  if (!slot.taken) {
    if (slot.refusal === 'replayed') failReplayed();
    const what = budget === 'authority' ? 'authority edits' : 'relays';
    fail('rate_limited', `at most ${limit.max} ${what} per ${limit.windowMs / 1000} s`, slot.retryAfterS);
  }
  let relayed: { gate: GateKey; trxId: string };
  try {
    relayed = await broadcastL2(deps, app, raw);
  } catch (error) {
    await dropL2Relay(db, slot.id);
    await releaseDigests(db, [digest]);
    if (error instanceof GatewayError) throw error;
    deps.log.error({ err: error, did: v.did, app }, 'L2 relay broadcast failed');
    const message = error instanceof Error ? error.message : 'broadcast failed';
    throw new GatewayError('broadcast_failed', shortErrorMessage(message));
  }
  const { gate, trxId } = relayed;
  await completeL2Relay(db, slot.id, gate.account, trxId);
  deps.log.info({ trxId, did: v.did, gate: gate.account, app, methods: v.methods }, 'L2 transaction relayed');
  return { ok: true, trx_id: trxId, gate: gate.account, app };
}
