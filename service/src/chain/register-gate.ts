import { l2Expiration, l2SignedFields, registerGateOp, signL2Transaction, type LiteAppIds } from '@hiveio/lite-account';
import type { GateKey } from '../config';
import type { Queryable } from '../db/client';
import { bridgeGatesIndexUrl, indexedGate, type IndexedGate } from '../db/haf';
import type { Logger } from '../logger';
import { broadcastSigned, pushL2, type Chain } from './hive';

export type GateRegistration = 'already_registered' | 'broadcast' | 'url_updated';

/** What to do about one pool account: nothing, or broadcast `register_gate` with `gatewayUrl` (if any). */
export type RegistrationPlan =
  { outcome: 'already_registered' } | { outcome: 'broadcast' | 'url_updated'; gatewayUrl: string | undefined };

/**
 * Decides one account's registration from what lite_posts indexed. `gatewayUrl` is the URL to
 * publish on chain, undefined when there is none to publish (lite_posts would not store the
 * configured URL, or does not index URLs): then a registered account is left alone whatever its row says.
 */
export function planGateRegistration(
  indexed: IndexedGate | undefined,
  gatewayUrl: string | undefined
): RegistrationPlan {
  if (indexed === undefined) return { outcome: 'broadcast', gatewayUrl };
  if (gatewayUrl !== undefined && indexed.gatewayUrl !== gatewayUrl) return { outcome: 'url_updated', gatewayUrl };
  return { outcome: 'already_registered' };
}

// Copied from lite_posts#22's valid_gateway_url (db/lite_posts.sql, lite_posts c1c2d2c), which stores
// args.gateway_url only when it is at most 512 bytes and matches
//   ^https?://[^\x01-\x20\x7f/?#]+([/?#][^\x01-\x20\x7f]*)?$
// and NULL otherwise. \p{Cc} plus space covers \x01-\x20 and \x7f, and also refuses NUL and U+0080-U+009F:
// a URL refused here that lite_posts would store only goes unpublished, never re-broadcast.
const MAX_GATEWAY_URL_BYTES = 512;
const GATEWAY_URL_PATTERN = /^https?:\/\/[^\p{Cc} /?#]+([/?#][^\p{Cc} ]*)?$/iu;

/** Why lite_posts would index `value` as NULL, or undefined when it stores `value` as is. */
function gatewayUrlRefusal(value: string): string | undefined {
  if (Buffer.byteLength(value, 'utf8') > MAX_GATEWAY_URL_BYTES) {
    return `it is longer than ${MAX_GATEWAY_URL_BYTES} bytes`;
  }
  if (!GATEWAY_URL_PATTERN.test(value)) {
    return 'it is not an absolute http(s) URL of the form http(s)://host[/path], without spaces or control characters';
  }
  return undefined;
}

/**
 * The URL this startup publishes in `register_gate`: the configured public URL, exactly as
 * configured, when lite_posts would store it and indexes gateway URLs at all; otherwise undefined,
 * with one warning saying why.
 */
export async function gatewayUrlToPublish(db: Queryable, publicUrl: string, log: Logger): Promise<string | undefined> {
  const refusal = gatewayUrlRefusal(publicUrl);
  if (refusal !== undefined) {
    log.warn(
      { publicUrl },
      `LITE_GATEWAY_PUBLIC_URL is not publishable because ${refusal}, so lite_posts would index it as NULL; ` +
        'register_gate goes out without gateway_url and frontends cannot tell this gateway owns its gate accounts. ' +
        'Set it to e.g. https://api.example/lite-gateway-api'
    );
    return undefined;
  }
  if ((await bridgeGatesIndexUrl(db)) === false) {
    log.warn(
      { publicUrl },
      'lite_posts.bridge_gates has no gateway_url column; upgrade lite_posts (lite_posts#22) to publish this ' +
        'gateway URL. register_gate goes out without it until then'
    );
    return undefined;
  }
  return publicUrl;
}

/**
 * lite_posts only indexes disavowed comments from accounts that declared themselves gates
 * (`register_gate`, signed by the account's own L1 posting key). Make sure each pool account
 * has done so, carrying `gatewayUrl`, and re-registers once when the indexed URL differs
 * (lite_posts then updates the URL only). Decided once per call from the indexed row: a
 * broadcast not indexed yet is repeated only by the next call. Cached in the gateways row.
 */
export async function ensureGateRegistered(
  db: Queryable,
  chain: Chain,
  apps: LiteAppIds,
  chainId: string,
  gate: GateKey,
  gatewayUrl: string | undefined
): Promise<GateRegistration> {
  const indexed = await indexedGate(db, gate.account);
  if (indexed !== undefined) {
    await db.query(`UPDATE lite_gateway.gateways SET gate_registered_block = $2 WHERE account = $1`, [
      gate.account,
      indexed.registeredBlock
    ]);
  }
  const plan = planGateRegistration(indexed, gatewayUrl);
  if (plan.outcome === 'already_registered') return plan.outcome;
  const fields = l2SignedFields(apps.posts, [registerGateOp(gate.account, plan.gatewayUrl)], l2Expiration(10));
  const l2 = signL2Transaction(fields, chainId, [gate.postingWif]);
  const tx = await chain.createTransaction();
  pushL2(tx, l2, gate.account);
  await broadcastSigned(chain, tx, gate.postingWif);
  return plan.outcome;
}
