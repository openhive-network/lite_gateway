import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { gatewayUrlToPublish, planGateRegistration } from '../src/chain/register-gate';
import type { Queryable } from '../src/db/client';

const URL_A = 'https://api.hive.blog/lite-gateway-api';
const URL_B = 'https://peerverity.example/lite-gateway-api';

function isRows<R>(_rows: unknown[]): _rows is R[] {
  return true;
}

describe('planGateRegistration', () => {
  it('registers an unindexed account, with the URL when there is one', () => {
    expect(planGateRegistration(undefined, URL_A)).to.deep.equal({ outcome: 'broadcast', gatewayUrl: URL_A });
    expect(planGateRegistration(undefined, undefined)).to.deep.equal({ outcome: 'broadcast', gatewayUrl: undefined });
  });
  it('re-registers when the indexed URL differs or is missing', () => {
    expect(planGateRegistration({ registeredBlock: 7, gatewayUrl: URL_B }, URL_A)).to.deep.equal({
      outcome: 'url_updated',
      gatewayUrl: URL_A
    });
    expect(planGateRegistration({ registeredBlock: 7, gatewayUrl: null }, URL_A)).to.deep.equal({
      outcome: 'url_updated',
      gatewayUrl: URL_A
    });
  });
  it('leaves an account alone when its URL matches, or when there is no URL to publish', () => {
    expect(planGateRegistration({ registeredBlock: 7, gatewayUrl: URL_A }, URL_A)).to.deep.equal({
      outcome: 'already_registered'
    });
    expect(planGateRegistration({ registeredBlock: 7, gatewayUrl: URL_B }, undefined)).to.deep.equal({
      outcome: 'already_registered'
    });
    expect(planGateRegistration({ registeredBlock: 7, gatewayUrl: null }, undefined)).to.deep.equal({
      outcome: 'already_registered'
    });
  });
});

describe('gatewayUrlToPublish', () => {
  /** lite_posts.bridge_gates with the gateway_url column, without it, or not installed (null). */
  const db = (hasColumn: boolean | null): Queryable => ({
    query: async <R>(): Promise<R[]> => {
      const rows = [{ has_table: hasColumn !== null, has_column: hasColumn === true }];
      return isRows<R>(rows) ? rows : [];
    }
  });
  const logger = () => {
    const log = pino({ level: 'silent' });
    return { log, warn: vi.spyOn(log, 'warn') };
  };

  it('publishes an absolute http(s) URL when lite_posts indexes it, without a warning', async () => {
    const { log, warn } = logger();
    expect(await gatewayUrlToPublish(db(true), URL_A, log)).to.equal(URL_A);
    expect(await gatewayUrlToPublish(db(true), 'http://127.0.0.1:3000', log)).to.equal('http://127.0.0.1:3000');
    expect(warn).not.toHaveBeenCalled();
  });
  it('publishes nothing for a relative or non-http URL and warns once naming the setting', async () => {
    for (const url of ['/lite-gateway-api', 'ftp://host/x', 'api.hive.blog/lite-gateway-api']) {
      const { log, warn } = logger();
      expect(await gatewayUrlToPublish(db(true), url, log)).to.equal(undefined);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[1])).to.contain('LITE_GATEWAY_PUBLIC_URL');
    }
  });
  it('publishes nothing for a URL that new URL() accepts but lite_posts would store as NULL', async () => {
    const tooLong = `https://gw.example/${'a'.repeat(512 - 'https://gw.example/'.length + 1)}`;
    const refused: [string, string][] = [
      ['http:gw.example/api', 'not an absolute http(s) URL'],
      [` ${URL_A}`, 'not an absolute http(s) URL'],
      [`${URL_A} `, 'not an absolute http(s) URL'],
      ['https://gw.example/a b', 'not an absolute http(s) URL'],
      [tooLong, 'longer than 512 bytes']
    ];
    for (const [url, why] of refused) {
      expect(new URL(url).protocol).to.match(/^https?:$/);
      const { log, warn } = logger();
      expect(await gatewayUrlToPublish(db(true), url, log)).to.equal(undefined);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[1])).to.contain('LITE_GATEWAY_PUBLIC_URL').and.to.contain(why);
    }
  });
  it('publishes the exact configured string up to 512 bytes, scheme in any case', async () => {
    const longest = `https://gw.example/${'a'.repeat(512 - 'https://gw.example/'.length)}`;
    for (const url of [longest, 'HTTPS://gw.example/api', 'https://gw.example?x=1', 'https://[::1]:8080/a#b']) {
      const { log, warn } = logger();
      expect(await gatewayUrlToPublish(db(true), url, log)).to.equal(url);
      expect(warn).not.toHaveBeenCalled();
    }
  });
  it('publishes nothing to a lite_posts without the gateway_url column and warns once naming the upgrade', async () => {
    const { log, warn } = logger();
    expect(await gatewayUrlToPublish(db(false), URL_A, log)).to.equal(undefined);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[1])).to.contain('upgrade lite_posts');
  });
  it('still publishes when lite_posts is not installed at all', async () => {
    const { log, warn } = logger();
    expect(await gatewayUrlToPublish(db(null), URL_A, log)).to.equal(URL_A);
    expect(warn).not.toHaveBeenCalled();
  });
});
