import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useBackCloses } from './backCloses';

function Sheets({ open, close }: { open: boolean; close: () => void }) {
  useBackCloses(open, close);
  return null;
}

// The next pops. The timeout only bounds a test whose pops never come.
const popped = (count = 1) =>
  new Promise<void>((resolve, reject) => {
    const pop = () => {
      if (--count > 0) return;
      window.removeEventListener('popstate', pop);
      resolve();
    };
    window.addEventListener('popstate', pop);
    setTimeout(() => reject(new Error('no popstate')), 1000);
  });

// The browser's Back, once its pop came.
async function back() {
  const done = popped();
  window.history.back();
  await act(() => done);
}

// The page's entry, with the router's state and a browser's scroll restoration, which jsdom lacks, as a
// test starts.
function page() {
  window.history.pushState({ usr: null, key: 'page', idx: 1 }, '', '/r/r1');
  window.history.scrollRestoration = 'auto';
  return window.history.length;
}

describe('Back on open sheets', () => {
  it('closes them, leaving the page’s entry with its URL and state', async () => {
    const length = page();
    const close = vi.fn();
    const { rerender } = render(<Sheets open close={close} />);
    expect(window.history.length).toBe(length + 1);
    expect(window.location.pathname).toBe('/r/r1');
    expect(window.history.state).toMatchObject({ key: 'page', idx: 1 });

    await back();
    expect(close).toHaveBeenCalledTimes(1);
    rerender(<Sheets open={false} close={close} />);
    expect(window.history.state).toEqual({ usr: null, key: 'page', idx: 1 });
    expect(window.location.pathname).toBe('/r/r1');
  });

  it('closes them one at a time while one stays open', async () => {
    page();
    const close = vi.fn();
    const { rerender } = render(<Sheets open close={close} />);
    await back();
    expect(window.history.state).not.toHaveProperty('sheet');
    // close closed the top one, and the page renders again with another still open.
    rerender(<Sheets open close={close} />);
    expect(window.history.state).toMatchObject({ sheet: true });
    await back();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('take their entry back when closed otherwise, and push one entry while they stay open', async () => {
    const length = page();
    const close = vi.fn();
    const { rerender } = render(<Sheets open close={close} />);
    rerender(<Sheets open close={close} />);
    expect(window.history.length).toBe(length + 1);

    const done = popped();
    rerender(<Sheets open={false} close={close} />);
    await act(() => done);
    expect(window.history.state).toEqual({ usr: null, key: 'page', idx: 1 });
    expect(close).not.toHaveBeenCalled();
  });

  it('opened again before their entry is taken back get another once it is, which Back takes', async () => {
    page();
    const close = vi.fn();
    const { rerender } = render(<Sheets open close={close} />);
    const done = popped();
    rerender(<Sheets open={false} close={close} />);
    rerender(<Sheets open close={close} />);
    await act(() => done);
    expect(close).not.toHaveBeenCalled();
    expect(window.history.state).toMatchObject({ sheet: true, key: 'page' });

    await back();
    expect(close).toHaveBeenCalledTimes(1);
    expect(window.history.state).toEqual({ usr: null, key: 'page', idx: 1 });
  });

  it('leave the doc where it is as Back or closing them comes back to the page’s entry, whose scroll restoration is its own again', async () => {
    page();
    const close = vi.fn();
    const { rerender } = render(<Sheets open close={close} />);
    expect(window.history.scrollRestoration).toBe('manual');
    await back();
    expect(window.history.scrollRestoration).toBe('auto');

    rerender(<Sheets open={false} close={close} />);
    rerender(<Sheets open close={close} />);
    expect(window.history.scrollRestoration).toBe('manual');
    const done = popped();
    rerender(<Sheets open={false} close={close} />);
    await act(() => done);
    expect(window.history.scrollRestoration).toBe('auto');
  });

  it('leave the history alone while closed', async () => {
    const length = page();
    const close = vi.fn();
    const { rerender, unmount } = render(<Sheets open={false} close={close} />);
    rerender(<Sheets open={false} close={close} />);
    unmount();
    expect(window.history.length).toBe(length);
    expect(window.history.state).toEqual({ usr: null, key: 'page', idx: 1 });
  });

  it('leave the history alone in a frame, whose history is the page framing it', async () => {
    const length = page();
    // self, not top, which a vm context's window doesn't let a test redefine (vite.config.ts).
    vi.spyOn(window, 'self', 'get').mockReturnValue({} as Window & typeof globalThis);
    try {
      const close = vi.fn();
      const { rerender, unmount } = render(<Sheets open close={close} />);
      expect(window.history.length).toBe(length);
      rerender(<Sheets open={false} close={close} />);
      unmount();
      expect(window.history.length).toBe(length);
      expect(window.history.state).toEqual({ usr: null, key: 'page', idx: 1 });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('don’t take back an entry the router pushed after theirs', () => {
    page();
    const close = vi.fn();
    const go = vi.spyOn(window.history, 'back');
    const { rerender } = render(<Sheets open close={close} />);
    window.history.pushState({ usr: null, key: 'other', idx: 2 }, '', '/r/r2');
    rerender(<Sheets open={false} close={close} />);
    expect(go).not.toHaveBeenCalled();
    go.mockRestore();
  });

  it('take back their entry Back comes to after the router left it behind, so the next Back leaves the page', async () => {
    page();
    const { unmount } = render(<Sheets open close={vi.fn()} />);
    window.history.pushState({ usr: null, key: 'other', idx: 2 }, '', '/r/r1#doc=plan.md');
    unmount();

    // The user's Back, then the one taking the entry back.
    const done = popped(2);
    window.history.back();
    await act(() => done);
    expect(window.history.state).toEqual({ usr: null, key: 'page', idx: 1 });
  });

  it('close one at a time when one opened over another, whichever the page holds first', async () => {
    page();
    const [under, over] = [vi.fn(), vi.fn()];
    const both = (openUnder: boolean, openOver: boolean) => (
      <>
        <Sheets open={openOver} close={over} />
        <Sheets open={openUnder} close={under} />
      </>
    );
    const { rerender } = render(both(true, false));
    rerender(both(true, true));
    await back();
    expect(over).toHaveBeenCalledTimes(1);
    expect(under).not.toHaveBeenCalled();
    rerender(both(true, false));
    expect(window.history.state).toMatchObject({ sheet: true });
    await back();
    expect(under).toHaveBeenCalledTimes(1);
    expect(window.history.state).toEqual({ usr: null, key: 'page', idx: 1 });
  });

  it('take their entry back when the page goes', async () => {
    page();
    const { unmount } = render(<Sheets open close={vi.fn()} />);
    const done = popped();
    unmount();
    await done;
    expect(window.history.state).toEqual({ usr: null, key: 'page', idx: 1 });
  });
});
