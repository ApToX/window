import { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { AppProviders } from '../app/AppProviders';

/** Renders inside the app's providers, without retries or polling. */
export function renderWithProviders(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchInterval: false } },
  });
  return {
    queryClient,
    user: userEvent.setup(),
    ...render(<AppProviders queryClient={queryClient}>{ui}</AppProviders>),
  };
}

type Handler = (request: { url: URL; method: string; body: unknown }) => unknown;

/**
 * Stubs fetch with handlers keyed by "METHOD /api/path". A handler returns the JSON body
 * (status 200), or a Response for anything else, or a promise of either to hold the response
 * back. Returns the fetch spy.
 */
export function mockApi(routes: Record<string, Handler>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) {
      return Response.json({ message: `No mock for ${method} ${url.pathname}` }, { status: 404 });
    }
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const result = await handler({ url, method, body });
    return result instanceof Response ? result : Response.json(result);
  });
}
