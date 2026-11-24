import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import LinearProgress from '@mui/material/LinearProgress';
import Paper from '@mui/material/Paper';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TablePagination from '@mui/material/TablePagination';
import TableRow from '@mui/material/TableRow';
import { LazyTooltip } from '../../../shared/components/LazyTooltip';
import Typography from '@mui/material/Typography';
import visuallyHidden from '@mui/utils/visuallyHidden';
import type { MaliciousHash, Page, PageQuery } from '@window/contracts';
import { CopyButton } from '../../../shared/components/CopyButton';
import { RelativeTime } from '../../../shared/components/RelativeTime';
import { MONOSPACE } from '../../../shared/styles';

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100];

interface MaliciousHashesTableProps {
  data: Page<MaliciousHash>;
  query: PageQuery;
  loading: boolean;
  /** 1-based page. */
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  onRemove: (entry: MaliciousHash) => void;
}

export function MaliciousHashesTable({
  data,
  query,
  loading,
  onPageChange,
  onPageSizeChange,
  onRemove,
}: MaliciousHashesTableProps) {
  return (
    <Paper sx={{ overflow: 'hidden' }}>
      <Box sx={{ height: 4 }}>{loading && <LinearProgress />}</Box>
      <TableContainer>
        <Table size="small" aria-label="Malicious hashes">
          <TableHead>
            <TableRow>
              <TableCell>Hash</TableCell>
              <TableCell>Description</TableCell>
              <TableCell>Added</TableCell>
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
                <TableCell colSpan={4} align="center" sx={{ py: 6 }}>
                  <Typography color="text.secondary">The malicious list is empty.</Typography>
                </TableCell>
              </TableRow>
            )}
            {data.items.map((entry) => (
              <TableRow key={entry.hash} hover>
                <TableCell sx={{ fontFamily: MONOSPACE, fontSize: 13, wordBreak: 'break-all' }}>
                  {entry.hash}
                  <CopyButton value={entry.hash} label="Copy hash" />
                </TableCell>
                <TableCell>
                  {entry.description ?? (
                    <Typography component="span" variant="body2" color="text.disabled">
                      —
                    </Typography>
                  )}
                </TableCell>
                <TableCell>
                  <RelativeTime value={entry.createdAt} />
                </TableCell>
                <TableCell align="right">
                  <LazyTooltip title="Remove from the list">
                    <IconButton aria-label={`Remove ${entry.hash}`} onClick={() => onRemove(entry)}>
                      <DeleteOutlinedIcon />
                    </IconButton>
                  </LazyTooltip>
                </TableCell>
              </TableRow>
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
