import { bridgedCommentMetadata, type CommentContent, type LiteAppIds } from '@hiveio/lite-account';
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
};

export function createBroadcaster(chain: Chain, apps: LiteAppIds): Broadcaster {
  return {
    async bridgedComment(gate, c, l2) {
      const tx = await chain.createTransaction();
      const jsonMetadata = bridgedCommentMetadata(apps, c.attester, c.content.tags);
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
    },
    async deleteComment(gate, permlink, l2) {
      const tx = await chain.createTransaction();
      tx.pushOperation({ delete_comment_operation: { author: gate.account, permlink } });
      for (const t of l2) pushL2(tx, t, gate.account);
      return broadcastSigned(chain, tx, gate.postingWif);
    }
  };
}
