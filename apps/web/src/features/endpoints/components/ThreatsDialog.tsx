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
import TableRow from '@mui/material/TableRow';
import Typography from '@mui/material/Typography';
import type { EndpointSummary } from '@window/contracts';
import { MONOSPACE } from '../../../shared/styles';
import { CopyButton } from '../../../shared/components/CopyButton';
import { QueryError } from '../../../shared/components/QueryError';
import { RelativeTime } from '../../../shared/components/RelativeTime';
import { useThreats } from '../hooks';
import { EliminationStatusChip } from './EliminationStatusChip';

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
      <DialogContent dividers>{endpoint && <ThreatsList uuid={endpoint.uuid} />}</DialogContent>
    </Dialog>
  );
}

function ThreatsList({ uuid }: { uuid: string }) {
  const threats = useThreats(uuid);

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

  return (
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
        {threats.data.map((threat) => (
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
  );
}
