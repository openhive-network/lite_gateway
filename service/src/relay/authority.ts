import { decodePublicKey } from '@hiveio/lite-account';
import type { Queryable } from '../db/client';
import { authoritySatisfied, liteEditorRoles } from '../db/haf';
import { fail } from '../errors';
import type { ValidatedL2 } from './validate';

type AuthorityDeps = { db: Queryable };

/**
 * The signer keys must satisfy `did`'s authority of at least one of `roles` as the chain apps
 * will decide it (authoritySatisfied: l2.resolve_authority as of lite_account's head block, so
 * account members count and expired key members do not); auth_failed otherwise.
 */
export async function requireAuthority(
  deps: AuthorityDeps,
  did: string,
  signers: string[],
  roles: string[]
): Promise<void> {
  const keys = signers.map((s) => decodePublicKey(s));
  for (const role of roles) if (await authoritySatisfied(deps.db, did, role, keys)) return;
  fail('auth_failed', `the signatures do not satisfy ${did}'s ${roles.join(' or ')} authority`);
}

/**
 * The roles any one of which may sign an update_authority of `role`: its editors, and for
 * posting also posting itself (lite_account then accepts only a self-removal; the gateway
 * does not judge the member set).
 */
async function authorityEditors(deps: AuthorityDeps, role: string): Promise<string[]> {
  const editors = await liteEditorRoles(deps.db, role);
  if (!editors) fail('invalid_request', `lite_account has no key type ${role}`);
  return role === 'posting' && !editors.includes('posting') ? [...editors, 'posting'] : editors;
}

/**
 * The signer keys of a relayed L2 transaction must satisfy, for every operation, one of the
 * authorities that may sign it (requireAuthority): posting for a social operation, owner for a
 * link (it decides the keys of the L1 account the lite name moves to), the edited role's
 * editors for update_authority. An account whose registration is not indexed yet has no
 * authority, so it is refused.
 */
export async function requireSignerAuthority(deps: AuthorityDeps, v: ValidatedL2): Promise<void> {
  const editorSets = v.authorityRoles.length + v.linkOps < v.methods.length ? [['posting']] : [];
  if (v.linkOps > 0) editorSets.push(['owner']);
  for (const role of new Set(v.authorityRoles)) editorSets.push(await authorityEditors(deps, role));
  for (const editors of editorSets) await requireAuthority(deps, v.did, v.signers, editors);
}
