import { describe, expect, it } from 'vitest';
import { l2Digest, MAINNET_CHAIN_ID } from './digest.js';
import { generateKeyPair } from './keys.js';
import { l2Expiration, l2SignedFields, signL2Operations, signL2Transaction } from './ops.js';
import { recoverPublicKey } from './sign.js';
import { buildSocialOp, LITE_SOCIAL_APP, LITE_SOCIAL_METHODS } from './social.js';

describe('lite_social operations', () => {
  it('builds an operation with the actor among its args', () => {
    expect(buildSocialOp('follow', { actor: 'did:lite:alice', following: 'did:lite:bob' })).to.deep.equal({
      method: 'follow',
      args: { actor: 'did:lite:alice', following: 'did:lite:bob' }
    });
  });
  it('knows only the lite-signed methods: community roles and post mutes are signed by Hive accounts', () => {
    expect(LITE_SOCIAL_METHODS).to.include.members([
      'follow',
      'mute',
      'blacklist',
      'reblog',
      'subscribe',
      'set_profile'
    ]);
    expect(LITE_SOCIAL_METHODS).to.not.include('community_set_role');
    // a JavaScript caller is not held back by the type
    const untyped = () => Reflect.apply(buildSocialOp, undefined, ['community_mute_post', { actor: 'did:lite:alice' }]);
    expect(untyped).to.throw(/not a lite-signed/);
  });
  it('signs operations with one key exactly as signL2Transaction over l2SignedFields does', () => {
    const key = generateKeyPair();
    const ops = [buildSocialOp('reblog', { actor: 'did:lite:alice', author: 'bob', permlink: 'p' })];
    const expiration = l2Expiration(10, Date.parse('2026-10-21T12:00:00Z'));
    const tx = signL2Operations(ops, key.wif, LITE_SOCIAL_APP, expiration, MAINNET_CHAIN_ID, 'n1');
    const fields = l2SignedFields(LITE_SOCIAL_APP, ops, expiration, 'n1');
    expect(tx).to.deep.equal(signL2Transaction(fields, MAINNET_CHAIN_ID, [key.wif]));
    expect(tx).to.include({ app: 'lite_social', version: 1, expiration: '2026-10-21T12:10:00', nonce: 'n1' });
    expect(tx.signatures).to.have.length(1);
    expect(recoverPublicKey(l2Digest(fields, MAINNET_CHAIN_ID), tx.signatures[0] ?? '')).to.equal(key.publicKey);
  });
});
