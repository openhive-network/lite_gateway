import { l2Expiration, l2SignedFields, registerGateOp, signL2Transaction, type LiteAppIds } from '@hiveio/lite-account';
import type { GateKey } from '../config';
import type { Queryable } from '../db/client';
import { gateRegisteredBlock } from '../db/haf';
import { broadcastSigned, pushL2, type Chain } from './hive';

export type GateRegistration = 'already_registered' | 'broadcast';

/**
 * lite_posts only indexes disavowed comments from accounts that declared themselves gates
 * (`register_gate`, signed by the account's own L1 posting key). Make sure each pool account
 * has done so; idempotent on chain (re-registration is a no-op) and cached in the gateways row.
 */
export async function ensureGateRegistered(
  db: Queryable,
  chain: Chain,
  apps: LiteAppIds,
  chainId: string,
  gate: GateKey
): Promise<GateRegistration> {
  const block = await gateRegisteredBlock(db, gate.account);
  if (block !== undefined) {
    await db.query(`UPDATE lite_gateway.gateways SET gate_registered_block = $2 WHERE account = $1`, [
      gate.account,
      block
    ]);
    return 'already_registered';
  }
  const fields = l2SignedFields(apps.posts, [registerGateOp(gate.account)], l2Expiration(10));
  const l2 = signL2Transaction(fields, chainId, [gate.postingWif]);
  const tx = await chain.createTransaction();
  pushL2(tx, l2, gate.account);
  await broadcastSigned(chain, tx, gate.postingWif);
  return 'broadcast';
}
