import DarkModeIcon from '@mui/icons-material/DarkMode';
import LightModeIcon from '@mui/icons-material/LightMode';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import { useColorScheme } from '@mui/material/styles';

const LABEL = { light: 'Light theme', dark: 'Dark theme' } as const;

/** Toggles light ↔ dark. Until the user picks one, the OS scheme is shown. */
export function ColorModeToggle() {
  const { mode, systemMode, setMode } = useColorScheme();
  const current = mode === 'system' ? systemMode : mode;
  if (!current) {
    return null;
  }

  return (
    <Tooltip title={`${LABEL[current]} (click to change)`}>
      <IconButton
        color="inherit"
        aria-label={LABEL[current]}
        onClick={() => setMode(current === 'light' ? 'dark' : 'light')}
      >
        {current === 'light' ? <LightModeIcon /> : <DarkModeIcon />}
      </IconButton>
    </Tooltip>
  );
}
