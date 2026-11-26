import { screen, waitFor, within } from '@testing-library/react';
import type { MaliciousHash } from '@window/contracts';
import { mockApi, renderWithProviders } from '../../test/render';
import { MaliciousHashesPage } from './MaliciousHashesPage';

const EICAR = '44d88612fea8a8f36de82e1278abb02f';
const NEW_HASH = 'a'.repeat(64);

function mockHashesApi() {
  const list: MaliciousHash[] = [
    { hash: EICAR, description: 'EICAR test file', createdAt: '2026-11-01T00:00:00.000Z' },
  ];
  const fetch = mockApi({
    'GET /api/malicious-hashes': () => ({ items: list, total: list.length, page: 1, pageSize: 25 }),
    'POST /api/malicious-hashes': ({ body }) => {
      const entry = { ...(body as MaliciousHash), createdAt: new Date().toISOString() };
      list.push(entry);
      return entry;
    },
    [`DELETE /api/malicious-hashes/${EICAR}`]: () => {
      list.splice(0, 1);
      return new Response(null, { status: 204 });
    },
  });
  return { fetch };
}

describe('MaliciousHashesPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists the known-malicious hashes', async () => {
    mockHashesApi();
    renderWithProviders(<MaliciousHashesPage />);

    const table = await screen.findByRole('table', { name: 'Malicious hashes' });
    expect(within(table).getByText(EICAR)).toBeInTheDocument();
    expect(within(table).getByText('EICAR test file')).toBeInTheDocument();
  });

  it('fetches the list again when Refresh is clicked', async () => {
    const { fetch } = mockHashesApi();
    const { user } = renderWithProviders(<MaliciousHashesPage />);
    const listCalls = () =>
      fetch.mock.calls.filter(([input]) => String(input).startsWith('/api/malicious-hashes?'))
        .length;

    await screen.findByRole('table', { name: 'Malicious hashes' });
    const before = listCalls();
    await user.click(screen.getByRole('button', { name: 'Refresh' }));

    await waitFor(() => expect(listCalls()).toBe(before + 1));
  });

  it('names the hash lengths the API accepts', async () => {
    mockHashesApi();
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    await user.click(await screen.findByRole('button', { name: 'Add hash' }));

    expect(
      within(await screen.findByRole('dialog')).getByText(/32, 40, 56, 64, 96 or 128 characters/),
    ).toBeInTheDocument();
  });

  it('rejects a malformed hash without calling the API', async () => {
    const { fetch } = mockHashesApi();
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    await user.click(await screen.findByRole('button', { name: 'Add hash' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Hash/), 'not-a-hash');
    await user.click(within(dialog).getByRole('button', { name: 'Add hash' }));

    expect(within(dialog).getByLabelText(/Hash/)).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByText(/^Must be a hex hash/)).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalledWith(
      '/api/malicious-hashes',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('adds a hash and shows it in the list', async () => {
    mockHashesApi();
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    await user.click(await screen.findByRole('button', { name: 'Add hash' }));
    const dialog = await screen.findByRole('dialog');
    // Paste: typing 64 keys re-renders the MUI dialog 64 times, making this the slowest test.
    await user.click(within(dialog).getByLabelText(/Hash/));
    await user.paste(NEW_HASH);
    await user.type(within(dialog).getByLabelText('Description'), 'Dropper');
    await user.click(within(dialog).getByRole('button', { name: 'Add hash' }));

    expect(await screen.findByText(NEW_HASH)).toBeInTheDocument();
    expect(screen.getByText('Dropper')).toBeInTheDocument();
  });

  it('shows the reasons the server refused a hash, and keeps the dialog open', async () => {
    mockApi({
      'GET /api/malicious-hashes': () => ({ items: [], total: 0, page: 1, pageSize: 25 }),
      'POST /api/malicious-hashes': () =>
        Response.json(
          {
            statusCode: 400,
            message: ['description must be at most 500 characters', 'hash must be lowercase'],
            error: 'Bad Request',
          },
          { status: 400 },
        ),
    });
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    await user.click(await screen.findByRole('button', { name: 'Add hash' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText(/Hash/));
    await user.paste(NEW_HASH);
    await user.click(within(dialog).getByRole('button', { name: 'Add hash' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'description must be at most 500 characters; hash must be lowercase',
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // Shown in the open dialog only, not also as a toast.
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('says in a full sentence when adding timed out', async () => {
    const fetch = mockHashesApi().fetch;
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    await user.click(await screen.findByRole('button', { name: 'Add hash' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText(/Hash/));
    await user.paste(NEW_HASH);
    fetch.mockRejectedValueOnce(new DOMException('signal timed out', 'TimeoutError'));
    await user.click(within(dialog).getByRole('button', { name: 'Add hash' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /^Could not add the hash: the server did not answer in time\.$/,
    );
  });

  it('removes a hash after confirmation', async () => {
    mockHashesApi();
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    await user.click(await screen.findByRole('button', { name: `Remove ${EICAR}` }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }),
    );

    await waitFor(() =>
      expect(screen.queryByRole('cell', { name: /EICAR test file/ })).not.toBeInTheDocument(),
    );
    expect(await screen.findByText('The malicious list is empty.')).toBeInTheDocument();
  });

  it('labels the actions column for screen readers', async () => {
    mockHashesApi();
    renderWithProviders(<MaliciousHashesPage />);

    expect(await screen.findByRole('columnheader', { name: 'Actions' })).toBeInTheDocument();
  });

  it('moves back to the last page when a remove empties the current one', async () => {
    const list: MaliciousHash[] = Array.from({ length: 26 }, (_, index) => ({
      hash: index.toString(16).padStart(32, '0'),
      description: null,
      createdAt: '2026-11-01T00:00:00.000Z',
    }));
    const last = list[25].hash;
    const fetch = mockApi({
      'GET /api/malicious-hashes': ({ url }) => {
        const page = Number(url.searchParams.get('page'));
        const pageSize = Number(url.searchParams.get('pageSize'));
        const start = (page - 1) * pageSize;
        return { items: list.slice(start, start + pageSize), total: list.length, page, pageSize };
      },
      [`DELETE /api/malicious-hashes/${last}`]: () => {
        list.pop();
        return new Response(null, { status: 204 });
      },
    });
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    await screen.findByText('1–25 of 26');
    await user.click(screen.getByRole('button', { name: 'Go to next page' }));
    await user.click(await screen.findByRole('button', { name: `Remove ${last}` }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }),
    );

    expect(await screen.findByText('1–25 of 25')).toBeInTheDocument();
    expect(await screen.findByText(list[0].hash)).toBeInTheDocument();
    const lastCall = fetch.mock.calls.filter(([input]) => String(input).includes('?')).at(-1)!;
    expect(String(lastCall[0])).toContain('page=1&');
  });

  it('stays on a page whose cached total is out of date until it is refetched', async () => {
    const list: MaliciousHash[] = Array.from({ length: 26 }, (_, index) => ({
      hash: index.toString(16).padStart(32, '0'),
      description: null,
      createdAt: '2026-11-01T00:00:00.000Z',
    }));
    mockApi({
      'GET /api/malicious-hashes': ({ url }) => {
        const page = Number(url.searchParams.get('page'));
        const pageSize = Number(url.searchParams.get('pageSize'));
        const start = (page - 1) * pageSize;
        return { items: list.slice(start, start + pageSize), total: list.length, page, pageSize };
      },
      [`DELETE /api/malicious-hashes/${list[25].hash}`]: () => {
        list.pop();
        return new Response(null, { status: 204 });
      },
      'POST /api/malicious-hashes': ({ body }) => {
        const entry = { ...(body as MaliciousHash), createdAt: '2026-11-01T00:00:00.000Z' };
        list.push(entry);
        return entry;
      },
    });
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    // Remove the only hash on page 2: back to page 1, page 2 cached with a total of 25.
    await screen.findByText('1–25 of 26');
    await user.click(screen.getByRole('button', { name: 'Go to next page' }));
    await user.click(await screen.findByRole('button', { name: `Remove ${list[25].hash}` }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }),
    );
    await screen.findByText('1–25 of 25');
    // (findByRole below: a closing dialog hides the page until it is gone.)
    // Add one, so there is a page 2 again.
    await user.click(await screen.findByRole('button', { name: 'Add hash' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText(/Hash/));
    await user.paste(NEW_HASH);
    await user.click(within(dialog).getByRole('button', { name: 'Add hash' }));
    await screen.findByText('1–25 of 26');

    await user.click(await screen.findByRole('button', { name: 'Go to next page' }));

    expect(await screen.findByText(NEW_HASH)).toBeInTheDocument();
    expect(screen.getByText('26–26 of 26')).toBeInTheDocument();
  });

  it('tells that the hash was added even when the dialog was closed while it was saving', async () => {
    let answer!: () => void;
    mockApi({
      'GET /api/malicious-hashes': () => ({ items: [], total: 0, page: 1, pageSize: 25 }),
      'POST /api/malicious-hashes': ({ body }) =>
        new Promise((resolve) => {
          answer = () => resolve({ ...(body as MaliciousHash), createdAt: '2026-11-01T00:00:00Z' });
        }),
    });
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    await user.click(await screen.findByRole('button', { name: 'Add hash' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText(/Hash/));
    await user.paste(NEW_HASH);
    await user.click(within(dialog).getByRole('button', { name: 'Add hash' }));
    await waitFor(() => expect(answer).toBeDefined());
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    answer();

    expect(await screen.findByText(/^Hash added to the malicious list/)).toBeInTheDocument();
  });

  it('tells that adding failed when the dialog was closed while it was saving', async () => {
    let fail!: () => void;
    mockApi({
      'GET /api/malicious-hashes': () => ({ items: [], total: 0, page: 1, pageSize: 25 }),
      'POST /api/malicious-hashes': () =>
        new Promise((resolve) => {
          fail = () =>
            resolve(new Response(null, { status: 503, statusText: 'Service Unavailable' }));
        }),
    });
    const { user } = renderWithProviders(<MaliciousHashesPage />);

    await user.click(await screen.findByRole('button', { name: 'Add hash' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText(/Hash/));
    await user.paste(NEW_HASH);
    await user.click(within(dialog).getByRole('button', { name: 'Add hash' }));
    await waitFor(() => expect(fail).toBeDefined());
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    fail();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not add the hash: 503 Service Unavailable',
    );
  });

  it('warns that the list is stale when a refresh fails', async () => {
    let calls = 0;
    mockApi({
      'GET /api/malicious-hashes': () =>
        ++calls === 1
          ? { items: [], total: 0, page: 1, pageSize: 25 }
          : new Response(null, { status: 503, statusText: 'Service Unavailable' }),
    });
    const { user } = renderWithProviders(<MaliciousHashesPage />);
    await screen.findByText('The malicious list is empty.');

    await user.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Could not refresh: 503 Service Unavailable\. Showing data from /,
    );
    expect(screen.getByText('The malicious list is empty.')).toBeInTheDocument();
  });
});
