import Paper from '@mui/material/Paper';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import type { EndpointQuery, EndpointSortField, EndpointSummary } from '@window/contracts';
import { useCallback, useState } from 'react';
import { REFRESH_INTERVAL_MS } from '../../shared/api/query-client';
import { PageHeader } from '../../shared/components/PageHeader';
import { QueryError } from '../../shared/components/QueryError';
import { RefreshButton } from '../../shared/components/RefreshButton';
import { EndpointsTable } from './components/EndpointsTable';
import { ThreatsDialog } from './components/ThreatsDialog';
import { endpointKeys, useEndpoints, useRequestScan } from './hooks';

const INITIAL_QUERY: EndpointQuery = {
  page: 1,
  pageSize: 20,
  sortBy: 'lastSeenAt',
  sortDir: 'desc',
};

export function EndpointsPage() {
  const [query, setQuery] = useState(INITIAL_QUERY);
  const [threatsFor, setThreatsFor] = useState<EndpointSummary | null>(null);
  const [threatsOpen, setThreatsOpen] = useState(false);
  const endpoints = useEndpoints(query);
  const scan = useRequestScan();

  function sort(field: EndpointSortField): void {
    setQuery((current) => ({
      ...current,
      page: 1,
      sortBy: field,
      sortDir: current.sortBy === field && current.sortDir === 'asc' ? 'desc' : 'asc',
    }));
  }

  // Stable, like `scan.mutate`, so memoized rows skip rendering on a refresh.
  const showThreats = useCallback((endpoint: EndpointSummary): void => {
    setThreatsFor(endpoint);
    setThreatsOpen(true);
  }, []);
  // Stable too, so the open dialog skips rendering when a refresh changes only the list.
  const closeThreats = useCallback(() => setThreatsOpen(false), []);

  const total = endpoints.data?.total;

  return (
    <>
      <PageHeader
        title="Endpoints"
        subtitle={
          total === undefined
            ? 'Endpoint devices, their state and detected threats'
            : `${total} endpoint${total === 1 ? '' : 's'} · refreshes every ${REFRESH_INTERVAL_MS / 1000} s`
        }
        actions={<RefreshButton queryKey={endpointKeys.list(query)} />}
      />

      {endpoints.isError && (
        <QueryError
          error={endpoints.error}
          onRetry={() => void endpoints.refetch()}
          updatedAt={endpoints.data && endpoints.dataUpdatedAt}
        />
      )}

      {endpoints.isPending && (
        <Paper sx={{ p: 2 }}>
          <Stack spacing={1} role="status" aria-label="Loading endpoints">
            {Array.from({ length: 6 }, (_, row) => (
              <Skeleton key={row} variant="rounded" height={40} />
            ))}
          </Stack>
        </Paper>
      )}

      {endpoints.data && (
        <EndpointsTable
          data={endpoints.data}
          query={query}
          loading={endpoints.isPlaceholderData}
          onSort={sort}
          onPageChange={(page) => setQuery((current) => ({ ...current, page }))}
          onPageSizeChange={(pageSize) =>
            setQuery((current) => ({ ...current, page: 1, pageSize }))
          }
          onShowThreats={showThreats}
          onScan={scan.mutate}
        />
      )}

      <ThreatsDialog open={threatsOpen} endpoint={threatsFor} onClose={closeThreats} />
    </>
  );
}
