import { describe, expect, it, vi } from 'vitest';

import { instanceHere } from './instanceHere';

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

describe('instanceHere', () => {
  it("reads the id from the origin's /instance, asked uncached", async () => {
    const get = vi.fn(async () => json({ id: 'q3JxV0d8pR2kM4tY7wNc9A' }));
    expect(await instanceHere(get)).toBe('q3JxV0d8pR2kM4tY7wNc9A');
    expect(get).toHaveBeenCalledWith('/instance', { cache: 'no-store' });
  });

  it('is undefined when the request fails', async () => {
    expect(await instanceHere(async () => Promise.reject(new TypeError('Failed to fetch')))).toBeUndefined();
  });

  it.each([
    ["the relay's 404", new Response('404 page not found', { status: 404 })],
    ["the app's page", new Response('<!doctype html><html></html>', { headers: { 'Content-Type': 'text/html' } })],
    ['a daemon not started yet', new Response('instance not started', { status: 503 })],
    ['an id in an error', new Response(JSON.stringify({ id: 'q3JxV0d8pR2kM4tY7wNc9A' }), { status: 500 })],
    ['JSON without an id', json({ ok: true })],
    ['an id that is not a string', json({ id: 5 })],
    ['an empty id', json({ id: '' })],
  ])('is undefined when the answer names no instance: %s', async (_, res) => {
    expect(await instanceHere(async () => res)).toBeUndefined();
  });
});
