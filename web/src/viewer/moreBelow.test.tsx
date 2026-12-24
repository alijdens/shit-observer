import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MoreLabel } from './MoreLabel';
import { useMoreBelow } from './moreBelow';

// jsdom lays nothing out: the box's sizes are these, and a resize is told to whoever observes its target.
let size: { client: number; scroll: number; top: number };
let observed: Map<Element, Set<() => void>>;

beforeEach(() => {
  size = { client: 60, scroll: 60, top: 0 };
  observed = new Map();
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => size.client);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => size.scroll);
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => size.top);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      targets = new Set<Element>();
      constructor(private callback: () => void) {}
      observe(el: Element) {
        this.targets.add(el);
        if (!observed.has(el)) observed.set(el, new Set());
        observed.get(el)!.add(this.callback);
      }
      disconnect() {
        for (const el of this.targets) observed.get(el)?.delete(this.callback);
        this.targets.clear();
      }
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const resize = (el: Element) => act(() => observed.get(el)?.forEach((r) => r()));

function Text({ enabled = true, children }: { enabled?: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const more = useMoreBelow(box, enabled);
  return (
    <>
      <div ref={box} data-testid="box">
        {children}
      </div>
      {more && <MoreLabel />}
    </>
  );
}

const label = () => screen.queryByText('…more');

describe('the continuation mark', () => {
  it('shows when the text goes on past what the box shows, and not when it fits', () => {
    size.scroll = 90;
    const { unmount } = render(<Text>Long</Text>);
    expect(label()).toBeInTheDocument();
    unmount();

    size.scroll = 60;
    render(<Text>Short</Text>);
    expect(label()).not.toBeInTheDocument();
  });

  it('ignores a pixel of rounding', () => {
    size.scroll = 61;
    render(<Text>Just fits</Text>);
    expect(label()).not.toBeInTheDocument();
  });

  it('follows a resize of the box, as a window resize re-wrapping the text', () => {
    render(<Text>Wraps</Text>);
    size.scroll = 90;
    resize(screen.getByTestId('box'));
    expect(label()).toBeInTheDocument();
    size.scroll = 60;
    resize(screen.getByTestId('box'));
    expect(label()).not.toBeInTheDocument();
  });

  it('follows the content inside growing past a cut that keeps the box its size', () => {
    render(
      <Text>
        <p>Grows</p>
      </Text>,
    );
    size.scroll = 90;
    resize(screen.getByText('Grows'));
    expect(label()).toBeInTheDocument();
  });

  it('follows the text changing, a bare text node included, and watches what it adds', async () => {
    const { rerender } = render(<Text>Short</Text>);
    size.scroll = 90;
    await act(async () => rerender(<Text>Now much longer</Text>));
    expect(label()).toBeInTheDocument();

    size.scroll = 60;
    await act(async () =>
      rerender(
        <Text>
          <p>Added</p>
        </Text>,
      ),
    );
    expect(label()).not.toBeInTheDocument();
    size.scroll = 90;
    resize(screen.getByText('Added'));
    expect(label()).toBeInTheDocument();
  });

  it('shows while there is more below the part scrolled to, and goes at the end', () => {
    size.scroll = 180;
    render(<Text>Scrolls</Text>);
    expect(label()).toBeInTheDocument();
    size.top = 60;
    fireEvent.scroll(screen.getByTestId('box'));
    expect(label()).toBeInTheDocument();
    size.top = 120;
    fireEvent.scroll(screen.getByTestId('box'));
    expect(label()).not.toBeInTheDocument();
  });

  it('shows only while enabled, read again each time it is', () => {
    size.scroll = 90;
    const { rerender } = render(<Text enabled={false}>Long</Text>);
    expect(label()).not.toBeInTheDocument();
    rerender(<Text>Long</Text>);
    expect(label()).toBeInTheDocument();
    rerender(<Text enabled={false}>Long</Text>);
    expect(label()).not.toBeInTheDocument();
    size.scroll = 60;
    rerender(<Text>Long</Text>);
    expect(label()).not.toBeInTheDocument();
  });
});
