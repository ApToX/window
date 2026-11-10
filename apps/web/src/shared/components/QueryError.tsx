import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';

interface QueryErrorProps {
  error: Error;
  onRetry: () => void;
}

export function QueryError({ error, onRetry }: QueryErrorProps) {
  return (
    <Alert
      severity="error"
      action={
        <Button color="inherit" size="small" onClick={onRetry}>
          Retry
        </Button>
      }
    >
      Could not load data from the API: {error.message}
    </Alert>
  );
}
