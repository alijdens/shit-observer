import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlacementState } from '../api/threads';
import { AgentNameContext } from './agentNameContext';
import { CirclePreview, HOVER_DELAY, LEAVE_DELAY } from './CirclePreview';
import { hidePanels, type ShownComment, type ShownPanels, type ShownThread } from './threadsModel';

let keys = 0;
const owner = (text: string, delivery?: ShownComment['delivery']): ShownComment => ({ key: `c${keys++}`, author: 'owner', text, delivery, isNew: false });
const agent = (text: string, isNew: boolean): ShownComment => ({ key: `c${keys++}`, author: 'agent', text, isNew });

function thread(id: number, comments: ShownComment[], more: Partial<ShownThread> = {}): ShownThread {
  return {
    key: `t${id}`,
    id: BigInt(id),
    kind: 'comment',
    quote: 'Spec',
    version: 1n,
    where: { kind: 'placed', start: id, end: id + 4, state: PlacementState.UNCHANGED },
    comments,
    agentWorking: false,
    ...more,
  };
}

const threads = [
  thread(1, [owner('Why **Redis**? <b>not</b> Postgres', 'waiting')]),
  thread(2, [owner('And the TTL?', 'pickedUp'), agent('An hour.', true)]),
  thread(3, [owner('Typo here.', 'pickedUp'), agent('Fixed.', false)], { resolved: { by: 'agent' } }),
];

let panels: ShownPanels;

function show(agentName?: string, list = threads) {
  const onOpen = vi.fn((_t: ShownThread, _keyboard: boolean) => {});
  const onExplode = vi.fn((_ts: ShownThread[], _keyboard: boolean) => {});
  panels = new Set();
  render(
    <AgentNameContext.Provider value={agentName}>
      <button type="button">Before</button>
      <CirclePreview top={100} threads={list} panels={panels} stepped={false} onOpen={onOpen} onExplode={onExplode} />
      <button type="button">After</button>
    </AgentNameContext.Provider>,
  );
  return { onOpen, onExplode };
}

const circle = () => screen.getByRole('button', { name: /^3 threads/ });
const panel = () => screen.queryByRole('group', { name: 'Its 3 threads' });
const entries = () => within(panel()!).getAllByRole('button');
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const hover = (el: Element, from: Element = document.body) => fireEvent.pointerOver(el, { relatedTarget: from, pointerType: 'mouse' });
const unhover = (el: Element, to: Element = document.body) => fireEvent.pointerOut(el, { relatedTarget: to, pointerType: 'mouse' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a collapsed circle in the column', () => {
  it('lists its threads after a short hover, each with the start of its first comment as text, its state and the New pill', () => {
    show();
    hover(circle());
    wait(HOVER_DELAY - 1);
    expect(panel()).toBeNull();
    wait(1);
    expect(entries().map((e) => [e.querySelector('.entry-text')!.textContent, e.querySelector('.new-badge')?.textContent, [...e.querySelectorAll('.status-line')].map((l) => l.textContent)])).toEqual([
      ['Why Redis? <b>not</b> Postgres', undefined, ['Not picked up yet']],
      ['And the TTL?', 'New', []],
      ['Typo here.', undefined, ['Resolved by the agent']],
    ]);
    expect(entries()[0].querySelector('.status-line svg.hourglass')).not.toBeNull();
    expect(panel()!.querySelector('b')).toBeNull();
  });

  it('names the agent in its status lines as the review does', () => {
    show('Claude', [thread(4, [owner('Why?', 'pickedUp')]), thread(5, [owner('How?', 'pickedUp')], { agentWorking: true }), threads[2]]);
    hover(circle());
    wait(HOVER_DELAY);
    expect(entries().map((e) => e.querySelector('.status-line')!.textContent)).toEqual(['Picked up by Claude', 'Claude is working on this', 'Resolved by Claude']);
  });

  it('says that a guest’s comment waits for the owner, after what the agent has', () => {
    const waits: ShownComment = { key: 'c90', author: 'guest', guestName: 'Ana', text: 'And why now?', delivery: 'held', isNew: false };
    show('Claude', [thread(4, [owner('Why?', 'waiting'), waits]), threads[1], threads[2]]);
    hover(circle());
    wait(HOVER_DELAY);
    expect([...entries()[0].querySelectorAll('.status-line')].map((l) => l.textContent)).toEqual(['Not picked up yet', 'Claude hasn’t got this']);
  });

  it('says the agent is merging an edit conflict it hasn’t replied in', () => {
    const conflict = { base: 'Spec', mine: 'Spec, mine', theirs: 'Spec, theirs' };
    show('Claude', [thread(4, [], { kind: 'edit_conflict', conflict }), threads[1], threads[2]]);
    hover(circle());
    wait(HOVER_DELAY);
    expect(entries()[0].querySelector('.status-line')!.textContent).toBe('Claude is merging it');
  });

  it('opens the thread an entry names', () => {
    const { onOpen } = show();
    hover(circle());
    wait(HOVER_DELAY);
    fireEvent.click(entries()[2]);
    expect(onOpen).toHaveBeenLastCalledWith(threads[2], false);
    expect(panel()).toBeNull();
  });

  it('explodes into its threads on a click, the most pressing first, opening none and hiding its panel', () => {
    const { onOpen, onExplode } = show();
    hover(circle());
    wait(HOVER_DELAY);
    fireEvent.click(circle());
    expect(onExplode).toHaveBeenLastCalledWith([threads[1], threads[0], threads[2]], false);
    expect(onOpen).not.toHaveBeenCalled();
    expect(panel()).toBeNull();
  });

  it('explodes from the keyboard to take the focus', () => {
    const { onExplode } = show();
    act(() => circle().focus());
    fireEvent.click(circle());
    expect(onExplode).toHaveBeenLastCalledWith([threads[1], threads[0], threads[2]], true);
  });

  it('opens its thread on a click when it holds only one', () => {
    const { onOpen, onExplode } = show(undefined, [threads[1]]);
    fireEvent.click(screen.getByRole('button', { name: /^Thread,/ }));
    expect(onOpen).toHaveBeenLastCalledWith(threads[1], false);
    expect(onExplode).not.toHaveBeenCalled();
  });

  it('opens an entry the keyboard chose to take the focus', () => {
    const { onOpen } = show();
    act(() => circle().focus());
    act(() => entries()[1].focus());
    fireEvent.click(entries()[1]);
    expect(onOpen).toHaveBeenLastCalledWith(threads[1], true);
    expect(panel()).toBeNull();
  });

  it('keeps the panel while the pointer crosses from the circle onto it, and hides it once off both', () => {
    show();
    hover(circle());
    wait(HOVER_DELAY);
    unhover(circle());
    wait(LEAVE_DELAY - 1);
    hover(panel()!);
    wait(LEAVE_DELAY);
    expect(panel()).not.toBeNull();
    unhover(panel()!);
    wait(LEAVE_DELAY);
    expect(panel()).toBeNull();
  });

  it('shows nothing for a pointer that passes over the circle quicker than the delay', () => {
    show();
    hover(circle());
    wait(HOVER_DELAY / 2);
    unhover(circle());
    wait(HOVER_DELAY);
    expect(panel()).toBeNull();
  });

  it('hides the panel on Escape anywhere in the page', () => {
    show();
    hover(circle());
    wait(HOVER_DELAY);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(panel()).toBeNull();
  });

  it('hides the panel on an Escape in the doc, which it takes only while shown', () => {
    show();
    expect(hidePanels(panels)).toBe(false);
    hover(circle());
    wait(HOVER_DELAY);
    let took = false;
    act(() => {
      took = hidePanels(panels);
    });
    expect(took).toBe(true);
    expect(panel()).toBeNull();
    expect(hidePanels(panels)).toBe(false);
  });

  it('shows the panel at once on the keyboard’s focus, keeps it while an entry has the focus, and hides it once the focus leaves both', () => {
    show();
    // The setup takes every focus as the keyboard's (setupTests.ts).
    act(() => circle().focus());
    expect(panel()).not.toBeNull();
    act(() => entries()[0].focus());
    expect(panel()).not.toBeNull();
    act(() => screen.getByRole('button', { name: 'After' }).focus());
    expect(panel()).toBeNull();
  });
});
