import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiteRelayError, postLiteReply, type LiteReplyRequest } from './relay.js';

const ENDPOINT = 'https://relay.example/api/lite-reply';
const REQUEST: LiteReplyRequest = {
  attester: 'brave-otter-4823',
  comment: { parent_author: 'alice', parent_permlink: 'hello-world', title: '', body: 'Nice post! 🚀', tags: [] },
  attest_tx: {
    app: 'lite_posts',
    version: 1,
    operations: [{ method: 'attest_post', args: { permlink: 're-alice-hello-world' } }],
    expiration: '2026-09-30T12:10:00',
    signatures: ['sig']
  },
  client_id: 'c1'
};

function stubFetch(response: Response) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('postLiteReply', () => {
  it('POSTs the request as JSON and resolves with the on-chain location', async () => {
    const success = { ok: true, trx_id: 'abc123', l1_author: 'gate1', permlink: 're-alice-hello-world' };
    const fetchSpy = stubFetch(jsonResponse(success));
    expect(await postLiteReply(ENDPOINT, REQUEST)).to.deep.equal(success);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(REQUEST)
    });
  });

  it("rejects with the relay's error code and message", async () => {
    stubFetch(jsonResponse({ ok: false, code: 'permlink_taken', message: 'permlink already used' }, 409));
    const error = await rejectionOf(postLiteReply(ENDPOINT, REQUEST));
    expect(error).to.be.instanceOf(LiteRelayError);
    expect(error).to.include({ code: 'permlink_taken', message: 'permlink already used' });
  });

  it('maps a network failure to relay_unavailable carrying the error message', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const error = await rejectionOf(postLiteReply(ENDPOINT, REQUEST));
    expect(error).to.be.instanceOf(LiteRelayError);
    expect(error).to.include({ code: 'relay_unavailable', message: 'fetch failed' });
  });

  it('maps a non-JSON body to relay_unavailable naming the HTTP status', async () => {
    stubFetch(new Response('<html>Bad Gateway</html>', { status: 502 }));
    const error = await rejectionOf(postLiteReply(ENDPOINT, REQUEST));
    expect(error).to.be.instanceOf(LiteRelayError);
    expect(error).to.include({ code: 'relay_unavailable' });
    expect(error).to.have.property('message').that.contains('HTTP 502');
  });

  it('maps a JSON body without an ok field to relay_unavailable naming the HTTP status', async () => {
    stubFetch(jsonResponse({ error: 'internal' }, 500));
    const error = await rejectionOf(postLiteReply(ENDPOINT, REQUEST));
    expect(error).to.be.instanceOf(LiteRelayError);
    expect(error).to.include({ code: 'relay_unavailable' });
    expect(error).to.have.property('message').that.contains('HTTP 500');
  });

  it('rejects with an Error subclass named LiteRelayError', async () => {
    stubFetch(jsonResponse({ ok: false, code: 'rate_limited', message: 'slow down' }, 429));
    const error = await rejectionOf(postLiteReply(ENDPOINT, REQUEST));
    expect(error).to.be.instanceOf(LiteRelayError);
    expect(error).to.be.instanceOf(Error);
    expect(error).to.have.property('name', 'LiteRelayError');
  });
});
