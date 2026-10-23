import type { JcsValue } from './jcs.js';
import {
  type Authority,
  type KeyMember,
  type L2Operation,
  type L2SignedFields,
  l2Expiration,
  l2SignedFields,
  LITE_ACCOUNT_APP,
  type MemberMeta
} from './ops.js';

/** The lite_account method that replaces one role's authority of a lite account. */
export const UPDATE_AUTHORITY_METHOD = 'update_authority';

/** A key member as `GET /names/{name}/authority` returns it. Times are UTC, seconds, no zone. */
export type AuthorityKeyMemberView = {
  /** The proof type (secp256k1). */
  type: string;
  value: string;
  weight: number;
  expires: string | null;
  meta: MemberMeta | null;
  /** The earlier of `expires` and the time the member was rotated out; null while neither. */
  effective_until: string | null;
  /** In the current version and not expired at the head block's time. */
  active: boolean;
};

/** An account member (delegation to another account's DID or L1 name). */
export type AuthorityAccountMemberView = {
  account: string;
  weight: number;
  effective_until: string | null;
  active: boolean;
};

export type AuthorityMemberView = AuthorityKeyMemberView | AuthorityAccountMemberView;

export type AuthorityRoleView = { weight_threshold: number; members: AuthorityMemberView[] };

/**
 * `GET /names/{name}/authority`: every role's current members, including members that expired
 * but were never rotated out (`active: false`), as of the gateway's head block.
 */
export type LiteAuthorityView = {
  ok: true;
  name: string;
  roles: Record<string, AuthorityRoleView>;
  head_block_time: string | null;
};

/** `update_authority` (lite_account app): replace `role`'s authority of `name` with `authority`. */
export function updateAuthorityOp(name: string, role: string, authority: Authority): L2Operation {
  return { method: UPDATE_AUTHORITY_METHOD, args: { name, role, authority } };
}

/** Where and until when the built transaction is valid; defaults: release app id, 10 minutes. */
export type AuthorityTxOptions = { app?: string; expiration?: string };

/** A key and who holds it: `signer` is the signer origin a client routes signing requests to. */
export type EnrolledKey = { key: string; signer: string; label?: string };

function isKeyMember(m: AuthorityMemberView): m is AuthorityKeyMemberView {
  return !('account' in m);
}

function roleOf(current: LiteAuthorityView, name: string, role: string): AuthorityRoleView {
  if (current.name !== name) throw new Error(`the authority read is ${current.name}'s, not ${name}'s`);
  const view = Object.hasOwn(current.roles, role) ? current.roles[role] : undefined;
  if (!view) throw new Error(`${name} has no ${role} authority`);
  return view;
}

/** The member restated exactly as lite_account stored it (a self-removal must match it field by field). */
function keyMember(m: AuthorityKeyMemberView): KeyMember {
  if (m.type !== 'secp256k1') throw new Error(`cannot restate a ${m.type} key member`);
  const member: KeyMember = { member: { type: m.type, value: m.value }, weight: m.weight };
  if (m.expires !== null) member.expires = m.expires;
  if (m.meta !== null) member.meta = m.meta;
  return member;
}

function accountAuths(view: AuthorityRoleView): JcsValue[] {
  return view.members
    .filter((m): m is AuthorityAccountMemberView => !isKeyMember(m))
    .map((m) => ({ member: m.account, weight: m.weight }));
}

function keyMembers(view: AuthorityRoleView): KeyMember[] {
  return view.members.filter(isKeyMember).map(keyMember);
}

function requireMember(members: KeyMember[], name: string, key: string): void {
  if (!members.some((m) => m.member.value === key)) throw new Error(`${key} is not a posting key of ${name}`);
}

function authorityTx(
  name: string,
  role: string,
  authority: Authority,
  { app = LITE_ACCOUNT_APP, expiration = l2Expiration() }: AuthorityTxOptions
): L2SignedFields {
  return l2SignedFields(app, [updateAuthorityOp(name, role, authority)], expiration);
}

function enrolled(key: EnrolledKey, kind: 'passkey' | 'backup'): KeyMember {
  const meta: MemberMeta = { kind, signer: key.signer };
  if (key.label !== undefined) meta.label = key.label;
  return { member: { type: 'secp256k1', value: key.key }, weight: 1, meta };
}

export type EnrollRootParams = AuthorityTxOptions & {
  name: string;
  current: LiteAuthorityView;
  rootKey: EnrolledKey;
  backupKey?: EnrolledKey;
};

/**
 * Owner restated as the root key (and an optional backup key), each of weight 1 under
 * threshold 1, annotated `kind: passkey` / `kind: backup`. Owner account members are kept.
 * Sign with the current owner key(s).
 */
export function enrollRoot(p: EnrollRootParams): L2SignedFields {
  const owner = roleOf(p.current, p.name, 'owner');
  const keys = [enrolled(p.rootKey, 'passkey')];
  if (p.backupKey) keys.push(enrolled(p.backupKey, 'backup'));
  return authorityTx(p.name, 'owner', { weight_threshold: 1, key_auths: keys, account_auths: accountAuths(owner) }, p);
}

export type AddDeviceParams = AuthorityTxOptions & {
  name: string;
  current: LiteAuthorityView;
  deviceKey: string;
  /** When the key stops counting (l2Expiration format). */
  expires: string;
  meta?: MemberMeta;
};

/** Posting = the current posting members plus `deviceKey` (weight 1). Sign with an owner key. */
export function addDevice(p: AddDeviceParams): L2SignedFields {
  const posting = roleOf(p.current, p.name, 'posting');
  const keys = keyMembers(posting);
  if (keys.some((m) => m.member.value === p.deviceKey)) throw new Error(`${p.deviceKey} is already a posting key`);
  const device: KeyMember = { member: { type: 'secp256k1', value: p.deviceKey }, weight: 1, expires: p.expires };
  if (p.meta !== undefined) device.meta = p.meta;
  const authority = {
    weight_threshold: posting.weight_threshold,
    key_auths: [...keys, device],
    account_auths: accountAuths(posting)
  };
  return authorityTx(p.name, 'posting', authority, p);
}

export type RenewDeviceParams = AuthorityTxOptions & {
  name: string;
  current: LiteAuthorityView;
  deviceKey: string;
  expires: string;
};

/** Posting restated with only `deviceKey`'s `expires` replaced. Sign with an owner key. */
export function renewDevice(p: RenewDeviceParams): L2SignedFields {
  const posting = roleOf(p.current, p.name, 'posting');
  const keys = keyMembers(posting);
  requireMember(keys, p.name, p.deviceKey);
  const authority = {
    weight_threshold: posting.weight_threshold,
    key_auths: keys.map((m) => (m.member.value === p.deviceKey ? { ...m, expires: p.expires } : m)),
    account_auths: accountAuths(posting)
  };
  return authorityTx(p.name, 'posting', authority, p);
}

export type RemoveDeviceParams = AuthorityTxOptions & { name: string; current: LiteAuthorityView; deviceKey: string };

/**
 * Posting restated without `deviceKey`, everything else unchanged: the sign-out shape
 * lite_account accepts signed by `deviceKey` alone (or by an owner key).
 */
export function removeDevice(p: RemoveDeviceParams): L2SignedFields {
  const posting = roleOf(p.current, p.name, 'posting');
  const keys = keyMembers(posting);
  requireMember(keys, p.name, p.deviceKey);
  const authority = {
    weight_threshold: posting.weight_threshold,
    key_auths: keys.filter((m) => m.member.value !== p.deviceKey),
    account_auths: accountAuths(posting)
  };
  return authorityTx(p.name, 'posting', authority, p);
}
