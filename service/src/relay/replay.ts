import { l2Digest } from '@hiveio/lite-account';
import type { Queryable } from '../db/client';
import { findRelayed, insertRelayed, releaseRelayed, type RelayedDigest } from '../db/relayed-digests';
import { fail } from '../errors';
import type { L2TransactionInput } from '../schema';

/**
 * The replay store: a lite-signed L2 transaction is relayed once. Its signed fields' L2 digest
 * is recorded with the charge of its relay and released when the relay does not go out (so a
 * client's retry of the same transaction after a failure is not a replay); `nonce` only makes
 * two otherwise identical transactions differ. The unsigned register_tx is not keyed: the
 * attestation it travels with is.
 */

/** The replay-store key of `tx`: the digest its signatures cover. */
export function relayedDigest(tx: L2TransactionInput, chainId: string): RelayedDigest {
  const { signatures: _signatures, ...signedFields } = tx;
  return { digest: l2Digest(signedFields, chainId), app: tx.app, expiration: tx.expiration };
}

export function failReplayed(): never {
  return fail('replayed', 'this L2 transaction was already relayed');
}

/** replayed when any of `digests` was relayed already; reads only (the charge records them). */
export async function requireNotRelayed(db: Queryable, digests: RelayedDigest[]): Promise<void> {
  if (
    (
      await findRelayed(
        db,
        digests.map((d) => d.digest)
      )
    ).length > 0
  )
    failReplayed();
}

/**
 * Record `digests`, or answer replayed (recording none of them: the caller's transaction rolls
 * back) when one was recorded meanwhile.
 */
export async function recordRelayed(db: Queryable, digests: RelayedDigest[]): Promise<void> {
  if ((await insertRelayed(db, digests)).length > 0) failReplayed();
}

/** Give back the digests of a relay that did not go out. */
export async function releaseDigests(db: Queryable, digests: RelayedDigest[]): Promise<void> {
  await releaseRelayed(
    db,
    digests.map((d) => d.digest)
  );
}
