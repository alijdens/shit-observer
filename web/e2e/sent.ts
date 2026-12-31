import type { Page } from '@playwright/test';

// Records what the page sends: request URLs and bodies, and WebSocket frames.
export function recordSent(page: Page): Buffer[] {
  const sent: Buffer[] = [];
  page.on('request', (r) => {
    sent.push(Buffer.from(r.url()));
    const body = r.postDataBuffer();
    if (body) sent.push(body);
  });
  page.on('websocket', (ws) => {
    sent.push(Buffer.from(ws.url()));
    ws.on('framesent', (f) => sent.push(Buffer.from(f.payload)));
  });
  return sent;
}
