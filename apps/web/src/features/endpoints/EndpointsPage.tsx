import RefreshIcon from '@mui/icons-material/Refresh';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import type { EndpointSortField, EndpointSummary } from '@window/contracts';
import { useState } from 'react';
import { ApiError } from '../../shared/api/http';
import { REFRESH_INTERVAL_MS } from '../../shared/api/query-client';
import { PageHeader } from '../../shared/components/PageHeader';
import { QueryError } from '../../shared/components/QueryError';
import { shorten } from '../../shared/format';
import { useNotify } from '../../shared/notifications/useNotify';
import type { EndpointQuery } from './api';
import { EndpointsTable } from './components/EndpointsTable';
import { ThreatsDialog } from './components/ThreatsDialog';
import { useEndpoints, useRequestScan } from './hooks';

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
  const notify = useNotify();

  function sort(field: EndpointSortField): void {
    setQuery((current) => ({
      ...current,
      page: 1,
      sortBy: field,
      sortDir: current.sortBy === field && current.sortDir === 'asc' ? 'desc' : 'asc',
    }));
  }

  function showThreats(endpoint: EndpointSummary): void {
    setThreatsFor(endpoint);
    setThreatsOpen(true);
  }

  function requestScan(endpoint: EndpointSummary): void {
    const name = shorten(endpoint.uuid);
    scan.mutate(endpoint.uuid, {
      onSuccess: ({ alreadyPending }) =>
        notify(
          alreadyPending
            ? `A scan is already waiting for ${name}.`
            : endpoint.connected
              ? `Scan sent to ${name}; waiting for it to answer.`
              : `Scan queued for ${name}; the endpoint is offline, it is sent when it connects.`,
          alreadyPending ? 'info' : 'success',
        ),
      onError: (error) =>
        notify(`Could not request a scan for ${name}: ${scanFailure(error)}.`, 'error'),
    });
  }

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
        actions={<RefreshButton query={query} />}
      />

      {endpoints.isError && !endpoints.data && (
        <QueryError error={endpoints.error} onRetry={() => void endpoints.refetch()} />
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
          onScan={requestScan}
        />
      )}

      <ThreatsDialog
        open={threatsOpen}
        endpoint={threatsFor}
        onClose={() => setThreatsOpen(false)}
      />
    </>
  );
}

/**
 * Subscribes to the list query on its own, so the fetch start and end of every poll re-render
 * only this button instead of the whole page and table.
 */
function RefreshButton({ query }: { query: EndpointQuery }) {
  const { isFetching, refetch } = useEndpoints(query);
  return (
    <Button
      variant="outlined"
      startIcon={<RefreshIcon />}
      loading={isFetching}
      loadingPosition="start"
      onClick={() => void refetch()}
    >
      Refresh
    </Button>
  );
}

/** Why a scan request failed, in words the user can act on. */
function scanFailure(error: Error): string {
  if (!(error instanceof ApiError)) {
    return 'the Window server is unreachable';
  }
  if (error.status === 502 || error.status === 503 || error.status === 504) {
    return 'the scan service is unavailable, try again shortly';
  }
  if (error.status >= 500) {
    return `the server failed (${error.status})`;
  }
  return error.message;
}
