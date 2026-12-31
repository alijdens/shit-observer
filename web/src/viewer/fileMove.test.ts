import { expect, it, onTestFinished, vi } from 'vitest';

import { move } from './fileMove';
import { ownerScrolls } from './scroll';

it('stops the smooth scroll of the file left where it got to before the page shows the other', () => {
  let y = 500;
  Object.defineProperty(window, 'scrollY', { get: () => y, configurable: true });
  onTestFinished(() => void delete (window as { scrollY?: unknown }).scrollY);
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  onTestFinished(() => scrollTo.mockRestore());

  let before: unknown[] = [];
  let byOwner = true;
  move('out', () => {
    byOwner = ownerScrolls(window);
    before = scrollTo.mock.calls.map(([to]) => to);
    // The other file is too short to scroll.
    y = 0;
  });
  expect(before).toEqual([{ top: 500, behavior: 'instant' }]);
  // Where the page goes from there isn't the owner's scrolling.
  expect(byOwner).toBe(false);
  window.dispatchEvent(new Event('scrollend'));
});
