import CableIcon from '@mui/icons-material/Cable';
import GppMaybeIcon from '@mui/icons-material/GppMaybe';
import HourglassTopIcon from '@mui/icons-material/HourglassTop';
import RadarIcon from '@mui/icons-material/Radar';
import Badge from '@mui/material/Badge';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TablePagination from '@mui/material/TablePagination';
import TableRow from '@mui/material/TableRow';
import TableSortLabel from '@mui/material/TableSortLabel';
import { LazyTooltip } from '../../../shared/components/LazyTooltip';
import Typography from '@mui/material/Typography';
import visuallyHidden from '@mui/utils/visuallyHidden';
import type { EndpointQuery, EndpointSortField, EndpointSummary, Page } from '@window/contracts';
import { memo } from 'react';
import { CopyButton } from '../../../shared/components/CopyButton';
import { RelativeTime } from '../../../shared/components/RelativeTime';
import { formatRelative } from '../../../shared/format';
import { MONOSPACE } from '../../../shared/styles';
import { useNow } from '../../../shared/useNow';
import { EndpointStateChip } from './EndpointStateChip';

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];

const COLUMNS: { field: EndpointSortField; label: string; align?: 'right' }[] = [
  { field: 'uuid', label: 'UUID' },
  { field: 'state', label: 'State' },
  { field: 'lastSeenAt', label: 'Last seen' },
  { field: 'nextExpectedAt', label: 'Next expected' },
  { field: 'threatsCount', label: 'Threats', align: 'right' },
  { field: 'lastCommunicationType', label: 'Last communication' },
];

interface EndpointsTableProps {
  data: Page<EndpointSummary>;
  query: EndpointQuery;
  loading: boolean;
  onSort: (field: EndpointSortField) => void;
  /** 1-based page. */
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  onShowThreats: (endpoint: EndpointSummary) => void;
  onScan: (endpoint: EndpointSummary) => void;
}

export function EndpointsTable({
  data,
  query,
  loading,
  onSort,
  onPageChange,
  onPageSizeChange,
  onShowThreats,
  onScan,
}: EndpointsTableProps) {
  return (
    <Paper sx={{ overflow: 'hidden' }}>
      <Box sx={{ height: 4 }}>{loading && <LinearProgress />}</Box>
      <TableContainer>
        <Table size="small" aria-label="Endpoints">
          <TableHead>
            <TableRow>
              {COLUMNS.map(({ field, label, align }) => (
                <TableCell
                  key={field}
                  align={align}
                  sortDirection={query.sortBy === field ? query.sortDir : false}
                >
                  <TableSortLabel
                    active={query.sortBy === field}
                    direction={query.sortBy === field ? query.sortDir : 'asc'}
                    onClick={() => onSort(field)}
                  >
                    {label}
                  </TableSortLabel>
                </TableCell>
              ))}
              <TableCell align="right" sx={{ position: 'relative' }}>
                <Box component="span" sx={visuallyHidden}>
                  Actions
                </Box>
              </TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {data.items.length === 0 && (
              <TableRow>
                <TableCell colSpan={COLUMNS.length + 1} align="center" sx={{ py: 6 }}>
                  <Typography color="text.secondary">
                    No endpoint has reported yet. Endpoints appear after their first REST call.
                  </Typography>
                </TableCell>
              </TableRow>
            )}
            {data.items.map((endpoint) => (
              <EndpointRow
                key={endpoint.uuid}
                endpoint={endpoint}
                onShowThreats={onShowThreats}
                onScan={onScan}
              />
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      <TablePagination
        component="div"
        count={data.total}
        page={query.page - 1}
        rowsPerPage={query.pageSize}
        rowsPerPageOptions={PAGE_SIZE_OPTIONS}
        onPageChange={(_, page) => onPageChange(page + 1)}
        onRowsPerPageChange={(event) => onPageSizeChange(Number(event.target.value))}
      />
    </Paper>
  );
}

interface EndpointRowProps {
  endpoint: EndpointSummary;
  onShowThreats: (endpoint: EndpointSummary) => void;
  onScan: (endpoint: EndpointSummary) => void;
}

// Memoized: a refresh keeps unchanged rows' objects (structural sharing), so only changed rows render.
const EndpointRow = memo(function EndpointRow({
  endpoint,
  onShowThreats,
  onScan,
}: EndpointRowProps) {
  return (
    <TableRow hover>
      <TableCell sx={{ whiteSpace: 'nowrap' }}>
        <Typography component="span" variant="body2" sx={{ fontFamily: MONOSPACE }}>
          {endpoint.uuid}
        </Typography>
        <CopyButton value={endpoint.uuid} label="Copy UUID" />
      </TableCell>
      <TableCell>
        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
          <EndpointStateChip state={endpoint.state} />
          {endpoint.connected && (
            <LazyTooltip title="Connected over TCP">
              <CableIcon color="success" fontSize="small" titleAccess="Connected over TCP" />
            </LazyTooltip>
          )}
        </Stack>
      </TableCell>
      <TableCell>
        <RelativeTime value={endpoint.lastSeenAt} />
      </TableCell>
      <TableCell>
        {endpoint.nextExpectedAt ? (
          <RelativeTime value={endpoint.nextExpectedAt} pastColor="warning.main" />
        ) : (
          <LazyTooltip title="The endpoint has not said when it will report">
            <Typography variant="body2" color="text.disabled">
              —
            </Typography>
          </LazyTooltip>
        )}
      </TableCell>
      <TableCell align="right">
        {endpoint.threatsCount === null ? (
          <LazyTooltip title="The last report is still being checked against the malicious list">
            <Chip label="Analysing…" variant="outlined" />
          </LazyTooltip>
        ) : endpoint.threatsCount > 0 ? (
          <Chip
            icon={<GppMaybeIcon />}
            label={endpoint.threatsCount}
            color="error"
            clickable
            onClick={() => onShowThreats(endpoint)}
            aria-label={`Show ${endpoint.threatsCount} ${endpoint.threatsCount === 1 ? 'threat' : 'threats'}`}
          />
        ) : (
          <Chip
            label="0"
            variant="outlined"
            clickable
            onClick={() => onShowThreats(endpoint)}
            aria-label="Show threats"
          />
        )}
      </TableCell>
      <TableCell>
        <Chip label={endpoint.lastCommunicationType} variant="outlined" />
      </TableCell>
      <TableCell align="right">
        {endpoint.scanRequestedAt ? (
          <PendingScanButton
            uuid={endpoint.uuid}
            connected={endpoint.connected}
            requestedAt={endpoint.scanRequestedAt}
          />
        ) : (
          <LazyTooltip
            title={
              endpoint.connected
                ? 'Scan now over TCP'
                : 'Queue a scan; it is sent when the endpoint connects'
            }
          >
            <IconButton aria-label={`Scan ${endpoint.uuid}`} onClick={() => onScan(endpoint)}>
              <RadarIcon />
            </IconButton>
          </LazyTooltip>
        )}
      </TableCell>
    </TableRow>
  );
});

interface PendingScanButtonProps {
  uuid: string;
  connected: boolean;
  requestedAt: string;
}

// Its own component, so the clock re-renders this cell, not the row, when "requested …" changes.
function PendingScanButton({ uuid, connected, requestedAt }: PendingScanButtonProps) {
  const requested = useNow((now) => formatRelative(requestedAt, now));
  return (
    // One open scan per endpoint: the button stays off until the endpoint answers it.
    // A badge, not a chip beside it, so the column keeps its width and the button stays in view.
    <LazyTooltip
      title={`${connected ? 'Awaiting endpoint' : 'Scan queued'}: requested ${requested}, ${
        connected
          ? 'sent and waiting for the endpoint to answer'
          : 'it is sent when the endpoint connects'
      }`}
    >
      <Badge
        overlap="circular"
        color="info"
        badgeContent={<HourglassTopIcon sx={{ fontSize: 12 }} />}
      >
        <IconButton aria-label={`Scan ${uuid}`} disabled>
          <RadarIcon />
        </IconButton>
        <Box component="span" sx={visuallyHidden}>
          {connected ? 'Awaiting endpoint' : 'Scan queued'}
        </Box>
      </Badge>
    </LazyTooltip>
  );
}
