import type { FullConfig } from '@playwright/test';

/** Fails fast, with a hint, when the stack is not running. */
export default async function globalSetup(config: FullConfig): Promise<void> {
  const baseURL = config.projects[0]?.use.baseURL ?? 'http://localhost:8080';
  try {
    const response = await fetch(new URL('/api/health/live', baseURL));
    if (response.ok) {
      return;
    }
    throw new Error(`status ${response.status}`);
  } catch (error) {
    throw new Error(
      `Window is not reachable at ${baseURL} (${String(error)}). ` +
        'Start it with `docker compose up -d --build` before running the E2E tests.',
    );
  }
}
