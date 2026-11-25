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
});
