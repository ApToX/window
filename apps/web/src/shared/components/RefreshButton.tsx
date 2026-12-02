import RefreshIcon from '@mui/icons-material/Refresh';
import Button from '@mui/material/Button';
import { useIsFetching, useQueryClient, type QueryKey } from '@tanstack/react-query';

/**
 * Refetches one query. It subscribes to that query's fetch state on its own, so the fetch start
 * and end of every poll re-render only this button, leaving the page and table untouched.
 */
export function RefreshButton({ queryKey }: { queryKey: QueryKey }) {
  const queryClient = useQueryClient();
  const isFetching = useIsFetching({ queryKey, exact: true }) > 0;
  return (
    <Button
      variant="outlined"
      startIcon={<RefreshIcon />}
      loading={isFetching}
      loadingPosition="start"
      onClick={() => void queryClient.refetchQueries({ queryKey, exact: true })}
    >
      Refresh
    </Button>
  );
}
