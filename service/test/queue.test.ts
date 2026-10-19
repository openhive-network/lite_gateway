import { buildLiteReplyRequest, contentHash, createLiteIdentity, MAINNET_CHAIN_ID } from '@hiveio/lite-account';
import { describe, expect, it } from 'vitest';
import type { QueueRow } from '../src/db/root-queue';
import { GatewayError } from '../src/errors';
import { dequeueRequest, estimateDueAt } from '../src/relay/queue';

const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const at = (offsetS: number) => new Date(NOW + offsetS * 1000);

describe('estimateDueAt', () => {
  it("takes the position-th of the gates' merged slot streams", () => {
    const busy = { lastRootPostAt: at(-5), reservedUntil: null };
    expect(estimateDueAt([busy], 1, 20, NOW)).to.deep.equal(at(15));
    expect(estimateDueAt([busy], 3, 20, NOW)).to.deep.equal(at(55));
    const neverUsed = { lastRootPostAt: null, reservedUntil: null };
    const longFree = { lastRootPostAt: at(-3600), reservedUntil: null };
    expect(estimateDueAt([busy, neverUsed], 1, 20, NOW)).to.deep.equal(at(0));
    expect(estimateDueAt([busy, neverUsed], 2, 20, NOW)).to.deep.equal(at(15));
    expect(estimateDueAt([longFree], 2, 20, NOW)).to.deep.equal(at(20));
  });
  it('counts a reserved gate from the end of its reservation', () => {
    const reserved = { lastRootPostAt: null, reservedUntil: at(10) };
    const busy = { lastRootPostAt: at(-5), reservedUntil: null };
    expect(estimateDueAt([reserved], 1, 20, NOW)).to.deep.equal(at(30));
    expect([1, 2, 3].map((p) => estimateDueAt([reserved, busy], p, 20, NOW))).to.deep.equal([at(15), at(30), at(35)]);
  });
  it('has no estimate without gates', () => {
    expect(estimateDueAt([], 1, 20, NOW)).to.equal(undefined);
  });
});

const IDENTITY = { ...createLiteIdentity('brave-otter'), registered: true };
const COMMENT = { parent_author: '', parent_permlink: 'test', title: 'Queued post', body: 'root body', tags: ['test'] };

function signFor(gateAccount: string, opts: { expirationMinutes?: number; body?: string; name?: string } = {}) {
  const identity = opts.name ? { ...createLiteIdentity(opts.name), registered: true } : IDENTITY;
  return buildLiteReplyRequest({
    identity,
    gateAccount,
    chainId: MAINNET_CHAIN_ID,
    comment: { ...COMMENT, body: opts.body ?? COMMENT.body },
    nowMs: NOW,
    expirationMinutes: opts.expirationMinutes ?? 10
  }).request;
}

function row(overrides: Partial<QueueRow> = {}): QueueRow {
  const request = signFor('gate1');
  return {
    queue_id: '6f1c2c1e-2b8b-4a49-9b1f-0d3c5a7e9f10',
    did: 'did:lite:brave-otter',
    pool: 'default',
    request,
    permlink: String(request.attest_tx.operations[0]?.args.permlink),
    content_hash: contentHash(COMMENT, MAINNET_CHAIN_ID),
    state: 'ready',
    due_at: at(-1),
    gate_account: 'gate1',
    ready_at: at(-1),
    ready_until: at(60),
    trx_id: null,
    reason: null,
    created_at: at(-30),
    position: null,
    ...overrides
  };
}

function refusal(fn: () => unknown): GatewayError {
  try {
    fn();
  } catch (error) {
    if (error instanceof GatewayError) return error;
    throw error;
  }
  throw new Error('expected a GatewayError');
}

describe('dequeueRequest', () => {
  it('posts only a ready entry inside its window', () => {
    const waiting: QueueRow['state'][] = ['queued', 'done', 'cancelled'];
    for (const state of waiting) {
      const e = refusal(() => dequeueRequest(row({ state }), {}, MAINNET_CHAIN_ID, NOW));
      expect(e).to.include({ code: 'queue_not_ready', status: 409 });
      expect(e.message).to.contain(state);
    }
    const expired = row({ state: 'expired', reason: 'sign_window_elapsed' });
    expect(refusal(() => dequeueRequest(expired, {}, MAINNET_CHAIN_ID, NOW))).to.include({
      code: 'queue_expired',
      status: 410
    });
    const elapsed = row({ ready_until: at(-1) });
    expect(refusal(() => dequeueRequest(elapsed, {}, MAINNET_CHAIN_ID, NOW))).to.include({ code: 'queue_expired' });
  });

  it('reuses the stored request for an empty body only if its attestation fits the reserved gate', () => {
    const fits = row();
    expect(dequeueRequest(fits, {}, MAINNET_CHAIN_ID, NOW)).to.deep.equal(fits.request);
    expect(dequeueRequest(fits, undefined, MAINNET_CHAIN_ID, NOW)).to.deep.equal(fits.request);
    const otherGate = row({ gate_account: 'gate2' });
    expect(refusal(() => dequeueRequest(otherGate, {}, MAINNET_CHAIN_ID, NOW))).to.include({
      code: 'queue_resign_required',
      status: 409
    });
    const expiringSoon = row({ request: signFor('gate1', { expirationMinutes: 0.25 }) });
    expect(refusal(() => dequeueRequest(expiringSoon, {}, MAINNET_CHAIN_ID, NOW))).to.include({
      code: 'queue_resign_required'
    });
  });

  it('takes a request re-signed for the reserved gate over the same content by the same attester', () => {
    const entry = row({ gate_account: 'gate2' });
    const resigned = signFor('gate2');
    expect(dequeueRequest(entry, resigned, MAINNET_CHAIN_ID, NOW)).to.deep.equal(resigned);
    const cases = [
      { body: signFor('gate2', { body: 'other words' }), message: /queued content/ },
      { body: signFor('gate2', { name: 'calm-heron' }), message: /attester/ },
      { body: signFor('gate1'), message: /reserved gate gate2/ },
      { body: { attester: 'brave-otter' }, message: /.+/ }
    ];
    for (const { body, message } of cases) {
      const e = refusal(() => dequeueRequest(entry, body, MAINNET_CHAIN_ID, NOW));
      expect(e).to.include({ code: 'invalid_request', status: 400 });
      expect(e.message).to.match(message);
    }
  });
});
