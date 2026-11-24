import { screen } from '@testing-library/react';
import { renderWithProviders } from '../../test/render';
import { CopyButton } from './CopyButton';

describe('CopyButton', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('says so when the clipboard refuses the copy', async () => {
    const { user } = renderWithProviders(<CopyButton value="abc" label="Copy hash" />);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Not allowed'));

    await user.click(screen.getByRole('button', { name: 'Copy hash' }));

    expect(await screen.findByRole('tooltip')).toHaveTextContent('Copy failed');
  });

  it('confirms a copy', async () => {
    const { user } = renderWithProviders(<CopyButton value="abc" label="Copy hash" />);

    await user.click(screen.getByRole('button', { name: 'Copy hash' }));

    expect(await screen.findByRole('tooltip')).toHaveTextContent('Copied');
    await expect(navigator.clipboard.readText()).resolves.toBe('abc');
  });
});
