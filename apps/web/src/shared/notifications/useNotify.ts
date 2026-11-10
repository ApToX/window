import { useContext } from 'react';
import { NotificationsContext, type Notify } from './notifications-context';

/** Shows a short message in a snackbar. */
export function useNotify(): Notify {
  const notify = useContext(NotificationsContext);
  if (!notify) {
    throw new Error('useNotify must be used inside <NotificationsProvider>');
  }
  return notify;
}
