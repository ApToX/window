import type { ExecutionContext } from '@nestjs/common';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';
import type { Request } from 'express';
import type { GatewayConfig } from '../config/gateway.config.js';

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

type Budget = 'scanResults' | 'uiWrites';

function requestOf(context: ExecutionContext): Request {
  return context.switchToHttp().getRequest<Request>();
}

function budgetOf(context: ExecutionContext): Budget {
  return requestOf(context).path.startsWith('/api/scan-results') ? 'scanResults' : 'uiWrites';
}

/**
 * shortcut: the default in-memory storage counts per process, so N gateway replicas allow N times
 * the limit; give ThrottlerModule a shared storage (e.g. Redis) when the gateway is scaled out.
 */
export function throttlerOptions({ rateLimit }: GatewayConfig): ThrottlerModuleOptions {
  const limitOf = (context: ExecutionContext) => rateLimit[budgetOf(context)];
  return {
    errorMessage: 'Too many requests, retry later',
    // One unnamed throttler: a named one would answer `Retry-After-<name>`, which clients don't read.
    throttlers: [
      {
        ttl: rateLimit.windowMs,
        limit: limitOf,
        skipIf: (context) => READS.has(requestOf(context).method) || limitOf(context) <= 0,
        // One key per budget and address, so all UI writes of an address share one budget.
        generateKey: (context, tracker) => `${budgetOf(context)}:${tracker}`,
      },
    ],
  };
}
