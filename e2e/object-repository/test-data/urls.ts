/** The UI under test; the API is served from the same origin under `/api`. */
export const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:8080';

/** tcp-commander's TCP server, which the test endpoint devices connect to. */
export const TCP_SERVER = {
  HOST: process.env.E2E_TCP_HOST ?? 'localhost',
  PORT: Number(process.env.E2E_TCP_PORT ?? 4000),
};
