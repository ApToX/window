import { LazyTooltip } from './LazyTooltip';
import Typography from '@mui/material/Typography';
import { formatDateTime, formatRelative, isPast } from '../format';
import { useNow } from '../useNow';

interface RelativeTimeProps {
  value: string;
  /** Theme color path, e.g. "warning.main", once the time has passed. */
  pastColor?: string;
}

/** Relative time ("5 minutes ago") with the exact date and time on hover. */
export function RelativeTime({ value, pastColor }: RelativeTimeProps) {
  const text = useNow((now) => formatRelative(value, now));
  const past = useNow((now) => pastColor !== undefined && isPast(value, now));
  return (
    <LazyTooltip title={formatDateTime(value)}>
      <Typography
        component="time"
        variant="body2"
        dateTime={value}
        noWrap
        sx={{ color: past ? pastColor : undefined }}
      >
        {text}
      </Typography>
    </LazyTooltip>
  );
}
