import { decodePublicKey } from '@hiveio/lite-account';
import type { GateKey } from '../config';
import { nextGateway, releaseGateway } from '../db/gateways';
import { liteAuthority } from '../db/haf';
import { completeL2Relay, dropL2Relay, takeL2RelaySlot } from '../db/l2-relays';
import { fail, GatewayError, shortErrorMessage } from '../errors';
import type { L2RelayRequest } from '../schema';
import { claimWithWait, requireNotBanned, type RelayDeps } from './service';
import { validateL2Relay } from './validate';

export type L2Relayed = { ok: true; trx_id: string; gate: string; app: string };

/** The pool relayed L2 transactions go out through (the pool /info's gate_account is from). */
const L2_POOL = 'default';

function sameKey(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * The signer keys must satisfy the lite account's current posting authority as lite_account
 * has indexed it: direct key members only, so an authority met only through account members
 * is refused, and so is an account whose registration is not indexed yet.
 */
async function requirePostingAuthority(deps: RelayDeps, name: string, signers: string[]): Promise<void> {
  const authority = await liteAuthority(deps.db, name, 'posting');
  if (!authority) fail('auth_failed', `lite account ${name} has no posting authority on record`);
  const keys = signers.map((s) => decodePublicKey(s));
  const weight = authority.keys
    .filter((k) => keys.some((key) => sameKey(key, k.publicKey)))
    .reduce((sum, k) => sum + k.weight, 0);
  if (weight < authority.threshold) fail('auth_failed', `the signatures do not satisfy ${name}'s posting authority`);
}

/** The pool's next gate, its reply slot claimed (waiting briefly, as a reply does). */
async function claimL2Gate(deps: RelayDeps): Promise<{ gate: GateKey; previous: Date | null }> {
  const next = await nextGateway(deps.db, L2_POOL, 'reply', deps.cfg.replyIntervalS);
  const gate = next ? deps.gates.get(next.account) : undefined;
  if (!gate) fail('pool_busy', `no gate account of pool ${L2_POOL} accepts new posts`);
  return { gate, previous: await claimWithWait(deps, gate.account, 'reply') };
}

/**
 * Relay a lite-signed L2 transaction: validated, its signers checked against the actor's
 * posting authority before anything is spent, counted against the actor's window, then
 * broadcast as ONE custom_json through a gate's reply slot (hived's per-author custom_json
 * budget is shared with replies and their attestations). `raw` is the transaction as received;
 * its JSON text is the custom_json `json`, and the signatures cover the JCS form of that same
 * value, which is what the L2 apps recompute.
 */
export async function relayL2(deps: RelayDeps, req: L2RelayRequest, raw: Record<string, unknown>): Promise<L2Relayed> {
  const { cfg, db } = deps;
  const app = req.tx.app;
  const v = validateL2Relay(req.tx, raw, cfg);
  await requirePostingAuthority(deps, v.name, v.signers);
  await requireNotBanned(deps, v.did);

  const slot = await takeL2RelaySlot(db, v.did, app, v.methods, cfg.l2.rate);
  if (!slot.taken) {
    fail('rate_limited', `at most ${cfg.l2.rate.max} relays per ${cfg.l2.rate.windowMs / 1000} s`, slot.retryAfterS);
  }
  let claimed: { gate: GateKey; previous: Date | null };
  try {
    claimed = await claimL2Gate(deps);
  } catch (error) {
    await dropL2Relay(db, slot.id);
    throw error;
  }
  const { gate, previous } = claimed;
  let trxId: string;
  try {
    trxId = await deps.broadcaster.relayL2(gate, app, JSON.stringify(raw));
  } catch (error) {
    await releaseGateway(db, gate.account, 'reply', previous);
    await dropL2Relay(db, slot.id);
    deps.log.error({ err: error, did: v.did, gate: gate.account, app }, 'L2 relay broadcast failed');
    const message = error instanceof Error ? error.message : 'broadcast failed';
    throw new GatewayError('broadcast_failed', shortErrorMessage(message));
  }
  await completeL2Relay(db, slot.id, gate.account, trxId);
  deps.log.info({ trxId, did: v.did, gate: gate.account, app, methods: v.methods }, 'L2 transaction relayed');
  return { ok: true, trx_id: trxId, gate: gate.account, app };
}
