import { act, fireEvent, render, screen } from '@testing-library/react';
import { NotificationsProvider } from './NotificationsProvider';
import { useNotify } from './useNotify';

function Notifier() {
  const notify = useNotify();
  return (
    <>
      <button onClick={() => notify('First')}>first</button>
      <button onClick={() => notify('Second')}>second</button>
    </>
  );
}

describe('NotificationsProvider', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('gives a new message its full time even when the clock reads the same', () => {
    vi.useFakeTimers();
    // A coarse clock: both messages are stamped with the same time.
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    render(
      <NotificationsProvider>
        <Notifier />
      </NotificationsProvider>,
    );

    fireEvent.click(screen.getByText('first'));
    act(() => vi.advanceTimersByTime(4_000));
    fireEvent.click(screen.getByText('second'));
    act(() => vi.advanceTimersByTime(2_000));

    expect(screen.getByText('Second')).toBeVisible();
  });
});
