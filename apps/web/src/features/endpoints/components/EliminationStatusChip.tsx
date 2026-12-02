import Chip, { type ChipProps } from '@mui/material/Chip';
import { EliminationStatus } from '@window/contracts';

const APPEARANCE: Record<EliminationStatus, { label: string; color: ChipProps['color'] }> = {
  [EliminationStatus.Pending]: { label: 'Pending', color: 'info' },
  [EliminationStatus.Eliminated]: { label: 'Eliminated', color: 'success' },
  [EliminationStatus.Failed]: { label: 'Failed', color: 'error' },
};

export function EliminationStatusChip({ status }: { status: EliminationStatus }) {
  const { label, color } = APPEARANCE[status];
  return <Chip label={label} color={color} />;
}
