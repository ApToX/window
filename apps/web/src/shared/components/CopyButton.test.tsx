import { act, fireEvent, screen } from '@testing-library/react';
import { renderWithProviders } from '../../test/render';
import { CopyButton } from './CopyButton';

describe('CopyButton', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('keeps the confirmation for its full time after a repeat click', async () => {
    renderWithProviders(<CopyButton value="abc" label="Copy hash" />);
    vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    vi.useFakeTimers();
    const button = screen.getByRole('button', { name: 'Copy hash' });
    const click = () => act(async () => void fireEvent.click(button));

    await click();
    act(() => vi.advanceTimersByTime(1000));
    await click();
    act(() => vi.advanceTimersByTime(1000));

    // 1 s after the second click: the first click's timer must not have cleared it.
    expect(screen.getByTestId('CheckIcon')).toBeInTheDocument();
  });

  it('says so when the clipboard refuses the copy', async () => {
    const { user } = renderWithProviders(<CopyButton value="abc" label="Copy hash" />);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Not allowed'));

    await user.click(screen.getByRole('button', { name: 'Copy hash' }));

    expect(await screen.findByRole('tooltip')).toHaveTextContent('Copy failed');
    // Also told to screen readers, which do not read the tooltip of a labelled button.
    expect(screen.getByRole('status')).toHaveTextContent('Copy failed');
  });

  it('confirms a copy', async () => {
    const { user } = renderWithProviders(<CopyButton value="abc" label="Copy hash" />);

    await user.click(screen.getByRole('button', { name: 'Copy hash' }));

    expect(await screen.findByRole('tooltip')).toHaveTextContent('Copied');
    await expect(navigator.clipboard.readText()).resolves.toBe('abc');
  });
});
