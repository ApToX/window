import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import { formatDateTime } from '../format';

interface QueryErrorProps {
  error: Error;
  onRetry: () => void;
  /**
   * When the data still on screen was fetched (`dataUpdatedAt`). Given when a refresh failed
   * but older data is shown, so it is not mistaken for current.
   */
  updatedAt?: number;
}

export function QueryError({ error, onRetry, updatedAt }: QueryErrorProps) {
  const retry = (
    <Button color="inherit" size="small" onClick={onRetry}>
      Retry
    </Button>
  );
  if (updatedAt !== undefined) {
    return (
      <Alert severity="warning" action={retry} sx={{ mb: 2, py: 0 }}>
        Could not refresh: {error.message}. Showing data from{' '}
        {formatDateTime(new Date(updatedAt).toISOString())}.
      </Alert>
    );
  }
  return (
    <Alert severity="error" action={retry}>
      Could not load data from the API: {error.message}
    </Alert>
  );
}
