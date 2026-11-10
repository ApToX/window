import AddIcon from '@mui/icons-material/Add';
import RefreshIcon from '@mui/icons-material/Refresh';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import type { MaliciousHash } from '@window/contracts';
import { useState } from 'react';
import { ConfirmDialog } from '../../shared/components/ConfirmDialog';
import { PageHeader } from '../../shared/components/PageHeader';
import { QueryError } from '../../shared/components/QueryError';
import { useNotify } from '../../shared/notifications/useNotify';
import { MONOSPACE } from '../../shared/styles';
import type { HashListQuery } from './api';
import { AddHashDialog } from './components/AddHashDialog';
import { MaliciousHashesTable } from './components/MaliciousHashesTable';
import { useMaliciousHashes, useRemoveMaliciousHash } from './hooks';

const INITIAL_QUERY: HashListQuery = { page: 1, pageSize: 25 };

export function MaliciousHashesPage() {
  const [query, setQuery] = useState(INITIAL_QUERY);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<MaliciousHash | null>(null);
  const hashes = useMaliciousHashes(query);
  const remove = useRemoveMaliciousHash();
  const notify = useNotify();

  function confirmRemove(): void {
    if (!removing) {
      return;
    }
    remove.mutate(removing.hash, {
      onSuccess: () => notify('Hash removed from the malicious list.'),
      onError: (error) => notify(`Could not remove the hash: ${error.message}`, 'error'),
      onSettled: () => setRemoving(null),
    });
  }

  return (
    <>
      <PageHeader
        title="Malicious hashes"
        subtitle="Known-malicious file hashes. Every scan result is compared with this list."
        actions={
          <>
            <RefreshButton query={query} />
            <Button variant="contained" startIcon={<AddIcon />} onClick={() => setAdding(true)}>
              Add hash
            </Button>
          </>
        }
      />

      {hashes.isError && !hashes.data && (
        <QueryError error={hashes.error} onRetry={() => void hashes.refetch()} />
      )}

      {hashes.isPending && (
        <Paper sx={{ p: 2 }}>
          <Stack spacing={1} role="status" aria-label="Loading malicious hashes">
            {Array.from({ length: 5 }, (_, row) => (
              <Skeleton key={row} variant="rounded" height={40} />
            ))}
          </Stack>
        </Paper>
      )}

      {hashes.data && (
        <MaliciousHashesTable
          data={hashes.data}
          query={query}
          loading={hashes.isPlaceholderData}
          onPageChange={(page) => setQuery((current) => ({ ...current, page }))}
          onPageSizeChange={(pageSize) => setQuery({ page: 1, pageSize })}
          onRemove={setRemoving}
        />
      )}

      <AddHashDialog open={adding} onClose={() => setAdding(false)} />

      <ConfirmDialog
        open={removing !== null}
        title="Remove hash?"
        confirmLabel="Remove"
        busy={remove.isPending}
        onConfirm={confirmRemove}
        onClose={() => setRemoving(null)}
      >
        Files with this hash will no longer be reported as threats.
        <Typography variant="body2" sx={{ mt: 1, fontFamily: MONOSPACE, wordBreak: 'break-all' }}>
          {removing?.hash}
        </Typography>
      </ConfirmDialog>
    </>
  );
}

/**
 * Subscribes to the list query on its own, so the fetch start and end of every poll re-render
 * only this button instead of the whole page and table.
 */
function RefreshButton({ query }: { query: HashListQuery }) {
  const { isFetching, refetch } = useMaliciousHashes(query);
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
