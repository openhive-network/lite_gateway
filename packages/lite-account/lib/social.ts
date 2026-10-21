import type { JcsObject } from './jcs.js';
import type { L2Operation } from './ops.js';

/** Release app name of hive/lite_social (a test deployment listens on e.g. lite_social_test). */
export const LITE_SOCIAL_APP = 'lite_social';

/**
 * The lite_social methods a lite account signs with its posting key, so a gateway may relay
 * them. community_set_role / community_mute_post are signed by Hive accounts and are not here.
 */
export const LITE_SOCIAL_METHODS = [
  'follow',
  'unfollow',
  'mute',
  'unmute',
  'blacklist',
  'unblacklist',
  'follow_blacklist',
  'unfollow_blacklist',
  'follow_muted',
  'unfollow_muted',
  'reblog',
  'unreblog',
  'subscribe',
  'unsubscribe',
  'set_profile'
] as const;

export type LiteSocialMethod = (typeof LITE_SOCIAL_METHODS)[number];

/**
 * One lite_social operation. `args.actor` is the signer's DID (`did:lite:<name>` for a relayed
 * transaction); the other arguments are the method's own, as lite_social defines them.
 * Throws for a method that is not a lite-signed social method.
 */
export function buildSocialOp(method: LiteSocialMethod, args: JcsObject & { actor: string }): L2Operation {
  if (!LITE_SOCIAL_METHODS.some((m) => m === method)) {
    throw new Error(`${method} is not a lite-signed lite_social method`);
  }
  return { method, args };
}
