import { QueryClient } from '@tanstack/react-query';

/** Lists refresh every 10 s so endpoint states and elimination results stay current. */
export const REFRESH_INTERVAL_MS = 10_000;

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { refetchInterval: REFRESH_INTERVAL_MS, staleTime: 5_000, retry: 1 },
    },
  });
}
