import { decodePublicKey } from '@hiveio/lite-account';
import type { GateKey } from '../config';
import { nextGateway, releaseGateway } from '../db/gateways';
import { liteAuthority, liteEditorRoles, type LiteAuthority } from '../db/haf';
import { completeL2Relay, dropL2Relay, takeL2RelaySlot, type L2RelayBudget } from '../db/l2-relays';
import { fail, GatewayError, shortErrorMessage } from '../errors';
import type { L2RelayRequest } from '../schema';
import { claimWithWait, requireNotBanned, type RelayDeps } from './service';
import { validateL2Relay, type ValidatedL2 } from './validate';

export type L2Relayed = { ok: true; trx_id: string; gate: string; app: string };

/** The pool relayed L2 transactions go out through (the pool /info's gate_account is from). */
const L2_POOL = 'default';

function sameKey(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function satisfies(authority: LiteAuthority | undefined, keys: Uint8Array[]): boolean {
  if (!authority) return false;
  const weight = authority.keys
    .filter((k) => keys.some((key) => sameKey(key, k.publicKey)))
    .reduce((sum, k) => sum + k.weight, 0);
  return weight >= authority.threshold;
}

/**
 * The roles any one of which may sign an update_authority of `role`: its editors, and for
 * posting also posting itself (lite_account then accepts only a self-removal; the gateway
 * does not judge the member set).
 */
async function authorityEditors(deps: RelayDeps, role: string): Promise<string[]> {
  const editors = await liteEditorRoles(deps.db, role);
  if (!editors) fail('invalid_request', `lite_account has no key type ${role}`);
  return role === 'posting' && !editors.includes('posting') ? [...editors, 'posting'] : editors;
}

/**
 * The signer keys must satisfy, for every operation, one of the authorities that may sign it
 * as lite_account has indexed them: posting for a social operation, the edited role's editors
 * for update_authority. Direct, unexpired key members only, so an authority met only through
 * account members is refused, and so is an account whose registration is not indexed yet.
 */
async function requireSignerAuthority(deps: RelayDeps, v: ValidatedL2): Promise<void> {
  const editorSets = v.authorityRoles.length < v.methods.length ? [['posting']] : [];
  for (const role of new Set(v.authorityRoles)) editorSets.push(await authorityEditors(deps, role));
  const keys = v.signers.map((s) => decodePublicKey(s));
  const authorities = new Map<string, LiteAuthority | undefined>();
  for (const editors of editorSets) {
    let met = false;
    for (const role of editors) {
      if (!authorities.has(role)) authorities.set(role, await liteAuthority(deps.db, v.name, role));
      met = satisfies(authorities.get(role), keys);
      if (met) break;
    }
    if (!met) fail('auth_failed', `the signatures do not satisfy ${v.name}'s ${editors.join(' or ')} authority`);
  }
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
 * authorities before anything is spent, counted against the actor's window (authority edits
 * have their own), then broadcast as ONE custom_json through a gate's reply slot (hived's
 * per-author custom_json budget is shared with replies and their attestations). `raw` is the transaction as received;
 * its JSON text is the custom_json `json`, and the signatures cover the JCS form of that same
 * value, which is what the L2 apps recompute.
 */
export async function relayL2(deps: RelayDeps, req: L2RelayRequest, raw: Record<string, unknown>): Promise<L2Relayed> {
  const { cfg, db } = deps;
  const app = req.tx.app;
  const v = validateL2Relay(req.tx, raw, cfg);
  await requireSignerAuthority(deps, v);
  await requireNotBanned(deps, v.did);

  const budget: L2RelayBudget = v.authorityRoles.length > 0 ? 'authority' : 'l2';
  const limit = budget === 'authority' ? cfg.l2.authorityRate : cfg.l2.rate;
  const slot = await takeL2RelaySlot(db, v.did, budget, app, v.methods, limit);
  if (!slot.taken) {
    const what = budget === 'authority' ? 'authority edits' : 'relays';
    fail('rate_limited', `at most ${limit.max} ${what} per ${limit.windowMs / 1000} s`, slot.retryAfterS);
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
