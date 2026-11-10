import ShieldIcon from '@mui/icons-material/Shield';
import AppBar from '@mui/material/AppBar';
import Box from '@mui/material/Box';
import ButtonBase from '@mui/material/ButtonBase';
import Container from '@mui/material/Container';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import Toolbar from '@mui/material/Toolbar';
import Typography from '@mui/material/Typography';
import { type ComponentType, useState } from 'react';
import { EndpointsPage } from '../features/endpoints';
import { HomePage } from '../features/home';
import { MaliciousHashesPage } from '../features/malicious-hashes';
import { ColorModeToggle } from './ColorModeToggle';

type PageId = 'home' | 'endpoints' | 'hashes';

interface Page {
  /** Label of the page's tab; pages without one (home) are reached another way. */
  tab?: string;
  Component: ComponentType<{ navigate: (page: PageId) => void }>;
}

const PAGES: Record<PageId, Page> = {
  home: { Component: HomePage },
  endpoints: { tab: 'Endpoints', Component: EndpointsPage },
  hashes: { tab: 'Malicious hashes', Component: MaliciousHashesPage },
};

export function App() {
  const [page, setPage] = useState<PageId>('home');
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
          <ButtonBase
            onClick={() => setPage('home')}
            aria-label="Window home"
            aria-current={page === 'home' ? 'page' : undefined}
            sx={{ gap: 1, px: 1, py: 0.5, ml: -1, borderRadius: 1 }}
          >
            <ShieldIcon color="primary" />
            <Typography variant="h6" component="span" sx={{ fontWeight: 700 }}>
              Window
            </Typography>
          </ButtonBase>
          <Tabs
            // No tab is selected on a page that has none.
            value={PAGES[page].tab ? page : false}
            onChange={(_, value: PageId) => setPage(value)}
            sx={{
              flexGrow: 1,
              alignSelf: 'stretch',
              '& .MuiTabs-list': { height: '100%' },
            }}
          >
            {Object.entries(PAGES).map(
              ([id, { tab }]) => tab && <Tab key={id} value={id} label={tab} />,
            )}
          </Tabs>
          <ColorModeToggle />
        </Toolbar>
      </AppBar>

      <Container maxWidth="lg" component="main" sx={{ py: 4 }}>
        <Component navigate={setPage} />
      </Container>
    </Box>
  );
}
