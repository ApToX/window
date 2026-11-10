import { screen } from '@testing-library/react';
import { mockApi, renderWithProviders } from '../test/render';
import { App } from './App';

describe('App', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('switches between the endpoints and malicious hashes pages', async () => {
    const emptyPage = () => ({ items: [], total: 0, page: 1, pageSize: 20 });
    mockApi({ 'GET /api/endpoints': emptyPage, 'GET /api/malicious-hashes': emptyPage });
    const { user } = renderWithProviders(<App />);

    expect(await screen.findByRole('heading', { name: 'Endpoints' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Malicious hashes' }));

    expect(await screen.findByRole('heading', { name: 'Malicious hashes' })).toBeInTheDocument();
    expect(await screen.findByText('The malicious list is empty.')).toBeInTheDocument();
  });
});
