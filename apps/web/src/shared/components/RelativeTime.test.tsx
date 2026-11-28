import { act, render, screen } from '@testing-library/react';
import { Profiler } from 'react';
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

  it('takes the past color at the first tick after the time passes', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
    render(<RelativeTime value="2026-11-02T10:00:10Z" pastColor="rgb(1, 2, 3)" />);
    const time = screen.getByText('in 10 seconds');
    expect(time).not.toHaveStyle({ color: 'rgb(1, 2, 3)' });

    act(() => vi.advanceTimersByTime(30_000));

    expect(time).toHaveTextContent('20 seconds ago');
    expect(time).toHaveStyle({ color: 'rgb(1, 2, 3)' });
  });

  it('renders again on a tick only when its text or color changes', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
    const onRender = vi.fn();
    render(
      <>
        <Profiler id="hours" onRender={onRender}>
          <RelativeTime value="2026-11-02T08:00:00Z" pastColor="warning.main" />
        </Profiler>
        <RelativeTime value="2026-11-02T10:00:00Z" />
      </>,
    );
    const commits = onRender.mock.calls.length;

    act(() => vi.advanceTimersByTime(30_000));

    expect(screen.getByText('30 seconds ago')).toBeInTheDocument();
    expect(screen.getByText('2 hours ago')).toBeInTheDocument();
    expect(onRender).toHaveBeenCalledTimes(commits);
  });
});
