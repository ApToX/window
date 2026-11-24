import type { RequestHandler } from 'express';

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Allows each client address `limit` writes per fixed window, then answers 429 with Retry-After
 * until the window ends. Reads are never counted; a limit of 0 turns it off. Counts reset for
 * every address at once, so memory holds one window's addresses at most.
 *
 * shortcut: counts are per process, so N gateway replicas allow N times the limit; move it to the
 * load balancer or a shared store when the gateway is scaled out.
 */
export function rateLimit(limit: number, windowMs: number): RequestHandler {
  let windowStart = Date.now();
  let counts = new Map<string, number>();

  return (req, res, next) => {
    if (limit <= 0 || READS.has(req.method)) {
      next();
      return;
    }

    const now = Date.now();
    if (now - windowStart >= windowMs) {
      windowStart = now;
      counts = new Map();
    }
    const address = req.ip ?? '';
    const count = (counts.get(address) ?? 0) + 1;
    counts.set(address, count);

    if (count <= limit) {
      next();
      return;
    }
    res.setHeader('Retry-After', String(Math.ceil((windowStart + windowMs - now) / 1000)));
    res.status(429).json({ statusCode: 429, message: 'Too many requests, retry later' });
  };
}
