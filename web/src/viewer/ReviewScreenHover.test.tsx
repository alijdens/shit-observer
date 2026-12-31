import { act, fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { HOVER_DELAY } from './CirclePreview';
import { STEP_DELAY } from './hovered';
import { commentMessage, fromFrame, liveScreen, media, selectSpec, threadMessage } from './screenTesting';

// The mouse on a passage, as the frame says, or on a card. jsdom
// lays nothing out, so no card is in view.

const rect = { top: 100, left: 0, width: 100, height: 16 };
const spec = threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why **this** <b>way</b>?', true), commentMessage(2n, Author.AGENT, 'Speed.')]);
const other = threadMessage(8n, [commentMessage(3n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Other');
const gone = threadMessage(9n, [commentMessage(4n, Author.OWNER, 'Gone?', false, 9n)], PlacementState.DETACHED, 'Gone');

const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
const label = () => document.querySelector('.passage-label');
const point = (id: string | null, over = true) => fromFrame({ kind: 'pointed', seq: 1, over, id, line: id === null ? null : rect });
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const move = (on: Element, over = {}) => act(() => void fireEvent.pointerMove(on, { pointerType: 'mouse', ...over }));
const outlines = (posted: unknown[]) => posted.flatMap((m) => ((m as { kind: string }).kind === 'outline' ? [(m as { id: string | null }).id] : []));

function shown(threads = [spec, other], over = {}) {
  const s = liveScreen(threads, over);
  fromFrame({ kind: 'positions', seq: 1, positions: threads.map((t) => ({ id: `t${t.id}`, rects: [rect] })) });
  return s;
}

describe('the mouse on a thread', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
  });

  it('on its passage, steps its card and outlines the passage after a moment, until it leaves', () => {
    const { posted, review } = shown();
    point('t7');
    wait(STEP_DELAY - 1);
    expect(card('Spec')).not.toHaveClass('stepped');
    expect(outlines(posted)).toEqual([]);
    wait(1);
    expect(card('Spec')).toHaveClass('stepped', 'preview');
    expect(card('Other')).not.toHaveClass('stepped');
    expect(outlines(posted)).toEqual(['t7']);
    // With nothing pinned there is no label, and the thread's replies are still new.
    wait(HOVER_DELAY);
    expect(label()).toBeNull();
    expect(review.state.device.seen).toEqual({});

    point(null);
    expect(card('Spec')).not.toHaveClass('stepped');
    expect(outlines(posted)).toEqual(['t7', null]);
  });

  it('on its card, steps the card and outlines the passage, but not the open one, nor by touch or with a button held', () => {
    const { posted } = shown();
    move(card('Other'));
    wait(STEP_DELAY);
    expect(card('Other')).toHaveClass('stepped');
    expect(outlines(posted)).toEqual(['t8']);
    for (const leave of [() => move(document.body), () => act(() => void fireEvent.scroll(window)), () => point(null), () => act(() => void fireEvent.pointerDown(card('Other')))]) {
      leave();
      expect(card('Other')).not.toHaveClass('stepped');
      move(card('Other'));
      wait(STEP_DELAY);
      expect(card('Other')).toHaveClass('stepped');
    }
    for (const how of [{ pointerType: 'touch' }, { buttons: 1 }]) {
      move(card('Other'), how);
      wait(STEP_DELAY);
      expect(card('Other')).not.toHaveClass('stepped');
    }
    act(() => card('Other').click());
    move(card('Other'));
    wait(STEP_DELAY);
    expect(card('Other')).not.toHaveClass('stepped');
    expect(outlines(posted).at(-1)).toBeNull();
  });

  it('with a thread open, on the passage of one with no card in view, shows its start by the passage after a longer moment, as text', () => {
    const { posted } = shown();
    act(() => card('Other').click());
    point('t7');
    wait(HOVER_DELAY - 1);
    expect(outlines(posted)).toEqual(['t7']);
    expect(label()).toBeNull();
    wait(1);
    expect(label()!.querySelector('.comment-author')).toHaveTextContent('You');
    expect(label()!.querySelector('.thread-number')).toHaveTextContent('#7');
    expect(label()!.querySelector('.new-badge')).toHaveTextContent('New');
    expect(label()!.querySelector('.passage-label-text')!.textContent).toBe('Why this <b>way</b>?');
    expect(card('Spec')).not.toHaveClass('stepped');
    expect(card('Other')).toHaveClass('active');

    point('t8');
    wait(HOVER_DELAY);
    expect(label()).toBeNull();
    expect(outlines(posted).at(-1)).toBeNull();
  });

  it('shows the label while a new comment is written too', () => {
    shown();
    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    point('t8');
    wait(HOVER_DELAY);
    expect(label()).toHaveTextContent('And this?');
  });

  it('ignores an id from the frame that isn’t a thread placed in the version shown', () => {
    const { posted } = shown([spec, other, gone]);
    act(() => card('Other').click());
    for (const id of ['t9', 't99', 'draft', '__proto__']) {
      point(id);
      wait(HOVER_DELAY);
      expect(outlines(posted), id).toEqual([]);
      expect(label(), id).toBeNull();
    }
  });

  it('does nothing with the list in the column’s place', () => {
    const { posted } = shown();
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    point('t7');
    wait(HOVER_DELAY);
    expect(outlines(posted)).toEqual([]);
  });

  it('does nothing on a phone', () => {
    media({ wide: false });
    const { posted } = shown();
    point('t7');
    wait(HOVER_DELAY);
    expect(outlines(posted)).toEqual([]);
    expect(label()).toBeNull();
  });
});

