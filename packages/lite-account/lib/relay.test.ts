import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelLiteQueued,
  getLiteQueueEntry,
  LiteRelayError,
  postLiteDelete,
  postLiteEdit,
  postLiteQueued,
  postLiteReply,
  postLiteRootPost,
  relayL2,
  type LiteDeleteRequest,
  type LiteEditRequest,
  type LiteReplyRequest
} from './relay.js';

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

const EDIT: LiteEditRequest = {
  attester: REQUEST.attester,
  l1_author: 'gate1',
  permlink: 're-alice-hello-world',
  comment: { ...REQUEST.comment, body: 'edited' },
  attest_tx: REQUEST.attest_tx
};
const DELETE: LiteDeleteRequest = {
  attester: REQUEST.attester,
  l1_author: 'gate1',
  permlink: 're-alice-hello-world',
  retract_tx: { ...REQUEST.attest_tx, operations: [{ method: 'retract_post', args: {} }] },
  tombstone_attest_tx: REQUEST.attest_tx
};

describe('postLiteEdit / postLiteDelete', () => {
  it('POST the edit as JSON and resolve with the on-chain location', async () => {
    const success = { ok: true, trx_id: 'e1', l1_author: 'gate1', permlink: 're-alice-hello-world' };
    const fetchSpy = stubFetch(jsonResponse(success));
    expect(await postLiteEdit('https://relay.example/edit', EDIT)).to.deep.equal(success);
    expect(fetchSpy).toHaveBeenCalledWith('https://relay.example/edit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(EDIT)
    });
  });

  it('POST the delete and resolve with the mode the gateway took', async () => {
    const success = { ok: true, trx_id: 'd1', l1_author: 'gate1', permlink: 're-alice-hello-world', mode: 'tombstone' };
    const fetchSpy = stubFetch(jsonResponse(success));
    expect(await postLiteDelete('https://relay.example/delete', DELETE)).to.deep.equal(success);
    expect(fetchSpy).toHaveBeenCalledWith('https://relay.example/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(DELETE)
    });
  });

  it("reject with the relay's error code, and map transport failures to relay_unavailable", async () => {
    stubFetch(jsonResponse({ ok: false, code: 'bad_signature', message: 'wrong key' }, 400));
    const refused = await rejectionOf(postLiteEdit('https://relay.example/edit', EDIT));
    expect(refused).to.be.instanceOf(LiteRelayError);
    expect(refused).to.include({ code: 'bad_signature', message: 'wrong key' });
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const offline = await rejectionOf(postLiteDelete('https://relay.example/delete', DELETE));
    expect(offline).to.include({ code: 'relay_unavailable', message: 'fetch failed' });
    vi.restoreAllMocks();
    stubFetch(new Response('<html>Bad Gateway</html>', { status: 502 }));
    const garbled = await rejectionOf(postLiteDelete('https://relay.example/delete', DELETE));
    expect(garbled).to.include({ code: 'relay_unavailable' });
    expect(garbled).to.have.property('message').that.contains('HTTP 502');
  });
});

const QUEUE_ID = '6f1c2c1e-2b8b-4a49-9b1f-0d3c5a7e9f10';
const QUEUED = {
  ok: false,
  code: 'queued',
  message: 'queued',
  queue_id: QUEUE_ID,
  due_at: '2026-10-19T12:05:00.000Z',
  retry_after_s: 300
};

describe('postLiteRootPost', () => {
  it('resolves with the on-chain location, or with the ticket of a queued post (202)', async () => {
    const success = { ok: true, trx_id: 'abc', l1_author: 'gate1', permlink: 'a-root-post-abc' };
    stubFetch(jsonResponse(success));
    expect(await postLiteRootPost('https://relay.example/post', REQUEST)).to.deep.equal(success);
    vi.restoreAllMocks();
    const fetchSpy = stubFetch(jsonResponse(QUEUED, 202));
    expect(await postLiteRootPost('https://relay.example/post', REQUEST)).to.deep.equal(QUEUED);
    expect(fetchSpy).toHaveBeenCalledWith('https://relay.example/post', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(REQUEST)
    });
  });

  it('rejects every other refusal; postLiteReply rejects a queued answer too', async () => {
    stubFetch(jsonResponse({ ok: false, code: 'rate_limited', message: 'slow down' }, 429));
    const refused = await rejectionOf(postLiteRootPost('https://relay.example/post', REQUEST));
    expect(refused).to.be.instanceOf(LiteRelayError);
    expect(refused).to.include({ code: 'rate_limited', message: 'slow down' });
    vi.restoreAllMocks();
    stubFetch(jsonResponse(QUEUED, 202));
    expect(await rejectionOf(postLiteReply(ENDPOINT, REQUEST))).to.include({ code: 'queued' });
  });
});

describe('queue entry calls', () => {
  it('GET the entry under the base URL, mapping an unknown id to its error', async () => {
    const entry = { ok: true, id: QUEUE_ID, state: 'queued', due_at: QUEUED.due_at, position: 2, retry_after_s: 60 };
    const fetchSpy = stubFetch(jsonResponse(entry));
    expect(await getLiteQueueEntry('https://relay.example/gw/', QUEUE_ID)).to.deep.equal(entry);
    expect(fetchSpy).toHaveBeenCalledWith(`https://relay.example/gw/queue/${QUEUE_ID}`, undefined);
    vi.restoreAllMocks();
    stubFetch(jsonResponse({ ok: false, code: 'not_found', message: 'no queued root post with that id' }, 404));
    expect(await rejectionOf(getLiteQueueEntry('https://relay.example/gw', QUEUE_ID))).to.include({
      code: 'not_found'
    });
  });

  it('POST a ready entry with an empty body or the re-signed request', async () => {
    const success = { ok: true, trx_id: 'q1', l1_author: 'gate2', permlink: 'a-root-post-abc' };
    const fetchSpy = stubFetch(jsonResponse(success));
    expect(await postLiteQueued('https://relay.example', QUEUE_ID)).to.deep.equal(success);
    expect(fetchSpy).toHaveBeenLastCalledWith(`https://relay.example/queue/${QUEUE_ID}/post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    fetchSpy.mockResolvedValue(jsonResponse(success));
    await postLiteQueued('https://relay.example', QUEUE_ID, REQUEST);
    expect(fetchSpy).toHaveBeenLastCalledWith(`https://relay.example/queue/${QUEUE_ID}/post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(REQUEST)
    });
    fetchSpy.mockResolvedValue(jsonResponse({ ok: false, code: 'queue_resign_required', message: 'sign' }, 409));
    expect(await rejectionOf(postLiteQueued('https://relay.example', QUEUE_ID))).to.include({
      code: 'queue_resign_required'
    });
  });

  it('DELETE to cancel, without a body', async () => {
    const cancelled = { ok: true, id: QUEUE_ID, state: 'cancelled', due_at: QUEUED.due_at, reason: 'cancelled' };
    const fetchSpy = stubFetch(jsonResponse(cancelled));
    expect(await cancelLiteQueued('https://relay.example', QUEUE_ID)).to.deep.equal(cancelled);
    expect(fetchSpy).toHaveBeenCalledWith(`https://relay.example/queue/${QUEUE_ID}`, { method: 'DELETE' });
  });
});

describe('relayL2', () => {
  it("POSTs { tx, client_id } to the gateway's /l2 and resolves with the gate's trx, or rejects with its code", async () => {
    const relayed = { ok: true, trx_id: 'abc', gate: 'gate1', app: 'lite_social' };
    const fetchSpy = stubFetch(jsonResponse(relayed, 202));
    const tx = REQUEST.attest_tx;
    expect(await relayL2('https://relay.example/', tx, 'c1')).to.deep.equal(relayed);
    expect(fetchSpy).toHaveBeenCalledWith('https://relay.example/l2', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tx, client_id: 'c1' })
    });
    fetchSpy.mockResolvedValue(jsonResponse({ ok: false, code: 'auth_failed', message: 'not the posting key' }, 403));
    const error = await rejectionOf(relayL2('https://relay.example', tx));
    expect(error).to.be.instanceOf(LiteRelayError);
    expect(error).to.include({ code: 'auth_failed', message: 'not the posting key' });
    expect(fetchSpy).toHaveBeenLastCalledWith('https://relay.example/l2', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tx })
    });
  });
});
