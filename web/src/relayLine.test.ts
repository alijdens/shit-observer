import { describe, expect, it, vi } from 'vitest';

import { PROTOCOL_VERSION } from './channel/session';
import { relayLine } from './relayLine';

const health = (line: unknown) =>
  new Response(JSON.stringify({ version: '1.2.3', commit: 'abc', protocol_version: line }), { headers: { 'Content-Type': 'application/json' } });

describe('relayLine', () => {
  it("reads the line from the server's /health, asked uncached", async () => {
    const get = vi.fn(async () => health(PROTOCOL_VERSION + 1));
    expect(await relayLine(get)).toBe(PROTOCOL_VERSION + 1);
    expect(get).toHaveBeenCalledWith('/health', { cache: 'no-store' });
  });

  it('is undefined when the request fails', async () => {
    expect(await relayLine(async () => Promise.reject(new TypeError('Failed to fetch')))).toBeUndefined();
  });

  it.each([
    ['a 404', new Response('404 page not found', { status: 404 })],
    ["the app's page", new Response('<!doctype html><html></html>', { headers: { 'Content-Type': 'text/html' } })],
    ['JSON without a line', new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } })],
    ['a line that is not a number', health('5')],
    ['a line that is not a whole number', health(PROTOCOL_VERSION + 0.5)],
  ])('is undefined when the answer has no line: %s', async (_, res) => {
    expect(await relayLine(async () => res)).toBeUndefined();
  });
});
