import { act, render, screen } from '@testing-library/react';
import { RelativeTime } from './RelativeTime';

describe('RelativeTime', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps counting while nothing else re-renders it', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
    render(<RelativeTime value="2026-11-02T10:00:00Z" />);
    expect(screen.getByText('now')).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(120_000));

    expect(screen.getByText('2 minutes ago')).toBeInTheDocument();
  });

  it('measures a time that arrives between two ticks against the current time', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
    const { rerender } = render(<RelativeTime value="2026-11-02T10:00:00Z" />);

    act(() => vi.advanceTimersByTime(25_000));
    // New data, e.g. from a refresh: seen 5 s ago, not in the future.
    rerender(<RelativeTime value="2026-11-02T10:00:20Z" />);

    expect(screen.getByText('5 seconds ago')).toBeInTheDocument();
  });
});
