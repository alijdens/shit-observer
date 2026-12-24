import { afterEach, expect, test, vi } from 'vitest';

import { loadMermaid } from './mermaid';

const { initialize } = vi.hoisted(() => ({ initialize: vi.fn() }));
vi.mock('mermaid', () => ({ default: { initialize } }));

afterEach(() => {
  vi.unstubAllGlobals();
});

test('Mermaid is set up only once the doc’s font is loaded, and draws in it', async () => {
  const fonts = Promise.withResolvers<FontFace[]>();
  const load = vi.fn(() => fonts.promise);
  Object.defineProperty(document, 'fonts', { value: { load }, configurable: true });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  document.documentElement.style.setProperty('--font-body', "'Inter', sans-serif");

  let ready = false;
  const loading = loadMermaid().then(() => (ready = true));
  await vi.dynamicImportSettled();
  expect(load).toHaveBeenCalledWith("400 16px 'Inter', sans-serif");
  expect(ready).toBe(false);

  fonts.resolve([]);
  await loading;
  expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ themeVariables: expect.objectContaining({ fontFamily: "'Inter', sans-serif" }) }));
});
