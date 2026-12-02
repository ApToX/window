import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import HighlightOffIcon from '@mui/icons-material/HighlightOff';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import Chip, { type ChipProps } from '@mui/material/Chip';
import { LazyTooltip } from '../../../shared/components/LazyTooltip';
import { EndpointState } from '@window/contracts';
import type { ReactElement } from 'react';

const APPEARANCE: Record<
  EndpointState,
  { label: string; color: ChipProps['color']; icon: ReactElement; hint: string }
> = {
  [EndpointState.Active]: {
    label: 'Active',
    color: 'success',
    icon: <CheckCircleIcon />,
    hint: 'Contacted Window on time',
  },
  [EndpointState.Unstable]: {
    label: 'Unstable',
    color: 'warning',
    icon: <WarningAmberIcon />,
    hint: 'Missed its next expected time',
  },
  [EndpointState.Inactive]: {
    label: 'Inactive',
    color: 'error',
    icon: <HighlightOffIcon />,
    hint: 'Missed its next expected time and has been silent past the inactivity threshold',
  },
};

export function EndpointStateChip({ state }: { state: EndpointState }) {
  const { label, color, icon, hint } = APPEARANCE[state];
  return (
    <LazyTooltip title={hint}>
      <Chip label={label} color={color} icon={icon} variant="outlined" />
    </LazyTooltip>
  );
}
