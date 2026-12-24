// Waits for tests that play the landing's demo on a stepped clock.
import type { Frame, FrameLocator, Locator, Page } from '@playwright/test';

// A wait plays a tenth of a second of the demo's clock per poll, and on a busy machine a poll takes long enough
// for some tests that play the demo to outlast Playwright's 30s.
export const TEST_MS = 90_000;

type Glowed = { glowed: string[] };

// The glow over a changed passage lasts a second of the real clock, and a camera glide a second divided by the
// demo's speed, which a poll on a busy machine can miss. So each frame keeps the text of what glowed: of a
// block with the glow's class, or of the block a new version's glow stroke is drawn over. Call before the
// page loads.
export async function keepGlowed(page: Page) {
  await page.addInitScript(() => {
    const glowed: string[] = ((window as unknown as Glowed).glowed = []);
    new MutationObserver((changes) => {
      for (const { type, target, addedNodes } of changes) {
        if (type === 'attributes' && (target as Element).classList.contains('shit-flash')) glowed.push(target.textContent!);
        for (const node of addedNodes) {
          if (!(node instanceof Element) || !node.matches('.marker.word-glow')) continue;
          const stroke = node.getBoundingClientRect();
          const y = stroke.top + stroke.height / 2;
          for (const block of document.querySelectorAll('#doc :is(p, li, h1, h2, h3, h4, tr, pre)')) {
            const box = block.getBoundingClientRect();
            if (y > box.top && y < box.bottom) glowed.push(block.textContent!);
          }
        }
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  });
}

export const hasGlowed = (frame: Frame | FrameLocator, text: string) =>
  frame.locator('body').evaluate((_, text) => (window as unknown as Glowed).glowed.some((t) => t.includes(text)), text);

// Pauses the next glide of the demo's frame as it starts. The landing page moves its camera by setting the
// style of the frame's box, and asking for the animations right then starts the glide before a frame is drawn.
export const holdGlide = (iframe: Locator) =>
  iframe.evaluate((f) => {
    const camera = new MutationObserver(() => {
      const glides = f.getAnimations();
      for (const a of glides) a.pause();
      if (glides.length > 0) camera.disconnect();
    });
    camera.observe(f.parentElement!, { attributes: true, attributeFilter: ['style'] });
  });
