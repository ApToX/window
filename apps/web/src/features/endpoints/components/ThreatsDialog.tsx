import CloseIcon from '@mui/icons-material/Close';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TablePagination from '@mui/material/TablePagination';
import TableRow from '@mui/material/TableRow';
import Typography from '@mui/material/Typography';
import type { EndpointSummary } from '@window/contracts';
import { useState } from 'react';
import { MONOSPACE } from '../../../shared/styles';
import { CopyButton } from '../../../shared/components/CopyButton';
import { QueryError } from '../../../shared/components/QueryError';
import { RelativeTime } from '../../../shared/components/RelativeTime';
import { useThreats } from '../hooks';
import { EliminationStatusChip } from './EliminationStatusChip';

const PAGE_SIZE_OPTIONS = [25, 50, 100];

interface ThreatsDialogProps {
  open: boolean;
  /** Kept while the dialog fades out, so its content does not disappear early. */
  endpoint: EndpointSummary | null;
  onClose: () => void;
}

/** Malicious hashes from an endpoint's last scan and their elimination status. */
export function ThreatsDialog({ open, endpoint, onClose }: ThreatsDialogProps) {
  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth aria-labelledby="threats-title">
      <DialogTitle id="threats-title" sx={{ pr: 7 }}>
        Detected threats
        {endpoint && (
          // A span: a paragraph is not allowed inside the heading.
          <Typography
            component="span"
            variant="body2"
            color="text.secondary"
            sx={{ display: 'block', fontFamily: MONOSPACE }}
          >
            {endpoint.uuid}
          </Typography>
        )}
      </DialogTitle>
      <IconButton
        aria-label="Close"
        onClick={onClose}
        sx={{ position: 'absolute', right: 12, top: 12 }}
      >
        <CloseIcon />
      </IconButton>
      <DialogContent dividers>
        {/* Keyed so another endpoint starts on the first page. */}
        {endpoint && <ThreatsList key={endpoint.uuid} uuid={endpoint.uuid} />}
      </DialogContent>
    </Dialog>
  );
}

function ThreatsList({ uuid }: { uuid: string }) {
  // 1-based, as the API expects.
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_OPTIONS[0]);
  const threats = useThreats(uuid, { page, pageSize });

  if (threats.isPending) {
    return (
      <Stack spacing={1}>
        {[0, 1, 2].map((row) => (
          <Skeleton key={row} variant="rounded" height={36} />
        ))}
      </Stack>
    );
  }

  if (threats.isError) {
    return <QueryError error={threats.error} onRetry={() => void threats.refetch()} />;
  }

  const { items: rows, total } = threats.data;
  if (total === 0) {
    return <Alert severity="success">No malicious files in the last scan.</Alert>;
  }

  // A new scan can shrink the list below the current page; move back to its last page.
  const lastPage = Math.ceil(total / pageSize);
  if (page > lastPage) {
    setPage(lastPage);
  }

  return (
    <>
      <Box sx={{ height: 4 }}>{threats.isPlaceholderData && <LinearProgress />}</Box>
      <Table size="small" aria-label="Detected threats">
        <TableHead>
          <TableRow>
            <TableCell>Hash</TableCell>
            <TableCell>Elimination</TableCell>
            <TableCell>Detected</TableCell>
            <TableCell>Updated</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map((threat) => (
            <TableRow key={threat.hash}>
              <TableCell sx={{ fontFamily: MONOSPACE, fontSize: 13, wordBreak: 'break-all' }}>
                {threat.hash}
                <CopyButton value={threat.hash} label="Copy hash" />
              </TableCell>
              <TableCell>
                <EliminationStatusChip status={threat.status} />
              </TableCell>
              <TableCell>
                <RelativeTime value={threat.detectedAt} />
              </TableCell>
              <TableCell>
                <RelativeTime value={threat.updatedAt} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {total > PAGE_SIZE_OPTIONS[0] && (
        <TablePagination
          component="div"
          count={total}
          page={Math.min(page, lastPage) - 1}
          rowsPerPage={pageSize}
          rowsPerPageOptions={PAGE_SIZE_OPTIONS}
          onPageChange={(_, next) => setPage(next + 1)}
          onRowsPerPageChange={(event) => {
            setPageSize(Number(event.target.value));
            setPage(1);
          }}
        />
      )}
    </>
  );
}
