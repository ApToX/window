import { screen, waitFor } from '@testing-library/react';
import { mockApi, renderWithProviders } from '../test/render';
import { App } from './App';

describe('App', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('keeps the page in the address, so Back, reload and links work', async () => {
    const emptyPage = () => ({ items: [], total: 0, page: 1, pageSize: 20 });
    mockApi({ 'GET /api/endpoints': emptyPage, 'GET /api/malicious-hashes': emptyPage });
    window.history.replaceState(null, '', '/hashes');
    const { user } = renderWithProviders(<App />);

    expect(await screen.findByRole('heading', { name: 'Malicious hashes' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Endpoints' }));
    expect(window.location.pathname).toBe('/endpoints');

    window.history.back();
    await waitFor(() => expect(window.location.pathname).toBe('/hashes'));
    expect(await screen.findByRole('heading', { name: 'Malicious hashes' })).toBeInTheDocument();
  });

  it('switches between the endpoints and malicious hashes pages', async () => {
    const emptyPage = () => ({ items: [], total: 0, page: 1, pageSize: 20 });
    mockApi({ 'GET /api/endpoints': emptyPage, 'GET /api/malicious-hashes': emptyPage });
    const { user } = renderWithProviders(<App />);

    await user.click(screen.getByRole('tab', { name: 'Endpoints' }));
    expect(await screen.findByRole('heading', { name: 'Endpoints' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Malicious hashes' }));

    expect(await screen.findByRole('heading', { name: 'Malicious hashes' })).toBeInTheDocument();
    expect(await screen.findByText('The malicious list is empty.')).toBeInTheDocument();
  });

  it('opens on the home page, reached again from the Window title, and leaves it from its links', async () => {
    const emptyPage = () => ({ items: [], total: 0, page: 1, pageSize: 20 });
    mockApi({ 'GET /api/endpoints': emptyPage, 'GET /api/malicious-hashes': emptyPage });
    const { user } = renderWithProviders(<App />);

    expect(screen.getByRole('heading', { name: 'Welcome to Window' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'How it works' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Endpoints' })).toHaveAttribute(
      'aria-selected',
      'false',
    );

    await user.click(screen.getByRole('button', { name: 'Manage malicious hashes' }));
    expect(await screen.findByRole('heading', { name: 'Malicious hashes' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Window home' }));
    await user.click(screen.getByRole('button', { name: 'View endpoints' }));
    expect(await screen.findByRole('heading', { name: 'Endpoints' })).toBeInTheDocument();
  });
});
