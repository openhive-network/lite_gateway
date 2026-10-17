import { contentHash, type CommentContent } from './digest.js';
import { generateKeyPair } from './keys.js';
import {
  attestPostOp,
  DEFAULT_LITE_APP_IDS,
  l2Expiration,
  l2SignedFields,
  type LiteAppIds,
  registerAccountOp,
  retractPostOp,
  signL2Transaction,
  singleKeyAuthority,
  unsignedL2Transaction
} from './ops.js';
import { mintReplyPermlink } from './permlink.js';
import type { LiteDeleteRequest, LiteEditRequest, LiteReplyRequest } from './relay.js';
import { tombstoneContent } from './tombstone.js';

/** A device-held lite identity: owner + posting keys (distinct, per spec §A.3) and its registration state. */
export type LiteIdentity = {
  name: string;
  ownerPublicKey: string;
  postingPublicKey: string;
  ownerWif: string;
  postingWif: string;
  /** True once a register_account for this name has been broadcast. */
  registered: boolean;
  createdAt: string;
};

export function createLiteIdentity(name: string, nowMs = Date.now()): LiteIdentity {
  const owner = generateKeyPair();
  const posting = generateKeyPair();
  return {
    name,
    ownerPublicKey: owner.publicKey,
    postingPublicKey: posting.publicKey,
    ownerWif: owner.wif,
    postingWif: posting.wif,
    registered: false,
    createdAt: new Date(nowMs).toISOString()
  };
}

export type BuildLiteReplyParams = {
  identity: LiteIdentity;
  /** The relay's gate account (attest_post.l1_author). */
  gateAccount: string;
  chainId: string;
  comment: CommentContent;
  /** The relay's on-chain namespace (defaults to the release ids). */
  apps?: LiteAppIds;
  expirationMinutes?: number;
  clientId?: string;
  nowMs?: number;
};

export type BuiltLiteReply = { request: LiteReplyRequest; permlink: string; contentHash: string };

/**
 * Everything the browser does for one reply: hash the exact content, mint the permlink,
 * sign attest_post with the posting key, and (first post only) attach the unsigned
 * register_account. The relay re-derives and checks all of it (relay-validate.ts).
 */
export function buildLiteReplyRequest(p: BuildLiteReplyParams): BuiltLiteReply {
  const hash = contentHash(p.comment, p.chainId);
  const permlink = mintReplyPermlink(p.comment.parent_author, p.comment.parent_permlink, hash);
  const expiration = l2Expiration(p.expirationMinutes ?? 10, p.nowMs);
  const apps = p.apps ?? DEFAULT_LITE_APP_IDS;
  const attest = signL2Transaction(
    l2SignedFields(
      apps.posts,
      [attestPostOp({ author: p.identity.name, l1Author: p.gateAccount, permlink, contentHash: hash })],
      expiration
    ),
    p.chainId,
    [p.identity.postingWif]
  );
  const request: LiteReplyRequest = { attester: p.identity.name, comment: p.comment, attest_tx: attest };
  if (p.clientId) request.client_id = p.clientId;
  if (!p.identity.registered) {
    request.register_tx = unsignedL2Transaction(
      l2SignedFields(
        apps.account,
        [
          registerAccountOp(
            p.identity.name,
            singleKeyAuthority(p.identity.ownerPublicKey),
            singleKeyAuthority(p.identity.postingPublicKey)
          )
        ],
        expiration
      )
    );
  }
  return { request, permlink, contentHash: hash };
}

/** Where an existing bridged comment lives on L1, and the signing context for changing it. */
type ExistingPostParams = {
  identity: LiteIdentity;
  /** The gate account that posted the comment (its L1 author). */
  l1Author: string;
  permlink: string;
  chainId: string;
  apps?: LiteAppIds;
  expirationMinutes?: number;
  clientId?: string;
  nowMs?: number;
};

function signAttest(p: ExistingPostParams, content: CommentContent, expiration: string) {
  const hash = contentHash(content, p.chainId);
  const tx = signL2Transaction(
    l2SignedFields(
      (p.apps ?? DEFAULT_LITE_APP_IDS).posts,
      [attestPostOp({ author: p.identity.name, l1Author: p.l1Author, permlink: p.permlink, contentHash: hash })],
      expiration
    ),
    p.chainId,
    [p.identity.postingWif]
  );
  return { tx, hash };
}

export type BuildLiteEditParams = ExistingPostParams & {
  /** The new content; its parent must be the comment's own (hived does not move comments). */
  content: CommentContent;
};

export type BuiltLiteEdit = { request: LiteEditRequest; contentHash: string };

/** An edit: attest_post over the new content for the SAME permlink (no minting, no registration). */
export function buildLiteEditRequest(p: BuildLiteEditParams): BuiltLiteEdit {
  const { tx, hash } = signAttest(p, p.content, l2Expiration(p.expirationMinutes ?? 10, p.nowMs));
  const request: LiteEditRequest = {
    attester: p.identity.name,
    l1_author: p.l1Author,
    permlink: p.permlink,
    comment: p.content,
    attest_tx: tx
  };
  if (p.clientId) request.client_id = p.clientId;
  return { request, contentHash: hash };
}

export type BuildLiteDeleteParams = ExistingPostParams & {
  /** The comment's parent ('' and its category for a root post), for the tombstone content. */
  parentAuthor: string;
  parentPermlink: string;
};

export type BuiltLiteDelete = { request: LiteDeleteRequest };

/**
 * A delete: retract_post, plus attest_post over the tombstone content so that, if L1 refuses
 * delete_comment and the gateway blank-edits instead, the tombstone is the user's attested version.
 */
export function buildLiteDeleteRequest(p: BuildLiteDeleteParams): BuiltLiteDelete {
  const expiration = l2Expiration(p.expirationMinutes ?? 10, p.nowMs);
  const retract = signL2Transaction(
    l2SignedFields(
      (p.apps ?? DEFAULT_LITE_APP_IDS).posts,
      [retractPostOp({ author: p.identity.name, l1Author: p.l1Author, permlink: p.permlink })],
      expiration
    ),
    p.chainId,
    [p.identity.postingWif]
  );
  const { tx } = signAttest(p, tombstoneContent(p.parentAuthor, p.parentPermlink), expiration);
  const request: LiteDeleteRequest = {
    attester: p.identity.name,
    l1_author: p.l1Author,
    permlink: p.permlink,
    retract_tx: retract,
    tombstone_attest_tx: tx
  };
  if (p.clientId) request.client_id = p.clientId;
  return { request };
}
