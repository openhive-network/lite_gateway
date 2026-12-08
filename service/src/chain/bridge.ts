import {
  bridgedCommentMetadata,
  tombstoneCommentMetadata,
  type CommentContent,
  type LiteAppIds
} from '@hiveio/lite-account';
import { BlogPostOperation, ReplyOperation } from '@hiveio/wax';
import type { GateKey } from '../config';
import type { PostKind } from '../db/gateways';
import { broadcastSigned, pushL2, type Chain, type L2Envelope } from './hive';

export type BridgedComment = { kind: PostKind; attester: string; permlink: string; content: CommentContent };

/** What the relay needs from the chain; tests substitute a fake. */
export type Broadcaster = {
  /**
   * One L1 transaction signed by the gate's posting key:
   *   comment_operation (json_metadata[<posts app id>] = disavowal marker naming the attester)
   *   + custom_json <account app id> [register_account]   (first post only)
   *   + custom_json <posts app id>   [attest_post]
   * Atomic on L1: the comment and its attestation land together or not at all. The same
   * shape serves an edit (same permlink, new content, new attestation). Resolves with the trx id.
   */
  bridgedComment(gate: GateKey, c: BridgedComment, l2: L2Envelope[]): Promise<string>;
  /** delete_comment by the gate (L1 refuses it once the comment has replies or net-positive votes). */
  deleteComment(gate: GateKey, permlink: string, l2: L2Envelope[]): Promise<string>;
  /**
   * The blank-edit a delete falls back to: like bridgedComment (c.content is the tombstone
   * content), but the marker in json_metadata also says `deleted: true`.
   */
  tombstoneComment(gate: GateKey, c: BridgedComment, l2: L2Envelope[]): Promise<string>;
  /**
   * ONE custom_json `app` under the gate's posting authority whose `json` is exactly `json`:
   * a lite-signed L2 transaction relayed as received (POST /l2).
   */
  relayL2(gate: GateKey, app: string, json: string): Promise<string>;
  /** Whether hived holds the comment (author, permlink) now (database_api.find_comments). */
  commentExists(author: string, permlink: string): Promise<boolean>;
};

/** The call the default wax API set does not type. */
type FindCommentsApi = {
  database_api: {
    find_comments: { params: { comments: [string, string][] }; result: { comments: unknown[] } };
  };
};

/** hived's delete_comment refusals (hive_evaluator_social.cpp): the comment stays, so a delete becomes a tombstone. */
const DELETE_REFUSALS = [
  'Cannot delete a comment with replies.',
  'Cannot delete a comment with net positive votes.',
  'Cannot delete comment after payout.'
];

/** Whether a broadcast failed because hived refused delete_comment (as opposed to any other failure). */
export function isDeleteRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return DELETE_REFUSALS.some((refusal) => message.includes(refusal));
}

export function createBroadcaster(chain: Chain, apps: LiteAppIds): Broadcaster {
  const commentsApi = chain.extend<FindCommentsApi>().api;
  async function comment(
    gate: GateKey,
    c: BridgedComment,
    jsonMetadata: Record<string, unknown>,
    l2: L2Envelope[]
  ): Promise<string> {
    const tx = await chain.createTransaction();
    const common = {
      author: gate.account,
      permlink: c.permlink,
      title: c.content.title,
      body: c.content.body,
      jsonMetadata
    };
    if (c.kind === 'reply') {
      tx.pushOperation(
        new ReplyOperation({
          ...common,
          parentAuthor: c.content.parent_author,
          parentPermlink: c.content.parent_permlink
        })
      );
    } else {
      tx.pushOperation(new BlogPostOperation({ ...common, category: c.content.parent_permlink }));
    }
    for (const t of l2) pushL2(tx, t, gate.account);
    return broadcastSigned(chain, tx, gate.postingWif);
  }

  return {
    bridgedComment: (gate, c, l2) => comment(gate, c, bridgedCommentMetadata(apps, c.attester, c.content.tags), l2),
    async deleteComment(gate, permlink, l2) {
      const tx = await chain.createTransaction();
      tx.pushOperation({ delete_comment_operation: { author: gate.account, permlink } });
      for (const t of l2) pushL2(tx, t, gate.account);
      return broadcastSigned(chain, tx, gate.postingWif);
    },
    tombstoneComment: (gate, c, l2) => comment(gate, c, tombstoneCommentMetadata(apps, c.attester), l2),
    async relayL2(gate, app, json) {
      const tx = await chain.createTransaction();
      tx.pushOperation({
        custom_json_operation: { id: app, json, required_auths: [], required_posting_auths: [gate.account] }
      });
      return broadcastSigned(chain, tx, gate.postingWif);
    },
    async commentExists(author, permlink) {
      const { comments } = await commentsApi.database_api.find_comments({ comments: [[author, permlink]] });
      return comments.length > 0;
    }
  };
}
