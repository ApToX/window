import { act, render, screen, waitFor, within } from '@testing-library/react';
import {
  CommunicationType,
  EliminationStatus,
  EndpointState,
  type EndpointSummary,
} from '@window/contracts';
import type { ComponentProps } from 'react';
import { mockApi, renderWithProviders } from '../../test/render';
import { EndpointsTable } from './components/EndpointsTable';
import { EndpointsPage } from './EndpointsPage';

// Each endpoint row renders one copy button with its UUID, so this counts renders per row.
const copyButtonRenders = vi.hoisted(() => new Map<string, number>());
vi.mock('../../shared/components/CopyButton', async (importOriginal) => {
  const { CopyButton } =
    await importOriginal<typeof import('../../shared/components/CopyButton')>();
  return {
    CopyButton: (props: ComponentProps<typeof CopyButton>) => {
      copyButtonRenders.set(props.value, (copyButtonRenders.get(props.value) ?? 0) + 1);
      return <CopyButton {...props} />;
    },
  };
});

const UUID = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const NEWCOMER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const HASH = '44d88612fea8a8f36de82e1278abb02f';

const endpoint: EndpointSummary = {
  uuid: UUID,
  state: EndpointState.Unstable,
  lastSeenAt: '2026-11-02T10:00:00.000Z',
  nextExpectedAt: '2026-11-02T10:05:00.000Z',
  connected: false,
  threatsCount: 1,
  lastCommunicationType: CommunicationType.Rest,
  scanRequestedAt: null,
};

/** Registered over TCP: connected, and has not said when it will report. */
const newcomer: EndpointSummary = {
  uuid: NEWCOMER,
  state: EndpointState.Active,
  lastSeenAt: '2026-11-02T10:00:00.000Z',
  nextExpectedAt: null,
  connected: true,
  threatsCount: 0,
  lastCommunicationType: CommunicationType.Tcp,
  scanRequestedAt: null,
};

function mockEndpointsApi({ alreadyPending = false } = {}) {
  return mockApi({
    'GET /api/endpoints': () => ({
      items: [endpoint, newcomer],
      total: 2,
      page: 1,
      pageSize: 20,
    }),
    [`GET /api/endpoints/${UUID}/threats`]: () => ({
      items: [
        {
          hash: HASH,
          status: EliminationStatus.Eliminated,
          detectedAt: '2026-11-02T10:00:00.000Z',
          updatedAt: '2026-11-02T10:00:01.000Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 25,
    }),
    [`POST /api/endpoints/${UUID}/scan`]: () => ({ commandId: 'c1', alreadyPending }),
    [`POST /api/endpoints/${NEWCOMER}/scan`]: () => ({ commandId: 'c2', alreadyPending }),
  });
}

describe('EndpointsPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('lists the endpoints returned by the API', async () => {
    mockEndpointsApi();
    renderWithProviders(<EndpointsPage />);

    const table = await screen.findByRole('table', { name: 'Endpoints' });
    expect(within(table).getByText(UUID)).toBeInTheDocument();
    expect(within(table).getByText('Unstable')).toBeInTheDocument();
    expect(within(table).getByText('REST')).toBeInTheDocument();
    expect(screen.getByText(/2 endpoints ·/)).toBeInTheDocument();
  });

  it('shows a report still being analysed instead of a threat count', async () => {
    mockApi({
      'GET /api/endpoints': () => ({
        items: [{ ...endpoint, threatsCount: null }],
        total: 1,
        page: 1,
        pageSize: 20,
      }),
    });
    renderWithProviders(<EndpointsPage />);

    const row = (await screen.findByText(UUID)).closest('tr')!;
    expect(within(row).getByText('Analysing…')).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /threats/ })).not.toBeInTheDocument();
  });

  it('marks connected endpoints and shows a missing next expected time as a dash', async () => {
    mockEndpointsApi();
    renderWithProviders(<EndpointsPage />);

    const newcomerRow = (await screen.findByText(NEWCOMER)).closest('tr')!;
    expect(
      within(newcomerRow).getByRole('img', { name: 'Connected over TCP' }),
    ).toBeInTheDocument();
    expect(within(newcomerRow).getByText('—')).toBeInTheDocument();

    const disconnectedRow = screen.getByText(UUID).closest('tr')!;
    expect(
      within(disconnectedRow).queryByRole('img', { name: 'Connected over TCP' }),
    ).not.toBeInTheDocument();
  });

  it('asks the API for the clicked sort column, toggling the direction', async () => {
    const fetch = mockEndpointsApi();
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: 'Threats' }));
    await waitFor(() =>
      expect(lastQuery(fetch)).toMatchObject({ sortBy: 'threatsCount', sortDir: 'asc' }),
    );

    await user.click(screen.getByRole('button', { name: 'Threats' }));
    await waitFor(() => expect(lastQuery(fetch)).toMatchObject({ sortDir: 'desc', page: '1' }));
  });

  it('shows the detected hashes and their elimination status', async () => {
    mockEndpointsApi();
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: 'Show 1 threat' }));

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(HASH)).toBeInTheDocument();
    expect(within(dialog).getByText('Eliminated')).toBeInTheDocument();
  });

  it('names the endpoint in the dialog title without a paragraph inside the heading', async () => {
    mockEndpointsApi();
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: 'Show 1 threat' }));

    const title = within(await screen.findByRole('dialog')).getByRole('heading', {
      name: /Detected threats/,
    });
    expect(title).toHaveTextContent(UUID);
    expect(title.querySelector('p')).toBeNull();
  });

  it('keeps the open threats dialog from rendering when an endpoints refresh leaves its threats as they were', async () => {
    let calls = 0;
    mockApi({
      'GET /api/endpoints': () => ({
        items: [endpoint, ++calls === 1 ? newcomer : { ...newcomer, threatsCount: 2 }],
        total: 2,
      }),
      [`GET /api/endpoints/${UUID}/threats`]: () => ({ items: [threat()], total: 1 }),
    });
    const { user, queryClient } = renderWithProviders(<EndpointsPage />);
    await user.click(await screen.findByRole('button', { name: 'Show 1 threat' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(HASH);
    const dialogRenders = copyButtonRenders.get(HASH);

    await act(() => queryClient.refetchQueries({ queryKey: ['endpoints'] }));

    expect(
      await screen.findByRole('button', { name: 'Show 2 threats', hidden: true }),
    ).toBeInTheDocument();
    expect(copyButtonRenders.get(HASH)).toBe(dialogRenders);
    expect(within(dialog).getByText(HASH)).toBeInTheDocument();
  });

  it('shows the threats a refresh of the open dialog brings', async () => {
    let calls = 0;
    mockApi({
      'GET /api/endpoints': () => ({ items: [endpoint], total: 1 }),
      [`GET /api/endpoints/${UUID}/threats`]: () => ({
        items: [threat(++calls === 1 ? EliminationStatus.Pending : EliminationStatus.Eliminated)],
        total: 1,
      }),
    });
    const { user, queryClient } = renderWithProviders(<EndpointsPage />);
    await user.click(await screen.findByRole('button', { name: 'Show 1 threat' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Pending')).toBeInTheDocument();

    await act(() => queryClient.refetchQueries({ queryKey: ['endpoints'] }));

    expect(await within(dialog).findByText('Eliminated')).toBeInTheDocument();
    expect(within(dialog).queryByText('Pending')).not.toBeInTheDocument();
  });

  it('pages a long threat list on the server', async () => {
    const threats = Array.from({ length: 60 }, (_, index) => ({
      hash: index.toString(16).padStart(32, '0'),
      status: EliminationStatus.Pending,
      detectedAt: '2026-11-02T10:00:00.000Z',
      updatedAt: '2026-11-02T10:00:01.000Z',
    }));
    const fetch = mockApi({
      'GET /api/endpoints': () => ({ items: [{ ...endpoint, threatsCount: 60 }], total: 1 }),
      [`GET /api/endpoints/${UUID}/threats`]: ({ url }) => {
        const page = Number(url.searchParams.get('page'));
        const pageSize = Number(url.searchParams.get('pageSize'));
        const start = (page - 1) * pageSize;
        return { items: threats.slice(start, start + pageSize), total: 60, page, pageSize };
      },
    });
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: 'Show 60 threats' }));
    const dialog = await screen.findByRole('dialog');
    const table = await within(dialog).findByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(26); // header + 25
    expect(within(table).getByText(threats[0].hash)).toBeInTheDocument();
    expect(within(dialog).getByText('1–25 of 60')).toBeInTheDocument();
    expect(lastThreatsQuery(fetch)).toEqual({ page: '1', pageSize: '25' });

    await user.click(screen.getByRole('button', { name: 'Go to next page' }));
    expect(await within(table).findByText(threats[25].hash)).toBeInTheDocument();
    expect(within(table).queryByText(threats[0].hash)).not.toBeInTheDocument();
    expect(lastThreatsQuery(fetch)).toEqual({ page: '2', pageSize: '25' });
  });

  it('sends a scan to a connected endpoint', async () => {
    mockEndpointsApi();
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: `Scan ${NEWCOMER}` }));

    expect(await screen.findByText(/^Scan sent to/)).toBeInTheDocument();
  });

  it('says that a scan waits while the endpoint is away, and when one is already waiting', async () => {
    mockEndpointsApi({ alreadyPending: true });
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: `Scan ${UUID}` }));

    expect(await screen.findByText(/A scan is already waiting/)).toBeInTheDocument();
  });

  it('queues a scan for an endpoint that is not connected', async () => {
    const fetch = mockEndpointsApi();
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: `Scan ${UUID}` }));

    expect(await screen.findByText(/^Scan queued for/)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      `/api/endpoints/${UUID}/scan`,
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('shows a pending scan and keeps the scan button off until the endpoint answers', async () => {
    mockApi({
      'GET /api/endpoints': () => ({
        items: [
          { ...endpoint, scanRequestedAt: '2026-11-02T10:01:00.000Z' },
          { ...newcomer, scanRequestedAt: '2026-11-02T10:01:00.000Z' },
        ],
        total: 2,
        page: 1,
        pageSize: 20,
      }),
    });
    renderWithProviders(<EndpointsPage />);

    expect(await screen.findByRole('button', { name: `Scan ${UUID}` })).toBeDisabled();
    expect(screen.getByText(UUID).closest('tr')!).toHaveTextContent('Scan queued');
    expect(screen.getByRole('button', { name: `Scan ${NEWCOMER}` })).toBeDisabled();
    expect(screen.getByText(NEWCOMER).closest('tr')!).toHaveTextContent('Awaiting endpoint');
  });

  it('marks the endpoint as waiting for its scan as soon as the request is accepted', async () => {
    mockEndpointsApi();
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: `Scan ${NEWCOMER}` }));

    expect(await screen.findByText('Awaiting endpoint')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Scan ${NEWCOMER}` })).toBeDisabled();
  });

  it.each([
    [
      () => new Response(null, { status: 502 }),
      'the scan service is unavailable, try again shortly',
    ],
    [
      () => new Response(null, { status: 504 }),
      'the scan service did not answer in full, refresh to see if the scan was queued',
    ],
    [() => new Response(null, { status: 500 }), 'the server failed (500)'],
  ])('says why a scan request failed', async (respond, reason) => {
    mockApi({
      'GET /api/endpoints': () => ({ items: [endpoint], total: 1, page: 1, pageSize: 20 }),
      [`POST /api/endpoints/${UUID}/scan`]: respond,
    });
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: `Scan ${UUID}` }));

    expect(
      await screen.findByText(`Could not request a scan for 0b3f2d4e…5e6f: ${reason}.`),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Scan ${UUID}` })).toBeEnabled();
  });

  it('says when the Window server cannot be reached for a scan', async () => {
    const fetch = mockApi({
      'GET /api/endpoints': () => ({ items: [endpoint], total: 1, page: 1, pageSize: 20 }),
    });
    const { user } = renderWithProviders(<EndpointsPage />);
    const button = await screen.findByRole('button', { name: `Scan ${UUID}` });
    fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await user.click(button);

    expect(await screen.findByText(/the Window server is unreachable/)).toBeInTheDocument();
  });

  it('says a timed-out scan request may still have been accepted', async () => {
    const fetch = mockApi({
      'GET /api/endpoints': () => ({ items: [endpoint], total: 1, page: 1, pageSize: 20 }),
    });
    const { user } = renderWithProviders(<EndpointsPage />);
    const button = await screen.findByRole('button', { name: `Scan ${UUID}` });
    fetch.mockRejectedValueOnce(new DOMException('signal timed out', 'TimeoutError'));

    await user.click(button);

    expect(
      await screen.findByText(/the server did not answer in time; the scan may still be requested/),
    ).toBeInTheDocument();
  });

  it('tells about each scan when two are requested before the first answers', async () => {
    let answerFirst!: () => void;
    mockApi({
      'GET /api/endpoints': () => ({ items: [endpoint, newcomer], total: 2 }),
      [`POST /api/endpoints/${UUID}/scan`]: () =>
        new Promise((resolve) => {
          answerFirst = () => resolve({ commandId: 'c1', alreadyPending: false });
        }),
      // The second request never answers, so only the first can produce a message.
      [`POST /api/endpoints/${NEWCOMER}/scan`]: () => new Promise(() => {}),
    });
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: `Scan ${UUID}` }));
    await user.click(screen.getByRole('button', { name: `Scan ${NEWCOMER}` }));
    answerFirst();

    expect(await screen.findByText(/^Scan queued for 0b3f2d4e/)).toBeInTheDocument();
  });

  it('keeps a scan shown as pending when a refresh started before the request returns', async () => {
    let answerRefresh!: () => void;
    let calls = 0;
    mockApi({
      'GET /api/endpoints': () => {
        const page = { items: [newcomer], total: 1 };
        // The refresh carries the state from before the scan request.
        return ++calls === 1
          ? page
          : new Promise((resolve) => (answerRefresh = () => resolve(page)));
      },
      [`POST /api/endpoints/${NEWCOMER}/scan`]: () => ({ commandId: 'c2', alreadyPending: false }),
    });
    const { user } = renderWithProviders(<EndpointsPage />);
    const scanButton = await screen.findByRole('button', { name: `Scan ${NEWCOMER}` });

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(answerRefresh).toBeDefined());
    await user.click(scanButton);
    expect(await screen.findByText('Awaiting endpoint')).toBeInTheDocument();
    answerRefresh();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText('Awaiting endpoint')).toBeInTheDocument();
  });

  it('still loads a newly chosen sort order when a scan is requested while it loads', async () => {
    let answerSorted!: () => void;
    mockApi({
      'GET /api/endpoints': ({ url }) =>
        url.searchParams.get('sortBy') === 'threatsCount'
          ? new Promise((resolve) => {
              answerSorted = () => resolve({ items: [newcomer, endpoint], total: 2 });
            })
          : { items: [endpoint, newcomer], total: 2 },
      [`POST /api/endpoints/${UUID}/scan`]: () => ({ commandId: 'c1', alreadyPending: false }),
    });
    const { user } = renderWithProviders(<EndpointsPage />);

    await user.click(await screen.findByRole('button', { name: 'Threats' }));
    await waitFor(() => expect(answerSorted).toBeDefined());
    await user.click(screen.getByRole('button', { name: `Scan ${UUID}` }));
    await screen.findByText(/^Scan queued for 0b3f2d4e/);
    answerSorted();

    // The newly sorted page arrives: the newcomer is now first.
    await waitFor(() => expect(screen.getAllByRole('row')[1]).toHaveTextContent(NEWCOMER));
  });

  it('renders only the rows a refresh changed', async () => {
    let calls = 0;
    mockApi({
      'GET /api/endpoints': () => ({
        items: [endpoint, ++calls === 1 ? newcomer : { ...newcomer, threatsCount: 2 }],
        total: 2,
      }),
    });
    const { user } = renderWithProviders(<EndpointsPage />);
    await screen.findByText(UUID);
    const rendersBefore = new Map(copyButtonRenders);

    await user.click(screen.getByRole('button', { name: 'Refresh' }));

    await screen.findByRole('button', { name: 'Show 2 threats' });
    expect(copyButtonRenders.get(UUID)).toBe(rendersBefore.get(UUID));
    expect(copyButtonRenders.get(NEWCOMER)).toBeGreaterThan(rendersBefore.get(NEWCOMER) ?? 0);
  });

  it('moves times, the overdue mark and the pending scan on at a clock tick without rendering rows', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
    const due: EndpointSummary = {
      ...endpoint,
      lastSeenAt: '2026-11-02T10:00:00.000Z',
      nextExpectedAt: '2026-11-02T10:00:10.000Z',
      scanRequestedAt: '2026-11-02T09:59:50.000Z',
    };
    render(
      <EndpointsTable
        data={{ items: [due], total: 1, page: 1, pageSize: 20 }}
        query={{ page: 1, pageSize: 20, sortBy: 'lastSeenAt', sortDir: 'desc' }}
        loading={false}
        onSort={() => {}}
        onPageChange={() => {}}
        onPageSizeChange={() => {}}
        onShowThreats={() => {}}
        onScan={() => {}}
      />,
    );
    const nextExpected = screen.getByText('in 10 seconds');
    const color = getComputedStyle(nextExpected).color;
    expect(screen.getByLabelText(/^Scan queued: requested 10 seconds ago/)).toBeInTheDocument();
    const rowRenders = copyButtonRenders.get(UUID);

    act(() => vi.advanceTimersByTime(30_000));

    expect(screen.getByText('30 seconds ago')).toBeInTheDocument();
    expect(nextExpected).toHaveTextContent('20 seconds ago');
    expect(getComputedStyle(nextExpected).color).not.toBe(color);
    expect(screen.getByLabelText(/^Scan queued: requested 40 seconds ago/)).toBeInTheDocument();
    expect(copyButtonRenders.get(UUID)).toBe(rowRenders);
  });

  it('warns that the list is stale when a refresh fails, and keeps showing it', async () => {
    let calls = 0;
    mockApi({
      'GET /api/endpoints': () =>
        ++calls === 1
          ? { items: [endpoint], total: 1 }
          : new Response(null, { status: 502, statusText: 'Bad Gateway' }),
    });
    const { user } = renderWithProviders(<EndpointsPage />);
    await screen.findByText(UUID);

    await user.click(screen.getByRole('button', { name: 'Refresh' }));

    const warning = await screen.findByRole('alert');
    expect(warning).toHaveTextContent(/Could not refresh: 502 Bad Gateway\. Showing data from /);
    expect(screen.getByText(UUID)).toBeInTheDocument();
  });

  it('shows an error with a retry when the API is unreachable', async () => {
    mockApi({
      'GET /api/endpoints': () => new Response(null, { status: 502, statusText: 'Bad Gateway' }),
    });
    renderWithProviders(<EndpointsPage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('502 Bad Gateway');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

function threat(status = EliminationStatus.Eliminated) {
  return {
    hash: HASH,
    status,
    detectedAt: '2026-11-02T10:00:00.000Z',
    updatedAt: '2026-11-02T10:00:01.000Z',
  };
}

function lastQuery(
  fetch: ReturnType<typeof mockApi>,
  path = '/api/endpoints',
): Record<string, string> {
  const calls = fetch.mock.calls.filter(([input]) => String(input).startsWith(`${path}?`));
  const [input] = calls[calls.length - 1] ?? [''];
  return Object.fromEntries(new URL(String(input), 'http://localhost').searchParams);
}

function lastThreatsQuery(fetch: ReturnType<typeof mockApi>): Record<string, string> {
  return lastQuery(fetch, `/api/endpoints/${UUID}/threats`);
}
