import { signDigest } from '@hiveio/lite-account';
import { createHiveChain, type IHiveChainInterface, type ITransaction } from '@hiveio/wax';
import type { GatewayConfig } from '../config';

export type Chain = IHiveChainInterface;

/** An L2 transaction envelope as carried on chain (the package's L2Transaction or a schema-parsed request). */
export type L2Envelope = {
  app: string;
  version: number;
  operations: readonly unknown[];
  expiration: string;
  nonce?: string;
  signatures: readonly string[];
};

export function connectChain(cfg: Pick<GatewayConfig, 'chainId' | 'hiveApi'>): Promise<Chain> {
  return createHiveChain({ chainId: cfg.chainId, apiEndpoint: cfg.hiveApi });
}

/** Carry an L2 transaction in a custom_json under the gate's posting authority. */
export function pushL2(tx: ITransaction, l2: L2Envelope, gateAccount: string): void {
  tx.pushOperation({
    custom_json_operation: {
      id: l2.app,
      json: JSON.stringify(l2),
      required_auths: [],
      required_posting_auths: [gateAccount]
    }
  });
}

/** Validate, sign with the gate's posting key, broadcast; resolves with the transaction id. */
export async function broadcastSigned(chain: Chain, tx: ITransaction, postingWif: string): Promise<string> {
  tx.validate();
  tx.addSignature(signDigest(tx.sigDigest, postingWif));
  await chain.api.network_broadcast_api.broadcast_transaction({ max_block_age: -1, trx: tx.toApiJson() });
  return tx.id;
}
