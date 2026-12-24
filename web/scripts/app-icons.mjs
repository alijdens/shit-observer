// Rasterizes the web manifest's icons and the landing page's preview image from the logo's SVG files ("make brand", after outline-logo.py),
// with the Chrome the browser tests use. Its output is committed.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

const web = new URL('..', import.meta.url);
const icons = [
  { svg: 'src/brand/favicon.svg', png: 'public/icon-192.png', size: 192 },
  { svg: 'src/brand/favicon.svg', png: 'public/icon-512.png', size: 512 },
  { svg: 'src/brand/icon-maskable.svg', png: 'public/icon-maskable-512.png', size: 512 },
];

// The link preview card of the landing page (site/index.html): the light wordmark, 60% of the width,
// centred on the paper colour (tokens.css).
const card = { svg: 'src/brand/wordmark-light.svg', png: '../site/public/og-image.png', width: 1200, height: 630, paper: '#FBFAF7' };

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const preview = await browser.newPage({ viewport: { width: card.width, height: card.height } });
  const wordmark = readFileSync(new URL(card.svg, web), 'utf8').replace('<svg ', `<svg style="width:${card.width * 0.6}px;height:auto" `);
  await preview.setContent(
    `<!doctype html><style>body{margin:0;width:${card.width}px;height:${card.height}px;display:grid;place-items:center;background:${card.paper}}svg{display:block}</style>${wordmark}`,
  );
  await preview.screenshot({ path: fileURLToPath(new URL(card.png, web)) });
  await preview.close();

  for (const { svg, png, size } of icons) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    const markup = readFileSync(new URL(svg, web), 'utf8').replace('<svg ', `<svg width="${size}" height="${size}" `);
    await page.setContent(`<!doctype html><style>body{margin:0}svg{display:block}</style>${markup}`);
    await page.screenshot({ path: fileURLToPath(new URL(png, web)), omitBackground: true });
    await page.close();
  }
} finally {
  await browser.close();
}
