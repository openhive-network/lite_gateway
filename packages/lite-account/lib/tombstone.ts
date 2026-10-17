import type { CommentContent } from './digest.js';
import { liteBridgeMarker, type LiteAppIds } from './ops.js';

/** The body of a tombstone: what a deleted bridged comment shows when L1 refuses delete_comment. */
export const LITE_TOMBSTONE_BODY = '[deleted]';

/**
 * The canonical content a gate blank-edits a bridged comment to when hived refuses
 * delete_comment (replies, net-positive votes, after payout). The parent must be the
 * comment's own: hived does not let an edit move a comment. The lite account attests this
 * content (tombstone_attest_tx) so the tombstone is its current, attested version.
 */
export function tombstoneContent(parentAuthor: string, parentPermlink: string): CommentContent {
  return {
    parent_author: parentAuthor,
    parent_permlink: parentPermlink,
    title: '',
    body: LITE_TOMBSTONE_BODY,
    tags: []
  };
}

/**
 * json_metadata of a tombstone: the disavowal marker stays (lite_posts indexes the tombstone
 * as a new version of the bridged comment) and says `deleted: true`.
 */
export function tombstoneCommentMetadata(apps: LiteAppIds, attester: string): Record<string, unknown> {
  return { tags: [], [apps.posts]: { ...liteBridgeMarker(attester), deleted: true } };
}
