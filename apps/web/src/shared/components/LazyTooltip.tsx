import Tooltip, { type TooltipProps } from '@mui/material/Tooltip';
import { useState } from 'react';

/** Stands in for the popper until the tooltip first opens. */
function NoPopper() {
  return null;
}

/**
 * MUI Tooltip for large lists. A closed Tooltip still renders its styled popper, whose styles are
 * re-serialized on every render; with a few tooltips per row that dominated each refresh. This one
 * renders the popper only from the first time it opens. The child, its listeners and its
 * accessible name are the same as with Tooltip.
 */
export function LazyTooltip({ slots, onOpen, ...props }: TooltipProps) {
  const [opened, setOpened] = useState(false);
  return (
    <Tooltip
      {...props}
      slots={opened ? slots : { ...slots, popper: NoPopper }}
      onOpen={(event) => {
        setOpened(true);
        onOpen?.(event);
      }}
    />
  );
}
