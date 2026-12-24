import type { Page } from '@playwright/test';

import type { FromFrame } from '../src/frame/messages';

// A page's first Mermaid diagram is drawn cold: the frame loads Mermaid and runs the diagram type's code,
// over a second of CPU work on an idle machine, which a loaded one stretches past the 5 s an assertion waits
// for. A test of the app waits for the frame's report that it drew them instead, which only the test's
// timeout bounds. The frame harness has its own (firstDrawn in frame-page.tsx).

type Outcome = 'drawn' | 'failed';

declare global {
  interface Window {
    diagramsReported: Record<Outcome, Promise<void>>;
  }
}

// Has every load of the page from the next one on keep whether the frame reported a diagram it drew, and
// one it failed to draw.
export async function watchDiagrams(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const reported = (outcome: Outcome) =>
      new Promise<void>((resolve) => {
        window.addEventListener('message', function report(e: MessageEvent<FromFrame>) {
          if (e.data?.kind !== 'blocks' || e.data[outcome].length === 0) return;
          window.removeEventListener('message', report);
          resolve();
        });
      });
    window.diagramsReported = { drawn: reported('drawn'), failed: reported('failed') };
  });
}

// Resolves once the frame, in the page's current load, reported a diagram it drew, or one it failed to
// draw. Needs watchDiagrams before that load.
export async function diagramReported(page: Page, outcome: Outcome): Promise<void> {
  await page.evaluate((o) => window.diagramsReported[o], outcome);
}
