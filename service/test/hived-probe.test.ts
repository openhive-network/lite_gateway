import { describe, expect, it } from 'vitest';
import { createHivedProbe } from '../src/chain/hived-probe';

const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const headAt = (ageS: number) => new Date(NOW - ageS * 1000).toISOString().slice(0, 19);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** A hived that answers get_dynamic_global_properties per `answer`, counting its calls. */
function fakeHived(answer: () => Response | Promise<Response>) {
  const calls: unknown[] = [];
  const fetchFn: typeof fetch = async (_url, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return answer();
  };
  return { fetchFn, calls };
}

const dgpo = (ageS: number) =>
  Response.json({ jsonrpc: '2.0', id: 1, result: { time: headAt(ageS), head_block_number: 7 } });

describe('hived probe', () => {
  it('answers from its cache and probes again only once the result is older than the TTL', async () => {
    let clock = NOW;
    const hived = fakeHived(() => dgpo(4));
    const probe = createHivedProbe('http://hived', { ttlMs: 15_000, fetchFn: hived.fetchFn, now: () => clock });
    expect(probe.status()).to.deep.equal({ ok: false, head_block_age_s: null, error: 'not probed yet' });
    await settle();
    expect(probe.status()).to.deep.equal({ ok: true, head_block_age_s: 4, stale: false });
    expect(hived.calls).to.deep.equal([
      { jsonrpc: '2.0', id: 1, method: 'database_api.get_dynamic_global_properties', params: {} }
    ]);
    clock += 14_000;
    probe.status();
    await settle();
    expect(hived.calls).to.have.length(1);
    clock += 1_000;
    probe.status();
    probe.status();
    await settle();
    expect(hived.calls).to.have.length(2);
  });

  it('does not wait for a probe in flight', async () => {
    let release: (r: Response) => void = () => undefined;
    const hived = fakeHived(() => new Promise<Response>((resolve) => (release = resolve)));
    const probe = createHivedProbe('http://hived', { fetchFn: hived.fetchFn, now: () => NOW });
    expect(probe.status().ok).to.equal(false);
    expect(probe.status().ok).to.equal(false);
    expect(hived.calls).to.have.length(1);
    release(await dgpo(1));
    await settle();
    expect(probe.status()).to.include({ ok: true, head_block_age_s: 1 });
  });

  it('reports a stale head without failing', async () => {
    const probe = createHivedProbe('http://hived', { fetchFn: fakeHived(() => dgpo(90)).fetchFn, now: () => NOW });
    probe.status();
    await settle();
    expect(probe.status()).to.deep.equal({ ok: true, head_block_age_s: 90, stale: true });
  });

  it('reports an unreachable, failing or nonsensical hived as not ok', async () => {
    const answers: [() => Response, string | RegExp][] = [
      [
        () => {
          throw new TypeError('fetch failed');
        },
        'fetch failed'
      ],
      [() => new Response('bad gateway', { status: 502 }), 'HTTP 502'],
      [() => Response.json({ jsonrpc: '2.0', id: 1, error: { message: 'boom' } }), /result/]
    ];
    for (const [answer, error] of answers) {
      const probe = createHivedProbe('http://hived', { fetchFn: fakeHived(answer).fetchFn, now: () => NOW });
      probe.status();
      await settle();
      const status = probe.status();
      expect(status).to.include({ ok: false, head_block_age_s: null });
      if (!status.ok) expect(status.error).to.match(typeof error === 'string' ? new RegExp(error) : error);
    }
  });
});
