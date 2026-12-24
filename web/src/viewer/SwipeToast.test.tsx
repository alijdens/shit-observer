import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SwipeToast } from './SwipeToast';

afterEach(() => vi.unstubAllGlobals());

function open() {
  const onAct = vi.fn();
  const onDismiss = vi.fn();
  render(<SwipeToast text="The agent answered a thread" onAct={onAct} onDismiss={onDismiss} />);
  const act = screen.getByRole('button', { name: 'The agent answered a thread' });
  const toast = act.closest<HTMLElement>('.toast')!;
  vi.spyOn(toast, 'getBoundingClientRect').mockReturnValue({ width: 300 } as DOMRect);
  // A finger on the toast at each [x, ms after it went down] in turn.
  const drag = (...at: [number, number][]) =>
    at.forEach(([x, ms], i) => {
      const e = new PointerEvent(i === 0 ? 'pointerdown' : 'pointermove', { clientX: x, bubbles: true });
      // React takes a time of 0 for none.
      Object.defineProperty(e, 'timeStamp', { value: 1000 + ms });
      fireEvent(act, e);
    });
  // A drag let go where it ends, and the click the browser may make there.
  const swipe = (...at: [number, number][]) => {
    drag(...at);
    fireEvent.pointerUp(act);
    fireEvent.click(act, { detail: 1 });
  };
  return { act, toast, drag, swipe, onAct, onDismiss };
}

it('is two buttons, one named its text, which acts, and a Dismiss ×', () => {
  const { act, toast, onAct, onDismiss } = open();
  expect([...toast.children].map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['The agent answered a thread', 'Dismiss']);

  fireEvent.click(act);
  expect(onAct).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(onAct).toHaveBeenCalledOnce();
});

it('follows a sideways swipe, and springs back when let go short of a third of its width', () => {
  const { toast, swipe, onAct, onDismiss } = open();
  swipe([100, 0], [140, 200], [190, 400]);
  expect(toast.style.transform).toBe('');
  expect(toast).toHaveClass('settling');
  expect(onDismiss).not.toHaveBeenCalled();
  expect(onAct).not.toHaveBeenCalled();
});

it('slides off past a third of its width, either way, and is dismissed once off, without acting', () => {
  const { toast, swipe, onAct, onDismiss } = open();
  swipe([100, 0], [160, 200], [210, 400]);
  expect(toast).toHaveClass('leaving');
  expect(toast.style.transform).toBe(`translateX(${window.innerWidth}px)`);
  expect(onDismiss).not.toHaveBeenCalled();
  fireEvent.transitionEnd(toast);
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(onAct).not.toHaveBeenCalled();
});

it('slides off to the left too, and on a flick however short', () => {
  const { toast, swipe, onDismiss } = open();
  swipe([300, 0], [280, 10], [260, 20]);
  expect(toast.style.transform).toBe(`translateX(${-window.innerWidth}px)`);
  fireEvent.transitionEnd(toast);
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('springs back when flicked back toward where it started', () => {
  const { toast, swipe, onDismiss } = open();
  swipe([100, 0], [180, 200], [170, 205]);
  expect(toast).toHaveClass('settling');
  expect(onDismiss).not.toHaveBeenCalled();
});

it('springs back when the browser cancels the swipe, however far it went', () => {
  const { act, toast, drag, onDismiss } = open();
  drag([100, 0], [160, 200], [210, 400]);
  fireEvent.pointerCancel(act);
  expect(toast).toHaveClass('settling');
  expect(onDismiss).not.toHaveBeenCalled();
});

it('is dismissed at once, with no slide, when motion is reduced', () => {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(prefers-reduced-motion: reduce)' }));
  const { swipe, onDismiss } = open();
  swipe([100, 0], [160, 200], [210, 400]);
  expect(onDismiss).toHaveBeenCalledOnce();
});

describe('comes and goes', () => {
  const props = { onAct: () => {}, onDismiss: () => {} };
  const drawn = () => document.querySelector<HTMLElement>('.toast');

  it('rises in from below the window’s bottom, wherever it sits', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 700 } as DOMRect);
    render(<SwipeToast text="The agent answered a thread" {...props} />);
    expect(drawn()).toHaveClass('arriving');
    expect(drawn()!.style.getPropertyValue('--toast-below')).toBe(`${window.innerHeight - 700}px`);
    vi.restoreAllMocks();
  });

  it('stays drawn once its text is gone, out of reach, sliding down, and is gone once the motion ends', () => {
    const { rerender } = render(<SwipeToast text="The agent answered a thread" {...props} />);
    const toast = drawn()!;
    screen.getByRole('button', { name: 'Dismiss' }).focus();
    rerender(<SwipeToast {...props} />);
    expect(drawn()).toBe(toast);
    expect(toast).toHaveClass('going');
    expect(toast).toHaveTextContent('The agent answered a thread');
    expect(toast).toHaveAttribute('inert');
    expect(screen.queryByRole('button', { name: 'The agent answered a thread' })).toBeNull();
    expect(document.activeElement).toBe(document.body);
    fireEvent.animationEnd(toast);
    expect(drawn()).toBeNull();
  });

  it('keeps its entrance when its text changes, and plays it again for a toast after one has gone, or is going', () => {
    const { rerender } = render(<SwipeToast text="The agent answered a thread" {...props} />);
    const first = drawn()!;
    rerender(<SwipeToast text="The agent answered 2 threads" {...props} />);
    expect(drawn()).toBe(first);
    expect(first).toHaveTextContent('The agent answered 2 threads');

    rerender(<SwipeToast {...props} />);
    rerender(<SwipeToast text="The agent resolved a thread" {...props} />);
    const second = drawn()!;
    expect(second).not.toBe(first);
    expect(first).not.toBeInTheDocument();
    expect(second).toHaveClass('arriving');
    expect(second).not.toHaveClass('going');

    rerender(<SwipeToast {...props} />);
    fireEvent.animationEnd(second);
    rerender(<SwipeToast text="The agent opened a thread" {...props} />);
    expect(drawn()).not.toBe(second);
    expect(drawn()).toHaveClass('arriving');

    // The same text again, while the one that said it is going.
    const third = drawn()!;
    rerender(<SwipeToast {...props} />);
    rerender(<SwipeToast text="The agent opened a thread" {...props} />);
    expect(drawn()).not.toBe(third);
    expect(drawn()).toHaveClass('arriving');
    expect(drawn()).not.toHaveClass('going');
  });

  it('is gone at once after a swipe slid it off, with no slide down', () => {
    function Shown() {
      const [text, setText] = useState<string | undefined>('The agent answered a thread');
      return <SwipeToast text={text} onAct={() => {}} onDismiss={() => setText(undefined)} />;
    }
    render(<Shown />);
    const toast = drawn()!;
    vi.spyOn(toast, 'getBoundingClientRect').mockReturnValue({ width: 300 } as DOMRect);
    const act = screen.getByRole('button', { name: 'The agent answered a thread' });
    [100, 160, 210].forEach((x, i) => fireEvent(act, new PointerEvent(i === 0 ? 'pointerdown' : 'pointermove', { clientX: x, bubbles: true })));
    fireEvent.pointerUp(act);
    expect(toast).toHaveClass('leaving');
    fireEvent.transitionEnd(toast);
    expect(drawn()).toBeNull();
  });

  it('comes and goes at once when motion is reduced', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(prefers-reduced-motion: reduce)' }));
    const { rerender } = render(<SwipeToast text="The agent answered a thread" {...props} />);
    expect(drawn()).not.toHaveClass('arriving');
    rerender(<SwipeToast {...props} />);
    expect(drawn()).toBeNull();
  });
});
