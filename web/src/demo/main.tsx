import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';

import { Shell } from '../AppHeader';
import { applyTextSize } from '../textSize';
import { Demo } from './Demo';
import '../styles.css';

// At the default whatever the device chose, as the landing page around it.
applyTextSize(document, 'default');

// ?speed=<n> plays it n times as fast, for tests.
const speed = Number(new URLSearchParams(window.location.search).get('speed'));
const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MemoryRouter initialEntries={['/i/demo/r/demo']}>
      <Shell>
        <Demo speed={Number.isFinite(speed) && speed > 0 ? speed : 1} still={still} />
      </Shell>
    </MemoryRouter>
  </StrictMode>,
);
