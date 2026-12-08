import { afterEach, describe, expect, it, vi } from 'vitest';
import { graduate, linkOp, readGraduation, type LiteGraduateRequest } from './graduation.js';
import { LiteRelayError } from './http.js';

const GATEWAY = 'https://gw.example/lite-gateway-api/';
const KEYS = { owner: 'STM1', active: 'STM2', posting: 'STM3', memo: 'STM4' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('graduation', () => {
  it('builds the lite_account link operation carrying the new account keys', () => {
    expect(linkOp('alice', 'alice-l1', KEYS)).to.deep.equal({
      method: 'link',
      args: { name: 'alice', account: 'alice-l1', keys: KEYS }
    });
  });

  it('reads a name’s eligibility from /names/{name}/graduation', async () => {
    const view = {
      ok: true,
      name: 'alice',
      eligible: false,
      reason: 'below_threshold',
      policy: 'rewards',
      rewards_hbd: 1.5,
      threshold_hbd: 3,
      linked_account: null
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(view));
    expect(await readGraduation(GATEWAY, 'alice')).to.deep.equal(view);
    expect(fetchSpy).toHaveBeenCalledWith('https://gw.example/lite-gateway-api/names/alice/graduation', undefined);
  });

  it('POSTs /graduate and rejects with the gateway’s error code', async () => {
    const request: LiteGraduateRequest = {
      tx: {
        app: 'lite_account',
        version: 1,
        operations: [linkOp('alice', 'alice', KEYS)],
        expiration: 'x',
        signatures: []
      }
    };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ ok: false, code: 'not_eligible', message: 'below the threshold' }, 403));
    const error = await graduate(GATEWAY, request).catch((e: unknown) => e);
    expect(error).to.be.instanceOf(LiteRelayError);
    expect(error).to.include({ code: 'not_eligible', message: 'below the threshold' });
    expect(fetchSpy).toHaveBeenCalledWith('https://gw.example/lite-gateway-api/graduate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request)
    });
  });
});
