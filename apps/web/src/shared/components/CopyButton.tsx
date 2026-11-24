import CheckIcon from '@mui/icons-material/Check';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import visuallyHidden from '@mui/utils/visuallyHidden';
import { LazyTooltip } from './LazyTooltip';
import { useEffect, useRef, useState } from 'react';

interface CopyButtonProps {
  value: string;
  label: string;
}

export function CopyButton({ value, label }: CopyButtonProps) {
  const [result, setResult] = useState<'Copied' | 'Copy failed' | null>(null);
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);

  async function copy(): Promise<void> {
    try {
      // Also throws where there is no clipboard at all (plain HTTP on another host).
      await navigator.clipboard.writeText(value);
      setResult('Copied');
    } catch {
      setResult('Copy failed');
    }
    // A repeat click starts the time again.
    clearTimeout(reset.current);
    reset.current = setTimeout(() => setResult(null), 1500);
  }

  return (
    <>
      <LazyTooltip title={result ?? label}>
        <IconButton size="small" aria-label={label} onClick={() => void copy()}>
          {result === 'Copied' ? (
            <CheckIcon fontSize="inherit" />
          ) : (
            <ContentCopyIcon fontSize="inherit" />
          )}
        </IconButton>
      </LazyTooltip>
      {/* Always rendered, so screen readers announce the result when it appears. */}
      <Box component="span" role="status" sx={visuallyHidden}>
        {result}
      </Box>
    </>
  );
}
