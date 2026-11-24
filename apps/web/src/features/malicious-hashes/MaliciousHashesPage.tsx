import AddIcon from '@mui/icons-material/Add';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import type { MaliciousHash, PageQuery } from '@window/contracts';
import { useState } from 'react';
import { ConfirmDialog } from '../../shared/components/ConfirmDialog';
import { PageHeader } from '../../shared/components/PageHeader';
import { QueryError } from '../../shared/components/QueryError';
import { RefreshButton } from '../../shared/components/RefreshButton';
import { MONOSPACE } from '../../shared/styles';
import { AddHashDialog } from './components/AddHashDialog';
import { MaliciousHashesTable } from './components/MaliciousHashesTable';
import { maliciousHashKeys, useMaliciousHashes, useRemoveMaliciousHash } from './hooks';

const INITIAL_QUERY: PageQuery = { page: 1, pageSize: 25 };

export function MaliciousHashesPage() {
  const [query, setQuery] = useState(INITIAL_QUERY);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<MaliciousHash | null>(null);
  const hashes = useMaliciousHashes(query);
  const remove = useRemoveMaliciousHash();

  // A remove can empty the last page; move back to the new last page. Only once this page has been
  // fetched: a cached total can be out of date. (Not `isFetching`: it would re-render the whole
  // page on every poll.)
  const total = hashes.data?.total;
  const lastPage = Math.max(1, Math.ceil((total ?? 0) / query.pageSize));
  if (total !== undefined && hashes.isFetchedAfterMount && query.page > lastPage) {
    setQuery((current) => ({ ...current, page: lastPage }));
  }

  function confirmRemove(): void {
    if (!removing) {
      return;
    }
    remove.mutate(removing.hash, { onSettled: () => setRemoving(null) });
  }

  return (
    <>
      <PageHeader
        title="Malicious hashes"
        subtitle="Known-malicious file hashes. Every scan result is compared with this list."
        actions={
          <>
            <RefreshButton queryKey={maliciousHashKeys.list(query)} />
            <Button variant="contained" startIcon={<AddIcon />} onClick={() => setAdding(true)}>
              Add hash
            </Button>
          </>
        }
      />

      {hashes.isError && (
        <QueryError
          error={hashes.error}
          onRetry={() => void hashes.refetch()}
          updatedAt={hashes.data && hashes.dataUpdatedAt}
        />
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
