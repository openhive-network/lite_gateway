import {
  attestPostOp,
  contentHash,
  generateKeyPair,
  type JcsObject,
  l2Expiration,
  l2SignedFields,
  linkOp,
  MAINNET_CHAIN_ID,
  retractPostOp,
  signL2Operations,
  signL2Transaction,
  tombstoneContent
} from '@hiveio/lite-account';
import { describe, expect, it } from 'vitest';
import { GatewayError } from '../src/errors';
import {
  signedGateAccount,
  validateGraduationLink,
  validateRetract,
  validateTombstoneAttest
} from '../src/relay/validate';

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

describe('validateTombstoneAttest', () => {
  const key = generateKeyPair();
  const tombstone = tombstoneContent('alice', 'hello-world');
  const attest = (permlink: string, hash: string, wif = key.wif) =>
    signL2Transaction(
      l2SignedFields(
        'lite_posts',
        [attestPostOp({ author: 'brave-otter', l1Author: 'gate1', permlink, contentHash: hash })],
        l2Expiration(10, NOW)
      ),
      MAINNET_CHAIN_ID,
      [wif]
    );
  const base = {
    attester: 'brave-otter',
    l1_author: 'gate1',
    permlink: 're-alice-abc',
    retract_tx: retract('brave-otter', 'gate1', 're-alice-abc', key.wif)
  };
  const hash = contentHash(tombstone, MAINNET_CHAIN_ID);
  const check = (tx: ReturnType<typeof attest> | undefined) =>
    validateTombstoneAttest({ ...base, tombstone_attest_tx: tx }, tombstone, cfg, NOW);

  it('returns the signer of an attestation of the tombstone, any key, and undefined without one', () => {
    expect(check(attest('re-alice-abc', hash))).to.equal(key.publicKey);
    const otherKey = generateKeyPair();
    expect(check(attest('re-alice-abc', hash, otherKey.wif))).to.equal(otherKey.publicKey);
    expect(check(undefined)).to.equal(undefined);
  });
  it('answers invalid_request for other content or another post', () => {
    const otherContent = contentHash({ ...tombstone, body: 'not the tombstone' }, MAINNET_CHAIN_ID);
    for (const tx of [attest('re-alice-abc', otherContent), attest('re-alice-other', hash)]) {
      expect(() => check(tx))
        .to.throw(GatewayError)
        .with.property('code', 'invalid_request');
    }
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

describe('validateGraduationLink', () => {
  const key = generateKeyPair();
  const keys = {
    owner: generateKeyPair().publicKey,
    active: generateKeyPair().publicKey,
    posting: generateKeyPair().publicKey,
    memo: generateKeyPair().publicKey
  };
  const linkCfg = {
    chainId: MAINNET_CHAIN_ID,
    apps: cfg.apps,
    maxExpirationMinutes: 60,
    l2: { apps: {}, rate: { max: 1, windowMs: 1000 }, authorityRate: { max: 1, windowMs: 1000 } }
  };
  const signed = (args: JcsObject) => {
    const tx = signL2Operations(
      [{ method: 'link', args }],
      key.wif,
      'lite_account',
      l2Expiration(10, NOW),
      MAINNET_CHAIN_ID
    );
    return validateGraduationLink(tx, { ...tx }, linkCfg, NOW);
  };

  it('returns the new account and the keys the signed link carries, counted as a link', () => {
    const v = signed(linkOp('alice', 'alice-l1', keys).args);
    expect(v).to.include({ did: 'did:lite:alice', account: 'alice-l1', linkOps: 1 });
    expect(v.keys).to.deep.equal(keys);
    expect(v.signers).to.deep.equal([key.publicKey]);
  });

  it('answers invalid_request for a link without all four keys, or with others', () => {
    const { memo: _memo, ...three } = keys;
    for (const bad of [undefined, three, { ...keys, extra: keys.memo }, { ...keys, owner: 'not-a-key' }]) {
      const args = { name: 'alice', account: 'alice-l1', ...(bad === undefined ? {} : { keys: bad }) };
      expect(() => signed(args)).to.throw(GatewayError, /args\.keys/);
    }
  });
});
