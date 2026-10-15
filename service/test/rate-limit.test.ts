import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/rate-limit';

describe('RateLimiter', () => {
  it('allows up to max hits per window and frees them as the window slides', () => {
    const limiter = new RateLimiter();
    const limit = { max: 2, windowMs: 1000 };
    expect(limiter.allow('k', limit, 0)).to.equal(true);
    expect(limiter.allow('k', limit, 1)).to.equal(true);
    expect(limiter.allow('k', limit, 2)).to.equal(false);
    expect(limiter.allow('k', limit, 1001)).to.equal(true); // the hit at t=0 has expired
    expect(limiter.allow('other', limit, 2)).to.equal(true);
  });
});
