import {
  generateKeyPair,
  l2Expiration,
  l2SignedFields,
  MAINNET_CHAIN_ID,
  retractPostOp,
  signL2Transaction
} from '@hiveio/lite-account';
import { describe, expect, it } from 'vitest';
import { GatewayError } from '../src/errors';
import { signedGateAccount, validateRetract } from '../src/relay/validate';

const cfg = {
  chainId: MAINNET_CHAIN_ID,
  apps: { account: 'lite_account', posts: 'lite_posts' },
  maxExpirationMinutes: 60,
  maxBodyBytes: 65536
};
const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);

function retract(author: string, l1Author: string, permlink: string, wif: string) {
  const fields = l2SignedFields('lite_posts', [retractPostOp({ author, l1Author, permlink })], l2Expiration(10, NOW));
  return signL2Transaction(fields, MAINNET_CHAIN_ID, [wif]);
}

describe('validateRetract', () => {
  const key = generateKeyPair();
  const req = {
    attester: 'brave-otter',
    l1_author: 'gate1',
    permlink: 're-alice-abc',
    retract_tx: retract('brave-otter', 'gate1', 're-alice-abc', key.wif)
  };

  it('recovers the signer of a well-formed retract_post', () => {
    expect(validateRetract(req, cfg, NOW)).to.equal(key.publicKey);
  });
  it('rejects a retraction for another location, app or attester', () => {
    const wrongPermlink = { ...req, retract_tx: retract('brave-otter', 'gate1', 'other', key.wif) };
    expect(() => validateRetract(wrongPermlink, cfg, NOW)).to.throw(GatewayError, /permlink/);
    const wrongApp = { ...req, retract_tx: { ...req.retract_tx, app: 'lite_posts_test' } };
    expect(() => validateRetract(wrongApp, cfg, NOW)).to.throw(/retract_tx.app/);
    const wrongAttester = { ...req, attester: 'someone-else' };
    expect(() => validateRetract(wrongAttester, cfg, NOW)).to.throw(/author must equal attester/);
  });
  it('rejects expired and unsigned retractions', () => {
    expect(() => validateRetract(req, cfg, NOW + 11 * 60_000)).to.throw(/expired/);
    const unsigned = { ...req, retract_tx: { ...req.retract_tx, signatures: [] } };
    expect(() => validateRetract(unsigned, cfg, NOW)).to.throw(/exactly one signature/);
  });
});

describe('signedGateAccount', () => {
  it('reads attest_post.l1_author from the first operation', () => {
    const tx = {
      app: 'lite_posts',
      version: 1,
      operations: [{ method: 'attest_post', args: { l1_author: 'gate2' } }],
      expiration: '2026-10-15T12:00:00',
      signatures: []
    };
    expect(signedGateAccount({ ...tx, version: 1 })).to.equal('gate2');
    expect(signedGateAccount({ ...tx, operations: [{ method: 'attest_post', args: {} }] })).to.equal(undefined);
  });
});
