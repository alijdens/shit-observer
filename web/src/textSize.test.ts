import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyTextSize, TEXT_SIZES } from './textSize';

const root = () => document.documentElement.style.fontSize;

// The module as a page that just loaded has it, with nothing shown yet.
async function loaded() {
  vi.resetModules();
  document.documentElement.style.fontSize = '';
  return import('./textSize');
}

// The size a page shows at once loaded.
async function reloaded() {
  const m = await loaded();
  m.restoreTextSize();
  return m.textSize();
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.style.fontSize = '';
});

describe('the text size', () => {
  it('sets the root’s font size to each step’s share of the browser’s default, and leaves the default to the browser', () => {
    const sizes = TEXT_SIZES.map((s) => {
      applyTextSize(document, s);
      return root();
    });
    expect(sizes).toEqual(['87.5%', '', '112.5%', '125%']);
  });

  it('is the default until one is chosen, then the one chosen, which listeners hear of', async () => {
    const { textSize, setTextSize, onTextSize } = await loaded();
    const heard = vi.fn();
    const stop = onTextSize(heard);
    expect(textSize()).toBe('default');
    setTextSize('larger');
    expect(textSize()).toBe('larger');
    expect(root()).toBe('112.5%');
    expect(heard).toHaveBeenCalledOnce();
    stop();
    setTextSize('default');
    expect(root()).toBe('');
    expect(heard).toHaveBeenCalledOnce();
  });

  it('is kept on the device: a page that loads later restores it, on its root too', async () => {
    (await loaded()).setTextSize('largest');
    expect(await reloaded()).toBe('largest');
    expect(root()).toBe('125%');
    (await loaded()).setTextSize('default');
    expect(await reloaded()).toBe('default');
    expect(root()).toBe('');
  });

  it('stays the default on a page that doesn’t restore it', async () => {
    (await loaded()).setTextSize('largest');
    expect((await loaded()).textSize()).toBe('default');
    expect(root()).toBe('');
  });

  it('is the default when the device kept something that isn’t a step, or keeps nothing', async () => {
    localStorage.setItem('shit.text-size', '300%');
    expect(await reloaded()).toBe('default');

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    const { textSize, setTextSize, restoreTextSize } = await loaded();
    restoreTextSize();
    expect(textSize()).toBe('default');
    // The choice still holds for the page.
    setTextSize('smaller');
    expect(textSize()).toBe('smaller');
    expect(root()).toBe('87.5%');
  });
});
