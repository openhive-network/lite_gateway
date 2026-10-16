import { describe, expect, it } from 'vitest';
import { generateLiteName, isGraduatableLiteName, isValidHiveAccountName, isValidLiteName, liteDid } from './names.js';
import { isValidPermlink, mintReplyPermlink } from './permlink.js';

describe('lite names and permlinks', () => {
  it('generates names valid under the app grammar (= L1 grammar, <= 16 chars)', () => {
    for (let i = 0; i < 500; i++) {
      const name = generateLiteName();
      expect(isValidLiteName(name), name).to.equal(true);
      expect(isValidHiveAccountName(name), name).to.equal(true);
      expect(name.length, name).to.be.at.most(16);
    }
  });
  it('enforces the grammar (hived check_account_name)', () => {
    expect(isValidLiteName('ab')).to.equal(false);
    expect(isValidLiteName('-abc')).to.equal(false);
    expect(isValidLiteName('abc-')).to.equal(false);
    expect(isValidLiteName('Abc')).to.equal(false);
    expect(isValidLiteName('4823-otter')).to.equal(false); // digit first
    expect(isValidLiteName('brave-otter-4823')).to.equal(true); // exactly 16 chars
    expect(isValidLiteName('seventeen-chars-x')).to.equal(false); // > 16
    expect(isValidLiteName('ab.cde')).to.equal(false); // segment < 3
    expect(isValidLiteName('brave-otter-482')).to.equal(true);
    expect(isValidLiteName('dotted.acct')).to.equal(true);
    expect(isValidLiteName('sixteen-chars-ok')).to.equal(true);
    expect(liteDid('x-y-z')).to.equal('did:lite:x-y-z');
  });
  it('mints valid, prefixed, unique reply permlinks', () => {
    const a = mintReplyPermlink('Alice.Smith', 'Hello World!', 'abcdef0123');
    const b = mintReplyPermlink('Alice.Smith', 'Hello World!', 'abcdef0123');
    expect(isValidPermlink(a)).to.equal(true);
    expect(a.startsWith('re-alice-smith-hello-world-abcdef')).to.equal(true);
    expect(a).to.not.equal(b);
  });
});

describe('L1 account-name grammar (hived check_account_name)', () => {
  it('accepts hived-valid names', () => {
    for (const n of ['abc', 'alice', 'a-b-c', 'abc.def', 'a1b.c2d.e3f', 'sixteen-chars-ok']) {
      expect(isValidHiveAccountName(n), n).to.equal(true);
    }
  });
  it('rejects names hived rejects', () => {
    for (const n of ['ab', '1abc', 'abc-', '-abc', 'ab.cde', 'abc.', 'Abc', 'a_b_c', 'seventeen-chars-x']) {
      expect(isValidHiveAccountName(n), n).to.equal(false);
    }
  });
  it('every valid lite name is graduatable (the grammars coincide)', () => {
    for (const n of ['brave-otter', 'brave-otter-482', 'abc.def']) expect(isGraduatableLiteName(n), n).to.equal(true);
    for (const n of ['4823-otter', 'trusty-narwhal-9999']) expect(isGraduatableLiteName(n), n).to.equal(false);
  });
});
