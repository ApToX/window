import { type ConfigType, registerAs } from '@nestjs/config';
import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);
const ms = z.coerce.number().int().positive();
const text = z.string().min(1);
const count = z.coerce.number().int().min(0);
/**
 * Origin only: paths are absolute (`/endpoints`), so a path, query or fragment in the base URL
 * would be dropped; credentials are refused too.
 */
const origin = z
  .url({ protocol: /^https?$/ })
  .refine(
    (url) => new URL(url).href === `${new URL(url).origin}/`,
    'must be an origin without a path, query, fragment or credentials',
  );
/** Express `trust proxy`: true/false, a hop count, or addresses and ranges (`loopback, 10.0.0.0/8`). */
const trustProxy = text.transform((value): boolean | number | string => {
  if (value === 'true' || value === 'false') {
    return value === 'true';
  }
  return /^\d+$/.test(value) ? Number(value) : value;
});

const envSchema = z.object({
  PORT: port.default(3000),
  RABBITMQ_URL: text.default('amqp://localhost:5672'),
  STATE_MANAGER_URL: origin.default('http://localhost:3001'),
  HASH_ANALYZER_URL: origin.default('http://localhost:3002'),
  TCP_COMMANDER_URL: origin.default('http://localhost:3003'),
  WEB_ORIGIN: text.default('http://localhost:5173'),
  PUBLISH_TIMEOUT_MS: ms.default(5_000),
  UPSTREAM_TIMEOUT_MS: ms.default(10_000),
  TRUST_PROXY: trustProxy.optional(),
  RATE_LIMIT_WINDOW_MS: ms.default(60_000),
  SCAN_RESULTS_RATE_LIMIT: count.default(600),
  UI_WRITE_RATE_LIMIT: count.default(600),
});

/** Runtime settings, read once from the environment; an invalid value stops the service at boot. */
export const gatewayConfig = registerAs('gateway', () => {
  const env = envSchema.parse(process.env);
  return {
    port: env.PORT,
    rabbitmqUrl: env.RABBITMQ_URL,
    /** Internal base URL of state-manager's read API. */
    stateManagerUrl: env.STATE_MANAGER_URL,
    /** Internal base URL of hash-analyzer's list API. */
    hashAnalyzerUrl: env.HASH_ANALYZER_URL,
    /** Internal base URL of tcp-commander, which queues scan commands. */
    tcpCommanderUrl: env.TCP_COMMANDER_URL,
    webOrigin: env.WEB_ORIGIN,
    /** How long a request waits for the broker to confirm before answering 503. */
    publishTimeoutMs: env.PUBLISH_TIMEOUT_MS,
    /** How long a UI request waits for the upstream service before answering 504. */
    upstreamTimeoutMs: env.UPSTREAM_TIMEOUT_MS,
    /**
     * Express `trust proxy`: which proxies' X-Forwarded-For names the client address that rate
     * limits count by. Unset trusts none, so every client behind one proxy shares its address.
     */
    trustProxy: env.TRUST_PROXY,
    /** Writes allowed per client address and window; 0 turns a limit off. */
    rateLimit: {
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      /** POST /api/scan-results. */
      scanResults: env.SCAN_RESULTS_RATE_LIMIT,
      /** Scan requests and malicious-list changes from the UI. */
      uiWrites: env.UI_WRITE_RATE_LIMIT,
    },
  };
});

export type GatewayConfig = ConfigType<typeof gatewayConfig>;
