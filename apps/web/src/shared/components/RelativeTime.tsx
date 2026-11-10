import { LazyTooltip } from './LazyTooltip';
import Typography from '@mui/material/Typography';
import { formatDateTime, formatRelative } from '../format';

interface RelativeTimeProps {
  value: string;
  /** Theme color path, e.g. "warning.main". */
  color?: string;
}

/** Relative time ("5 minutes ago") with the exact date and time on hover. */
export function RelativeTime({ value, color }: RelativeTimeProps) {
  return (
    <LazyTooltip title={formatDateTime(value)}>
      <Typography component="time" variant="body2" dateTime={value} noWrap sx={{ color }}>
        {formatRelative(value)}
      </Typography>
    </LazyTooltip>
  );
}
