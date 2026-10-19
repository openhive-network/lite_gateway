import { describe, expect, it } from 'vitest';
import { isValidPermlink, mintPermlink, mintReplyPermlink, mintRootPermlink } from './permlink.js';

const HASH = 'abcdef0123456789';

function titleSlugOf(permlink: string): string {
  const m = /^(.*)-abcdef[a-z0-9]{4}$/.exec(permlink);
  expect(m, permlink).to.not.equal(null);
  return m?.[1] ?? '';
}

describe('root post permlinks', () => {
  it('slugs a plain title and suffixes hash6 + rand4', () => {
    const p = mintRootPermlink('a lite root post', HASH);
    expect(p).to.match(/^a-lite-root-post-abcdef[a-z0-9]{4}$/);
    expect(mintRootPermlink('a lite root post', HASH)).to.not.equal(p);
  });

  it('lower-cases and collapses punctuation, unicode and separator runs', () => {
    expect(titleSlugOf(mintRootPermlink('Hello, World!', HASH))).to.equal('hello-world');
    expect(titleSlugOf(mintRootPermlink('  --Café   au  lait--  ', HASH))).to.equal('caf-au-lait');
    expect(titleSlugOf(mintRootPermlink('Ünïcode → test ✓ 2026', HASH))).to.equal('n-code-test-2026');
    expect(titleSlugOf(mintRootPermlink('a___b...c d', HASH))).to.equal('a-b-c-d');
  });

  it('falls back to hash6 + rand4 when the title slugs to nothing', () => {
    for (const title of ['', '   ', '!?.,;:', 'привет мир', '日本語']) {
      expect(mintRootPermlink(title, HASH), title).to.match(/^abcdef[a-z0-9]{4}$/);
    }
  });

  it('caps the slug at 60 chars without a trailing separator', () => {
    expect(titleSlugOf(mintRootPermlink('x'.repeat(100), HASH))).to.equal('x'.repeat(60));
    // the 60th slug character is the separator before "tail": the cap must not leave it dangling
    const atBoundary = mintRootPermlink(`${'y'.repeat(59)} tail`, HASH);
    expect(titleSlugOf(atBoundary)).to.equal('y'.repeat(59));
    expect(atBoundary).to.not.contain('--');
  });

  it('every minted root permlink is a valid L1 permlink with no leading or trailing separator', () => {
    for (const title of [
      'a lite root post',
      'Hello, World!',
      '',
      '---',
      '日本語',
      'z'.repeat(300),
      `${'q'.repeat(59)}!`
    ]) {
      const p = mintRootPermlink(title, HASH);
      expect(isValidPermlink(p), title).to.equal(true);
      expect(p.startsWith('-') || p.endsWith('-'), title).to.equal(false);
      expect(p.startsWith('re-'), title).to.equal(false);
    }
  });
});

describe('mintPermlink dispatch', () => {
  it('a root post (empty parent_author) gets the title-slug form', () => {
    const p = mintPermlink({ parent_author: '', parent_permlink: 'lite-test', title: 'lite test' }, HASH);
    expect(p).to.match(/^lite-test-abcdef[a-z0-9]{4}$/);
  });

  it('a reply keeps the re- form, ignoring its title', () => {
    const p = mintPermlink({ parent_author: 'alice', parent_permlink: 'hello-world', title: 'ignored' }, HASH);
    expect(p).to.match(/^re-alice-hello-world-abcdef[a-z0-9]{4}$/);
    expect(isValidPermlink(p)).to.equal(true);
  });

  it('the reply form is unchanged', () => {
    expect(mintReplyPermlink('Alice.Smith', 'Hello World!', HASH)).to.match(
      /^re-alice-smith-hello-world-abcdef[a-z0-9]{4}$/
    );
  });
});
