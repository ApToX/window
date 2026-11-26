import ArrowForwardIcon from '@mui/icons-material/ArrowForward';
import GavelIcon from '@mui/icons-material/Gavel';
import ManageSearchIcon from '@mui/icons-material/ManageSearch';
import MonitorHeartIcon from '@mui/icons-material/MonitorHeart';
import SensorsIcon from '@mui/icons-material/Sensors';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import type { ReactNode } from 'react';
import { PageHeader } from '../../shared/components/PageHeader';
import type { PageId } from '../../shared/navigation';

const STEPS: { icon: ReactNode; title: string; text: string }[] = [
  {
    icon: <SensorsIcon color="primary" />,
    title: 'Report',
    text: 'Endpoint devices report the hashes of files that executed on them, on their own schedule over REST or on demand when Window sends a scan command over TCP. Every report says when the endpoint will contact Window next.',
  },
  {
    icon: <ManageSearchIcon color="primary" />,
    title: 'Analyse',
    text: 'Each reported hash is compared with the list of known malicious hashes, which you can change at any time. Matches become threats on the endpoint.',
  },
  {
    icon: <GavelIcon color="primary" />,
    title: 'Eliminate',
    text: 'Window sends a terminate command over TCP with the malicious files found, and records whether each one was eliminated.',
  },
  {
    icon: <MonitorHeartIcon color="primary" />,
    title: 'Monitor',
    text: 'Window tracks when each endpoint was last seen and when it is expected next, and flags endpoints that go quiet.',
  },
];

interface HomePageProps {
  /** Opens one of the app's other pages. */
  navigate: (page: PageId) => void;
}

/** What Window is for and how it works, with links to the working pages. */
export function HomePage({ navigate }: HomePageProps) {
  return (
    <>
      <PageHeader title="Welcome to Window" subtitle="Threat intelligence for endpoint devices" />

      <Typography sx={{ mb: 3, maxWidth: 760 }}>
        Window detects malicious activity on endpoint devices. Endpoints report the files that ran
        on them; Window checks those files against a list of known malicious hashes, tells the
        endpoint to terminate any it finds, and keeps track of whether every endpoint is still
        checking in.
      </Typography>

      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ mb: 5 }}>
        <Button
          variant="contained"
          endIcon={<ArrowForwardIcon />}
          onClick={() => navigate('endpoints')}
        >
          View endpoints
        </Button>
        <Button variant="outlined" onClick={() => navigate('hashes')}>
          Manage malicious hashes
        </Button>
      </Stack>

      <Typography variant="h6" component="h2" sx={{ mb: 2 }}>
        How it works
      </Typography>
      <Box
        component="ol"
        sx={{
          listStyle: 'none',
          p: 0,
          m: 0,
          display: 'grid',
          gap: 2,
          gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', md: 'repeat(4, 1fr)' },
        }}
      >
        {STEPS.map(({ icon, title, text }, index) => (
          <Paper component="li" key={title} sx={{ p: 2.5 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
              {icon}
              <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 600 }}>
                {index + 1}. {title}
              </Typography>
            </Stack>
            <Typography variant="body2" color="text.secondary">
              {text}
            </Typography>
          </Paper>
        ))}
      </Box>
    </>
  );
}
