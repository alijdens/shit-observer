import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App';
import { APP_BASE } from './appPages';
import { catchInstallOffer } from './install';
import { takeMoveMark } from './lineMove';
import { NewVersion } from './NewVersion';
import { movePathsToFragment } from './reviewAddress';
import { restoreTextSize } from './textSize';
import './styles.css';

// Before the app renders, so it draws nothing at another size than the one chosen.
restoreTextSize();
catchInstallOffer();
takeMoveMark();
// After the mark, which holds the query the move went to.
movePathsToFragment();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* A navigation left to a transition isn't rendered before a Back right after it, which then changes
        nothing the page can see (viewer/threadHistory.ts). */}
    <BrowserRouter basename={APP_BASE} useTransitions={false}>
      <App />
    </BrowserRouter>
    <NewVersion />
  </StrictMode>,
);
