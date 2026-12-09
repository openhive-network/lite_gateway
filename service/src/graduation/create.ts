import { decodePublicKey, isValidHiveAccountName } from '@hiveio/lite-account';
import type { operation } from '@hiveio/wax';
import { formatAsset, nai } from '../chain/amounts';
import type { L1, L1Account } from '../chain/l1';
import { graduationAvailable, type CreatorKey } from '../config';
import {
  createdAccount,
  dropGraduation,
  markCreated,
  markFailed,
  markLinked,
  takeGraduationSlot,
  type GraduationPath
} from '../db/graduations';
import { liteLinkedAccount, liteNameExists } from '../db/haf';
import type { RelayedDigest } from '../db/relayed-digests';
import { fail, GatewayError, shortErrorMessage } from '../errors';
import { requireSignerAuthority } from '../relay/authority';
import { broadcastL2 } from '../relay/l2';
import { recordRelayed, releaseDigests, requireNotRelayed } from '../relay/replay';
import { requireNotBanned, type RelayDeps } from '../relay/service';
import { validateGraduationLink, type ValidatedLink } from '../relay/validate';
import type { GraduateRequest, LinkKeys } from '../schema';
import type { GraduationMetrics } from './metrics';
import type { GraduationPolicy } from './policy';

export type GraduationDeps = RelayDeps & { l1: L1; policy: GraduationPolicy; metrics: GraduationMetrics };

export type Graduated = {
  ok: true;
  account: string;
  create_trx_id: string;
  link_trx_id: string | null;
  path: GraduationPath;
  keys: LinkKeys;
};

function singleKey(key: string) {
  return { weight_threshold: 1, account_auths: {}, key_auths: { [key]: 1 } };
}

/** The new account's keys as the signed link carries them, each a public key of this chain. */
function accountKeys(keys: LinkKeys, prefix: string): LinkKeys {
  for (const [role, key] of Object.entries(keys)) {
    try {
      decodePublicKey(key, prefix);
    } catch (error) {
      fail('invalid_request', `link args.keys.${role}: ${error instanceof Error ? error.message : 'not a public key'}`);
    }
  }
  return keys;
}

/**
 * The creation: create_claimed_account from the creator's claimed-account credit, else
 * account_create at exactly the median fee. Since HF20 both give the same account (the fee goes
 * to null, no initial VESTS). json_metadata marks the account as a graduated lite account.
 */
function createOp(
  path: GraduationPath,
  creator: string,
  account: string,
  keys: LinkKeys,
  did: string,
  fee: bigint
): operation {
  const common = {
    creator,
    new_account_name: account,
    owner: singleKey(keys.owner),
    active: singleKey(keys.active),
    posting: singleKey(keys.posting),
    memo_key: keys.memo,
    json_metadata: JSON.stringify({ lite_graduation: { did } })
  };
  if (path === 'claimed') return { create_claimed_account_operation: { ...common, extensions: [] } };
  return { account_create_operation: { ...common, fee: nai(fee, 'HIVE') } };
}

/**
 * delegate_rc (the rc plugin's custom_json): a posting-authority operation, which hived does not
 * accept on an active signature, so the creator's posting authority must hold its active key
 * (README, "Graduation").
 */
function delegateRcOp(creator: string, account: string, maxRc: number): operation {
  return {
    custom_json_operation: {
      id: 'rc',
      json: JSON.stringify(['delegate_rc', { from: creator, delegatees: [account], max_rc: maxRc }]),
      required_auths: [],
      required_posting_auths: [creator]
    }
  };
}

function broadcastFailure(error: unknown): GatewayError {
  return new GatewayError(
    'broadcast_failed',
    shortErrorMessage(error instanceof Error ? error.message : 'broadcast failed')
  );
}

/** The link transaction's replay-store key. */
function linkDigest(req: GraduateRequest, v: ValidatedLink): RelayedDigest {
  return { digest: v.digest, app: req.tx.app, expiration: req.tx.expiration };
}

/**
 * The checks that cost nothing: who signed (the owner authority, as for any link), whether the
 * link was relayed before, whether the DID may graduate (once: not linked, and no account
 * created for it here), whether the name is free.
 */
async function admit(deps: GraduationDeps, v: ValidatedLink, link: RelayedDigest): Promise<void> {
  await requireSignerAuthority(deps, v);
  await requireNotRelayed(deps.db, [link]);
  await requireNotBanned(deps, v.did);
  const linked = await liteLinkedAccount(deps.db, v.name);
  if (linked !== undefined) fail('not_eligible', `${v.name} already graduated to ${linked}`);
  const created = await createdAccount(deps.db, v.did);
  if (created !== undefined)
    throw new GatewayError(
      'not_eligible',
      `${v.name} already graduated to ${created}; relay the link`,
      undefined,
      created
    );
  const eligibility = await deps.policy.eligible(v.did);
  if (!eligibility.eligible) fail('not_eligible', `${v.name} may not graduate here (${eligibility.reason})`);
  if (!isValidHiveAccountName(v.account)) fail('name_invalid', `${v.account} is not a valid Hive account name`);
  // another lite account's name is kept for that account's own graduation
  if (v.account !== v.name && (await liteNameExists(deps.db, v.account)))
    fail('name_taken', `${v.account} is a registered lite name`);
}

/** The creator's state, or the refusal when it can pay neither from a credit nor from its balance. */
async function creatorPath(
  deps: GraduationDeps,
  creator: CreatorKey,
  existing: Map<string, L1Account>
): Promise<{ path: GraduationPath; fee: bigint }> {
  const account = existing.get(creator.account);
  if (!account) fail('graduation_disabled', `the creator account ${creator.account} does not exist`);
  const { fee } = await deps.l1.economics();
  if (account.pendingClaimedAccounts > 0) return { path: 'claimed', fee };
  if (account.hive < fee)
    fail('creator_balance', `the creator holds ${formatAsset(account.hive, 'HIVE')}, below one fee`);
  return { path: 'paid', fee };
}

/**
 * Relay the link through a gate, recorded in the replay store first (replayed if it was
 * relayed meanwhile) and given back when the broadcast fails, so the client can relay the same
 * transaction through /l2.
 */
async function relayLink(deps: GraduationDeps, raw: Record<string, unknown>, link: RelayedDigest): Promise<string> {
  await recordRelayed(deps.db, [link]);
  try {
    return (await broadcastL2(deps, deps.cfg.apps.account, raw)).trxId;
  } catch (error) {
    await releaseDigests(deps.db, [link]);
    throw error;
  }
}

/**
 * POST /graduate: validate the link transaction as /l2 does (owner-signed), check the policy,
 * the DID's single creation, the name, the DID's hourly attempt and the daily cap, then create
 * the account with the keys the link carries (claimed credit first, paid otherwise), delegate
 * RC to it and relay the link through a gate. Nothing is broadcast unless
 * every check passed; a failed creation broadcasts nothing else. A failed RC delegation or link
 * is logged and the account is still answered (`link_trx_id: null`: the client relays the same
 * tx through /l2).
 */
export async function graduate(
  deps: GraduationDeps,
  req: GraduateRequest,
  raw: Record<string, unknown>
): Promise<Graduated> {
  const { cfg, db, l1, log } = deps;
  const creator = cfg.creator;
  if (!creator || !graduationAvailable(cfg)) fail('graduation_disabled', 'this gateway does not graduate accounts');
  const v = validateGraduationLink(req.tx, raw, cfg);
  const keys = accountKeys(v.keys, l1.addressPrefix);
  const link = linkDigest(req, v);
  await admit(deps, v, link);
  const existing = await l1.accounts([v.account, creator.account]);
  if (existing.has(v.account)) fail('name_taken', `${v.account} is an existing Hive account`);

  const slot = await takeGraduationSlot(db, v.did, v.account, cfg.graduation.dailyCap);
  if (!slot.taken) {
    const message =
      slot.refusal === 'daily_cap'
        ? `this gateway created ${cfg.graduation.dailyCap} accounts in the last 24 h`
        : 'one graduation attempt per hour';
    fail(slot.refusal, message, slot.retryAfterS);
  }
  let chosen: { path: GraduationPath; fee: bigint };
  try {
    chosen = await creatorPath(deps, creator, existing);
  } catch (error) {
    await dropGraduation(db, slot.id);
    throw error;
  }
  const { path } = chosen;
  const fee = path === 'paid' ? chosen.fee : 0n;

  let createTrxId: string;
  try {
    createTrxId = await l1.broadcast([createOp(path, creator.account, v.account, keys, v.did, fee)], creator.activeWif);
  } catch (error) {
    await markFailed(db, slot.id);
    log.error({ err: error, did: v.did, account: v.account, path }, 'graduation: account creation failed');
    throw broadcastFailure(error);
  }
  await markCreated(db, slot.id, path, formatAsset(fee, 'HIVE'), createTrxId);
  deps.metrics.count(path);
  log.warn(
    { did: v.did, account: v.account, path, fee: formatAsset(fee, 'HIVE'), trxId: createTrxId },
    'graduation: account created'
  );

  if (cfg.graduation.rcDelegation > 0) {
    try {
      await l1.broadcast([delegateRcOp(creator.account, v.account, cfg.graduation.rcDelegation)], creator.activeWif);
    } catch (error) {
      log.error({ err: error, account: v.account }, 'graduation: delegate_rc failed; the account has no delegated RC');
    }
  }

  let linkTrxId: string | null = null;
  try {
    linkTrxId = await relayLink(deps, raw, link);
  } catch (error) {
    log.error(
      { err: error, did: v.did, account: v.account },
      'graduation: link broadcast failed; the client relays it'
    );
  }
  if (linkTrxId !== null) await markLinked(db, slot.id, linkTrxId);
  try {
    await deps.policy.onGraduated(v.did, v.account);
  } catch (error) {
    // the account exists either way: a policy's bookkeeping failure must not turn it into an error
    log.error({ err: error, did: v.did, account: v.account }, 'graduation: the policy failed to record it');
  }
  return { ok: true, account: v.account, create_trx_id: createTrxId, link_trx_id: linkTrxId, path, keys };
}
