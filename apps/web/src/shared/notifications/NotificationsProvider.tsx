import Alert, { type AlertColor } from '@mui/material/Alert';
import Snackbar from '@mui/material/Snackbar';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { NotificationsContext, type Notify } from './notifications-context';

interface Notification {
  key: number;
  message: string;
  severity: AlertColor;
}

/** One snackbar for the whole app; a new message replaces the current one. */
export function NotificationsProvider({ children }: { children: ReactNode }) {
  const [notification, setNotification] = useState<Notification | null>(null);
  const [open, setOpen] = useState(false);
  // A new key per message remounts the snackbar, restarting its auto-hide time.
  const count = useRef(0);

  const notify = useCallback<Notify>((message, severity = 'success') => {
    count.current += 1;
    setNotification({ key: count.current, message, severity });
    setOpen(true);
  }, []);

  return (
    <NotificationsContext.Provider value={notify}>
      {children}
      <Snackbar
        key={notification?.key}
        open={open}
        autoHideDuration={5000}
        onClose={(_, reason) => reason !== 'clickaway' && setOpen(false)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert
          severity={notification?.severity}
          variant="filled"
          onClose={() => setOpen(false)}
          sx={{ width: '100%' }}
        >
          {notification?.message}
        </Alert>
      </Snackbar>
    </NotificationsContext.Provider>
  );
}
