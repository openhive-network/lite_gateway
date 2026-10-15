import { describe, expect, it } from 'vitest';
import { relayDeleteRequestSchema, relayEditRequestSchema, relayNewRequestSchema } from '../src/schema';

const tx = {
  app: 'lite_posts',
  version: 1,
  operations: [{ method: 'attest_post', args: {} }],
  expiration: '2026-10-15T12:00:00',
  signatures: []
};
const comment = { parent_author: '', parent_permlink: 'hive-123', title: 't', body: 'b', tags: ['x'] };

describe('request schemas', () => {
  it('accepts a root post (empty parent_author) and a reply', () => {
    expect(relayNewRequestSchema.safeParse({ attester: 'brave-otter', comment, attest_tx: tx }).success).to.equal(true);
    expect(
      relayNewRequestSchema.safeParse({
        attester: 'brave-otter',
        comment: { ...comment, parent_author: 'alice' },
        attest_tx: tx,
        captcha_token: 'c'
      }).success
    ).to.equal(true);
  });
  it('rejects bad names, bad signatures and missing fields', () => {
    expect(relayNewRequestSchema.safeParse({ attester: 'Bad Name', comment, attest_tx: tx }).success).to.equal(false);
    expect(
      relayNewRequestSchema.safeParse({ attester: 'ok-name', comment, attest_tx: { ...tx, signatures: ['zz'] } })
        .success
    ).to.equal(false);
    expect(relayNewRequestSchema.safeParse({ attester: 'ok-name', comment }).success).to.equal(false);
  });
  it('edit and delete name the post by its L1 location', () => {
    expect(
      relayEditRequestSchema.safeParse({ attester: 'a-b', l1_author: 'gate', permlink: 're-x', comment, attest_tx: tx })
        .success
    ).to.equal(true);
    expect(
      relayEditRequestSchema.safeParse({
        attester: 'a-b',
        l1_author: 'Gate!',
        permlink: 're-x',
        comment,
        attest_tx: tx
      }).success
    ).to.equal(false);
    expect(
      relayDeleteRequestSchema.safeParse({ attester: 'a-b', l1_author: 'gate', permlink: 're-x', retract_tx: tx })
        .success
    ).to.equal(true);
    expect(
      relayDeleteRequestSchema.safeParse({ attester: 'a-b', l1_author: 'gate', permlink: 'Re X', retract_tx: tx })
        .success
    ).to.equal(false);
  });
});
