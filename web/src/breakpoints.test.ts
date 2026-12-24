import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { onBreakpoints, under } from './breakpoints';
import { applyTextSize } from './textSize';

// A window width px wide, under a browser's default of 16px, whose width can change.
function windowOf(px: number) {
  const lists = new Map<string, { change?: () => void }>();
  window.matchMedia = (q: string) => {
    const rem = Number(/^\(min-width: ([\d.]+)rem\)$/.exec(q)?.[1]);
    const list = {
      get matches() {
        return px >= rem * 16;
      },
      addEventListener: (_: string, l: () => void) => void (list.change = l),
      removeEventListener: (_: string, l: () => void) => void (list.change === l && delete list.change),
    } as { matches: boolean; change?: () => void; addEventListener: unknown; removeEventListener: unknown };
    lists.set(q, list);
    return list as unknown as MediaQueryList;
  };
  onTestFinished(() => void delete (window as { matchMedia?: unknown }).matchMedia);
  return {
    asked: () => [...lists.keys()],
    // The lists asked last hear first, so one left listening from before has the last word.
    resize(to: number) {
      px = to;
      [...lists.values()].reverse().forEach((l) => l.change?.());
    },
  };
}

const marked = () => document.documentElement.dataset.under;

describe('the breakpoints', () => {
  it('are asked at the text size’s multiple of the browser’s default', () => {
    const win = windowOf(1000);
    applyTextSize(document, 'largest');
    expect(win.asked()).toEqual(['(min-width: 37.5rem)', '(min-width: 50rem)', '(min-width: 75rem)']);
  });

  it('a window is under at a larger text size where it wasn’t at the default, and the reverse at a smaller one', () => {
    windowOf(1000);
    applyTextSize(document, 'default');
    expect(marked()).toBe('');
    expect(under(60)).toBe(false);
    applyTextSize(document, 'largest');
    expect(marked()).toBe('60rem');
    expect(under(60)).toBe(true);

    windowOf(900);
    applyTextSize(document, 'default');
    expect(marked()).toBe('60rem');
    applyTextSize(document, 'smaller');
    expect(marked()).toBe('');
  });

  it('follow the window as it resizes, at the size last applied only, and tell their listeners', () => {
    const win = windowOf(1300);
    applyTextSize(document, 'default');
    applyTextSize(document, 'largest');
    const heard = vi.fn();
    onTestFinished(onBreakpoints(heard));

    win.resize(900);
    expect(marked()).toBe('60rem');
    expect(heard).toHaveBeenCalled();
    // 580px is past 30rem of the default (480px), but under it at 125% (600px).
    win.resize(580);
    expect(marked()).toBe('30rem 40rem 60rem');
  });

  it('leave a page that follows none wide', () => {
    expect(marked()).toBeUndefined();
    expect(under(30)).toBe(false);
    expect(under(60)).toBe(false);
  });
});
