import { afterEach, expect, it, vi } from 'vitest';

import { setupBlocks } from './blocks';
import { renderMarkdown } from './render';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('controls only the tables and diagrams the frame rendered, not raw HTML with their classes', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const r = renderMarkdown('<div class="table-block"></div>\n\n<div class="mermaid-block"></div>\n\n| a |\n|---|\n| 1 |\n', document);
  const root = document.createElement('article');
  root.append(r.fragment);
  document.body.replaceChildren(root);

  const blocks = setupBlocks(r, { remap() {}, moved() {}, fullscreen() {} });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 100 50');
  blocks.drawn(root.querySelector('div.mermaid-block')!, svg);
  expect(r.tables).toHaveLength(1);
  expect([...root.querySelectorAll('.block-toolbar')].map((t) => t.parentElement)).toEqual(r.tables);
  blocks.dispose();
});
