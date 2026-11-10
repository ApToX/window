import DarkModeIcon from '@mui/icons-material/DarkMode';
import LightModeIcon from '@mui/icons-material/LightMode';
import SettingsBrightnessIcon from '@mui/icons-material/SettingsBrightness';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import { useColorScheme } from '@mui/material/styles';

const NEXT = { system: 'light', light: 'dark', dark: 'system' } as const;
const LABEL = { system: 'System theme', light: 'Light theme', dark: 'Dark theme' } as const;

/** Cycles system → light → dark. */
export function ColorModeToggle() {
  const { mode, setMode } = useColorScheme();
  if (!mode) {
    return null;
  }

  return (
    <Tooltip title={`${LABEL[mode]} (click to change)`}>
      <IconButton color="inherit" aria-label={LABEL[mode]} onClick={() => setMode(NEXT[mode])}>
        {mode === 'light' && <LightModeIcon />}
        {mode === 'dark' && <DarkModeIcon />}
        {mode === 'system' && <SettingsBrightnessIcon />}
      </IconButton>
    </Tooltip>
  );
}
