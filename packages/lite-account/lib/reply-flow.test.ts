import { describe, expect, it } from 'vitest';
import { l2Digest, MAINNET_CHAIN_ID } from './digest.js';
import { bridgedCommentMetadata, type L2Transaction } from './ops.js';
import { LiteRelayValidationError, validateLiteReply } from './relay-validate.js';
import {
  buildLiteDeleteRequest,
  buildLiteEditRequest,
  buildLiteReplyRequest,
  createLiteIdentity
} from './reply-flow.js';
import { recoverPublicKey } from './sign.js';
import { LITE_TOMBSTONE_BODY, tombstoneCommentMetadata } from './tombstone.js';

const OPTS = {
  gateAccount: 'gate1',
  chainId: MAINNET_CHAIN_ID,
  maxExpirationMinutes: 60,
  maxBodyBytes: 65536,
  nowMs: Date.UTC(2026, 8, 30, 12, 0, 0)
};
const COMMENT = { parent_author: 'alice', parent_permlink: 'hello-world', title: '', body: 'Nice post! 🚀', tags: [] };

function build(registered: boolean) {
  const identity = { ...createLiteIdentity('brave-otter-4823', OPTS.nowMs), registered };
  return {
    identity,
    ...buildLiteReplyRequest({
      identity,
      gateAccount: 'gate1',
      chainId: MAINNET_CHAIN_ID,
      comment: COMMENT,
      nowMs: OPTS.nowMs,
      clientId: 'c1'
    })
  };
}

describe('lite reply flow: build → relay validation round-trip', () => {
  it('first post: register + attest, validated, signer = posting key', () => {
    const { identity, request, permlink, contentHash } = build(false);
    expect(request.register_tx?.operations[0]?.method).to.equal('register_account');
    expect(request.register_tx?.signatures).to.deep.equal([]);
    expect(request.attest_tx.operations[0]?.args.content_hash).to.equal(contentHash);
    expect(request.attest_tx.operations[0]?.args.permlink).to.equal(permlink);
    const v = validateLiteReply(request, OPTS);
    expect(v.permlink).to.equal(permlink);
    expect(v.signer).to.equal(identity.postingPublicKey);
    expect(v.signer).to.not.equal(identity.ownerPublicKey);
  });
  it('subsequent post: attest only', () => {
    const { request } = build(true);
    expect(request.register_tx).to.equal(undefined);
    expect(validateLiteReply(request, OPTS).permlink).to.equal(request.attest_tx.operations[0]?.args.permlink);
  });
  it('a root post is named after its title; a reply keeps the re- form', () => {
    const identity = { ...createLiteIdentity('brave-otter-4823', OPTS.nowMs), registered: true };
    const root = { parent_author: '', parent_permlink: 'lite-test', title: 'A lite root post', body: 'b', tags: [] };
    const { request, permlink } = buildLiteReplyRequest({
      identity,
      gateAccount: 'gate1',
      chainId: MAINNET_CHAIN_ID,
      comment: root,
      nowMs: OPTS.nowMs
    });
    expect(permlink).to.match(/^a-lite-root-post-[a-z0-9]{10}$/);
    expect(request.attest_tx.operations[0]?.args.permlink).to.equal(permlink);
    expect(validateLiteReply(request, OPTS).permlink).to.equal(permlink);
    expect(build(true).permlink).to.match(/^re-alice-hello-world-/);
  });
  it('builds in a test namespace and only validates against the same namespace', () => {
    const apps = { account: 'lite_account_test', posts: 'lite_posts_test' };
    const identity = createLiteIdentity('brave-otter-4823', OPTS.nowMs);
    const { request } = buildLiteReplyRequest({
      identity,
      gateAccount: 'gate1',
      chainId: MAINNET_CHAIN_ID,
      comment: COMMENT,
      apps,
      nowMs: OPTS.nowMs
    });
    expect(request.register_tx?.app).to.equal('lite_account_test');
    expect(request.attest_tx.app).to.equal('lite_posts_test');
    expect(validateLiteReply(request, { ...OPTS, apps }).signer).to.equal(identity.postingPublicKey);
    expect(() => validateLiteReply(request, OPTS))
      .to.throw(LiteRelayValidationError)
      .with.property('code', 'invalid_request');
    expect(bridgedCommentMetadata(apps, 'brave-otter-4823', ['t'])).to.deep.equal({
      tags: ['t'],
      lite_posts_test: { attester: 'brave-otter-4823', alg: 'lite-comment-v1' }
    });
  });
  it('rejects tampered content, wrong gate, foreign signer, and stale expiration', () => {
    const { request } = build(false);
    const tampered = { ...request, comment: { ...COMMENT, body: 'Edited by the relay' } };
    expect(() => validateLiteReply(tampered, OPTS))
      .to.throw(LiteRelayValidationError)
      .with.property('code', 'content_mismatch');
    expect(() => validateLiteReply(request, { ...OPTS, gateAccount: 'other' }))
      .to.throw(LiteRelayValidationError)
      .with.property('code', 'invalid_request');
    const other = createLiteIdentity('brave-otter-4823', OPTS.nowMs);
    const foreign = buildLiteReplyRequest({
      identity: { ...other, registered: false },
      gateAccount: 'gate1',
      chainId: MAINNET_CHAIN_ID,
      comment: COMMENT,
      nowMs: OPTS.nowMs
    });
    const swapped = { ...request, attest_tx: foreign.request.attest_tx };
    expect(() => validateLiteReply(swapped, OPTS))
      .to.throw(LiteRelayValidationError)
      .with.property('code', 'bad_signature');
    expect(() => validateLiteReply(request, { ...OPTS, nowMs: OPTS.nowMs + 3_600_000 })).to.throw(/expired/);
  });
});

function signerOf(tx: L2Transaction | undefined): string {
  if (!tx) throw new Error('missing transaction');
  const { signatures, ...fields } = tx;
  return recoverPublicKey(l2Digest(fields, MAINNET_CHAIN_ID), signatures[0] ?? '');
}

describe('lite edit and delete builders', () => {
  const identity = { ...createLiteIdentity('brave-otter-4823', OPTS.nowMs), registered: true };
  const location = {
    identity,
    l1Author: 'gate1',
    permlink: 're-alice-hello-world-abc',
    chainId: MAINNET_CHAIN_ID,
    nowMs: OPTS.nowMs
  };

  it('edit: attests the new content for the same permlink, and the relay validation accepts it', () => {
    const content = { ...COMMENT, body: 'Nice post! (edited)' };
    const { request, contentHash } = buildLiteEditRequest({ ...location, content, clientId: 'c1' });
    expect(contentHash).to.equal(l2Digest(content, MAINNET_CHAIN_ID));
    expect(request).to.include({
      attester: 'brave-otter-4823',
      l1_author: 'gate1',
      permlink: location.permlink,
      client_id: 'c1'
    });
    expect(request.comment).to.deep.equal(content);
    expect(request.attest_tx.operations).to.deep.equal([
      {
        method: 'attest_post',
        args: {
          author: 'brave-otter-4823',
          l1_author: 'gate1',
          permlink: location.permlink,
          content_hash: contentHash,
          content_alg: 'lite-comment-v1'
        }
      }
    ]);
    expect(validateLiteReply(request, OPTS)).to.deep.equal({
      permlink: location.permlink,
      signer: identity.postingPublicKey
    });
  });

  it('delete: retract_post and an attestation of the tombstone, both signed by the posting key', () => {
    const apps = { account: 'lite_account_test', posts: 'lite_posts_test' };
    const { request } = buildLiteDeleteRequest({
      ...location,
      apps,
      parentAuthor: 'alice',
      parentPermlink: 'hello-world'
    });
    expect(request.retract_tx.app).to.equal('lite_posts_test');
    expect(request.retract_tx.operations).to.deep.equal([
      { method: 'retract_post', args: { author: 'brave-otter-4823', l1_author: 'gate1', permlink: location.permlink } }
    ]);
    const tombstone = {
      parent_author: 'alice',
      parent_permlink: 'hello-world',
      title: '',
      body: LITE_TOMBSTONE_BODY,
      tags: []
    };
    const attest = request.tombstone_attest_tx;
    expect(attest?.app).to.equal('lite_posts_test');
    expect(attest?.operations[0]?.args).to.include({
      author: 'brave-otter-4823',
      l1_author: 'gate1',
      permlink: location.permlink,
      content_hash: l2Digest(tombstone, MAINNET_CHAIN_ID)
    });
    expect(signerOf(request.retract_tx)).to.equal(identity.postingPublicKey);
    expect(signerOf(attest)).to.equal(identity.postingPublicKey);
    expect(tombstoneCommentMetadata(apps, 'brave-otter-4823')).to.deep.equal({
      tags: [],
      lite_posts_test: { attester: 'brave-otter-4823', alg: 'lite-comment-v1', deleted: true }
    });
  });
});
