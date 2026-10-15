import { describe, expect, it } from 'vitest';
import { noneCaptcha, turnstileCaptcha } from '../src/captcha';

describe('captcha verifiers', () => {
  it('none accepts everything and is not required', async () => {
    const c = noneCaptcha();
    expect(c.required).to.equal(false);
    expect(await c.verify(undefined, '1.2.3.4')).to.equal(true);
  });
  it('turnstile posts the token to siteverify and trusts only success:true', async () => {
    const calls: URLSearchParams[] = [];
    const ok = turnstileCaptcha('secret', async (_url, init) => {
      calls.push(init.body);
      return { json: async () => ({ success: init.body.get('response') === 'good' }) };
    });
    expect(ok.required).to.equal(true);
    expect(await ok.verify('good', '1.2.3.4')).to.equal(true);
    expect(await ok.verify('bad', '1.2.3.4')).to.equal(false);
    expect(await ok.verify(undefined, '1.2.3.4')).to.equal(false);
    expect(calls[0]?.get('secret')).to.equal('secret');
    expect(calls[0]?.get('remoteip')).to.equal('1.2.3.4');
    const down = turnstileCaptcha('secret', async () => {
      throw new Error('network');
    });
    expect(await down.verify('good', '1.2.3.4')).to.equal(false);
  });
});
