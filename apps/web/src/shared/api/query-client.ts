import { QueryClient } from '@tanstack/react-query';

/** Lists refresh every 10 s so endpoint states and elimination results stay current. */
export const REFRESH_INTERVAL_MS = 10_000;

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      // One retry: with the 15 s request timeout, a dead server shows its error in about 30 s.
      queries: { refetchInterval: REFRESH_INTERVAL_MS, staleTime: 5_000, retry: 1 },
    },
  });
}
