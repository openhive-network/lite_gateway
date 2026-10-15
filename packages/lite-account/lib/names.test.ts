import { describe, expect, it } from 'vitest';
import { generateLiteName, isGraduatableLiteName, isValidHiveAccountName, isValidLiteName, liteDid } from './names.js';
import { isValidPermlink, mintReplyPermlink } from './permlink.js';

describe('lite names and permlinks', () => {
  it('generates names valid under the app grammar', () => {
    for (let i = 0; i < 200; i++) expect(isValidLiteName(generateLiteName())).to.equal(true);
  });
  it('enforces the grammar', () => {
    expect(isValidLiteName('ab')).to.equal(false);
    expect(isValidLiteName('-abc')).to.equal(false);
    expect(isValidLiteName('abc-')).to.equal(false);
    expect(isValidLiteName('Abc')).to.equal(false);
    expect(isValidLiteName('a'.repeat(64))).to.equal(false);
    expect(isValidLiteName('brave-otter-4823')).to.equal(true);
    expect(liteDid('x-y')).to.equal('did:lite:x-y');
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
  it('tells graduatable lite names from lite-only ones', () => {
    expect(isGraduatableLiteName('brave-otter')).to.equal(true);
    expect(isGraduatableLiteName('4823-otter')).to.equal(false); // lite ok, L1 no (digit first)
    expect(isGraduatableLiteName('trusty-narwhal-9999')).to.equal(false); // lite ok, L1 no (>16)
  });
});
