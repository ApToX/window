import CloseIcon from '@mui/icons-material/Close';
import Alert from '@mui/material/Alert';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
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
          <Typography variant="body2" color="text.secondary" sx={{ fontFamily: MONOSPACE }}>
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
  const threats = useThreats(uuid);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_OPTIONS[0]);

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

  if (threats.data.length === 0) {
    return <Alert severity="success">No malicious files in the last scan.</Alert>;
  }

  // The API returns the whole list (an endpoint can have ~1000 threats); mounting every row at
  // once blocked the page for seconds, so it is paged here. Clamped as a new scan can shrink it.
  const total = threats.data.length;
  const shown = Math.min(page, Math.ceil(total / pageSize) - 1);
  const rows = threats.data.slice(shown * pageSize, (shown + 1) * pageSize);

  return (
    <>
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
          page={shown}
          rowsPerPage={pageSize}
          rowsPerPageOptions={PAGE_SIZE_OPTIONS}
          onPageChange={(_, next) => setPage(next)}
          onRowsPerPageChange={(event) => {
            setPageSize(Number(event.target.value));
            setPage(0);
          }}
        />
      )}
    </>
  );
}
