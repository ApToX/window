import ShieldIcon from '@mui/icons-material/Shield';
import AppBar from '@mui/material/AppBar';
import Box from '@mui/material/Box';
import Container from '@mui/material/Container';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import Toolbar from '@mui/material/Toolbar';
import Typography from '@mui/material/Typography';
import { useState } from 'react';
import { EndpointsPage } from '../features/endpoints';
import { MaliciousHashesPage } from '../features/malicious-hashes';
import { ColorModeToggle } from './ColorModeToggle';

const PAGES = {
  endpoints: { label: 'Endpoints', Component: EndpointsPage },
  hashes: { label: 'Malicious hashes', Component: MaliciousHashesPage },
} as const;

type PageId = keyof typeof PAGES;

export function App() {
  const [page, setPage] = useState<PageId>('endpoints');
  const { Component } = PAGES[page];

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'background.default' }}>
      <AppBar
        position="sticky"
        color="inherit"
        elevation={0}
        sx={{ borderBottom: 1, borderColor: 'divider' }}
      >
        <Toolbar sx={{ gap: 3 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <ShieldIcon color="primary" />
            <Typography variant="h6" component="span" sx={{ fontWeight: 700 }}>
              Window
            </Typography>
          </Box>
          <Tabs
            value={page}
            onChange={(_, value: PageId) => setPage(value)}
            sx={{
              flexGrow: 1,
              alignSelf: 'stretch',
              '& .MuiTabs-flexContainer': { height: '100%' },
            }}
          >
            {Object.entries(PAGES).map(([id, { label }]) => (
              <Tab key={id} value={id} label={label} />
            ))}
          </Tabs>
          <ColorModeToggle />
        </Toolbar>
      </AppBar>

      <Container maxWidth="lg" component="main" sx={{ py: 4 }}>
        <Component />
      </Container>
    </Box>
  );
}
