/** Settings, from the environment; see the header of chaos.mjs. */
const env = process.env;
const number = (name, fallback) => Number(env[name] ?? fallback);
const list = (name, fallback) => (env[name] ?? fallback).split(',');

export const config = {
  apiUrl: env.API_URL ?? 'http://localhost:3000/api',
  tcpHost: env.TCP_HOST ?? 'localhost',
  tcpPort: number('TCP_PORT', 4000),
  endpoints: number('ENDPOINTS', 8),
  durationS: number('DURATION_S', 120),
  faultEveryS: number('FAULT_EVERY_S', 8),
  settleS: number('SETTLE_S', 180),
  minDownS: number('MIN_DOWN_S', 2),
  maxDownS: number('MAX_DOWN_S', 12),
  targets: list(
    'TARGETS',
    'state-manager,hash-analyzer,tcp-commander,api-gateway,rabbitmq,postgres',
  ),
  actions: list('ACTIONS', 'kill,restart,pause,refuse'),
  seed: number('SEED', Date.now() % 1_000_000),
};
