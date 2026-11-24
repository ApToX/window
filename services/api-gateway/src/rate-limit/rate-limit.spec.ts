import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from './rate-limit.js';

describe('rateLimit', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const call = (limiter: ReturnType<typeof rateLimit>, ip: string, method = 'POST') => {
    const res = { setHeader: vi.fn(), status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    const next = vi.fn();
    limiter({ ip, method } as Request, res as unknown as Response, next as NextFunction);
    return { res, next };
  };

  it('answers 429 with Retry-After once an address used up its window', () => {
    vi.useFakeTimers({ now: 0 });
    const limiter = rateLimit(2, 60_000);

    expect(call(limiter, '10.0.0.1').next).toHaveBeenCalled();
    expect(call(limiter, '10.0.0.1').next).toHaveBeenCalled();
    vi.setSystemTime(20_000);
    const refused = call(limiter, '10.0.0.1');

    expect(refused.next).not.toHaveBeenCalled();
    expect(refused.res.status).toHaveBeenCalledWith(429);
    expect(refused.res.setHeader).toHaveBeenCalledWith('Retry-After', '40');
    expect(call(limiter, '10.0.0.2').next).toHaveBeenCalled();
  });

  it('starts counting again in the next window', () => {
    vi.useFakeTimers({ now: 0 });
    const limiter = rateLimit(1, 1_000);
    call(limiter, '10.0.0.1');

    vi.setSystemTime(1_000);

    expect(call(limiter, '10.0.0.1').next).toHaveBeenCalled();
  });

  it('never counts reads, and a limit of 0 is off', () => {
    const limiter = rateLimit(1, 60_000);
    const off = rateLimit(0, 60_000);

    for (let i = 0; i < 3; i++) {
      expect(call(limiter, '10.0.0.1', 'GET').next).toHaveBeenCalled();
      expect(call(off, '10.0.0.1').next).toHaveBeenCalled();
    }
  });
});
