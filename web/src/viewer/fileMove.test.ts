import { expect, it, onTestFinished, vi } from 'vitest';

import { move } from './fileMove';

it('stops the smooth scroll of the file left where it got to before the page shows the other', () => {
  let y = 500;
  Object.defineProperty(window, 'scrollY', { get: () => y, configurable: true });
  onTestFinished(() => void delete (window as { scrollY?: unknown }).scrollY);
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  onTestFinished(() => scrollTo.mockRestore());

  let before: unknown[] = [];
  move('out', () => {
    before = scrollTo.mock.calls.map(([to]) => to);
    // The other file is too short to scroll.
    y = 0;
  });
  expect(before).toEqual([{ top: 500, behavior: 'instant' }]);
});
