import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Author, Comment, Thread } from '../api/threads';
import { changesIn, GROUP_MS, TOAST_MS, toastParts, toastText, useAgentNotices, type AgentToast, type ChangedAt } from './agentNotices';
import type { Reader } from './reader';
import { GLOW_MS } from './resolvedGlow';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const at = new Date('2026-12-07T10:00:00Z');
const comment = (id: number, thread: number, author: Author): Comment => ({ id: BigInt(id), thread: BigInt(thread), author, text: '', createdAt: at, pickedUp: false });

// Thread id with an owner comment, then the comments given.
const thread = (id: number, more: Comment[] = [], resolvedBy?: Author): Thread => ({
  id: BigInt(id),
  kind: 'comment',
  anchor: { version: 1n, start: 0, end: 1, quote: 'x' },
  createdAt: at,
  comments: [comment(id * 100, id, 'owner'), ...more],
  resolved: resolvedBy && { by: resolvedBy, at },
});
const replied = (id: number, n = 1) => thread(id, [comment(id * 100 + n, id, 'agent')]);
const resolved = (id: number, by: Author = 'agent') => thread(id, [], by);
// Thread id as the agent opened it, then the comments given.
const opened = (id: number, more: Comment[] = []): Thread => ({ ...thread(id), comments: [comment(id * 100, id, 'agent'), ...more] });

interface Props {
  threads: Thread[];
  live?: boolean;
  shown?: boolean;
  onScreen?: string[];
}

// showsReply: the threads a reply shows in as it comes, those on screen by default.
function notices(threads: Thread[], onScreen: string[] = [], showsReply?: string[]) {
  const h = renderHook(
    ({ threads, live = true, shown = true, onScreen: on = onScreen }: Props) =>
      useAgentNotices(threads, live, shown, (k) => on.includes(k), (k) => (showsReply ?? on).includes(k)),
    { initialProps: { threads } as Props },
  );
  return { ...h, text: () => h.result.current.toast && toastText(h.result.current.toast) };
}

describe('the toast', () => {
  it('says the agent answered a thread whose card isn’t on screen', () => {
    const h = notices([thread(1)]);
    expect(h.result.current.toast).toBeUndefined();
    h.rerender({ threads: [replied(1)] });
    expect(h.result.current.toast).toEqual({ opened: [], answered: ['t1'], resolved: [] });
    expect(h.text()).toBe('The agent answered a thread');
    expect(h.result.current.glows.size).toBe(0);
  });

  it('says the agent commented on a passage for a thread it opened, not that it answered one, whatever it did there next', () => {
    const h = notices([thread(1)]);
    h.rerender({ threads: [thread(1), opened(2)] });
    expect(h.result.current.toast).toEqual({ opened: ['t2'], answered: [], resolved: [] });
    expect(h.text()).toBe('The agent commented on a passage');
    // A reply and a resolve in the thread it just opened are still that one thread, commented on.
    h.rerender({ threads: [thread(1), { ...opened(2, [comment(201, 2, 'agent')]), resolved: { by: 'agent', at } }] });
    expect(h.result.current.toast).toEqual({ opened: ['t2'], answered: [], resolved: [] });
    // What it adds there later is an answer, as in any thread.
    act(() => vi.advanceTimersByTime(GROUP_MS));
    h.rerender({ threads: [thread(1), { ...opened(2, [comment(201, 2, 'agent'), comment(202, 2, 'agent')]), resolved: { by: 'agent', at } }] });
    expect(h.text()).toBe('The agent answered a thread');
  });

  it('is one for the threads the agent opens within two seconds of each other, with what else it did', () => {
    const h = notices([thread(1), thread(2)]);
    h.rerender({ threads: [thread(1), thread(2), opened(3)] });
    act(() => vi.advanceTimersByTime(GROUP_MS - 1));
    h.rerender({ threads: [thread(1), thread(2), opened(3), opened(4)] });
    expect(h.text()).toBe('The agent commented on 2 passages');
    act(() => vi.advanceTimersByTime(GROUP_MS - 1));
    h.rerender({ threads: [replied(1), resolved(2), opened(3), opened(4)] });
    expect(h.result.current.toast).toEqual({ opened: ['t3', 't4'], answered: ['t1'], resolved: ['t2'] });
  });

  it('isn’t about a thread the owner opened on another device, which the agent answered when it comes with its reply', () => {
    const h = notices([thread(1)]);
    h.rerender({ threads: [thread(1), thread(2)] });
    expect(h.result.current.toast).toBeUndefined();
    h.rerender({ threads: [thread(1), thread(2), replied(3)] });
    expect(h.result.current.toast).toEqual({ opened: [], answered: ['t3'], resolved: [] });
  });

  it('counts threads, not events, of changes within two seconds of the previous one', () => {
    const h = notices([thread(1), thread(2), thread(3), thread(4)]);
    h.rerender({ threads: [replied(1), thread(2), thread(3), thread(4)] });
    act(() => vi.advanceTimersByTime(GROUP_MS - 1));
    // A reply and a resolve on the same thread are one thread, answered.
    h.rerender({ threads: [{ ...replied(1), resolved: { by: 'agent', at } }, thread(2), thread(3), thread(4)] });
    expect(h.text()).toBe('The agent answered a thread');
    act(() => vi.advanceTimersByTime(GROUP_MS - 1));
    h.rerender({ threads: [{ ...replied(1), resolved: { by: 'agent', at } }, replied(2), resolved(3), thread(4)] });
    expect(h.text()).toBe('The agent answered 2 threads and resolved 1');
    expect(h.result.current.toast).toEqual({ opened: [], answered: ['t1', 't2'], resolved: ['t3'] });

    // Two seconds later, a new toast.
    act(() => vi.advanceTimersByTime(GROUP_MS));
    h.rerender({ threads: [{ ...replied(1), resolved: { by: 'agent', at } }, replied(2), resolved(3), replied(4)] });
    expect(h.text()).toBe('The agent answered a thread');
  });

  it('words what the agent did', () => {
    const text = (did: Partial<AgentToast>, agent?: string) => toastText({ opened: [], answered: [], resolved: [], ...did }, agent);
    expect(text({ answered: ['t1', 't2', 't3'] })).toBe('The agent answered 3 threads');
    expect(text({ resolved: ['t1'] })).toBe('The agent resolved a thread');
    expect(text({ resolved: ['t1', 't2'] })).toBe('The agent resolved 2 threads');
    expect(text({ answered: ['t1'], resolved: ['t2', 't3'] })).toBe('The agent answered 1 thread and resolved 2');
    expect(text({ answered: ['t1'], resolved: ['t2', 't3'] }, 'Claude')).toBe('Claude answered 1 thread and resolved 2');
    expect(text({ opened: ['t1'] }, 'Claude')).toBe('Claude commented on a passage');
    expect(text({ opened: ['t1', 't2'] })).toBe('The agent commented on 2 passages');
    expect(text({ opened: ['t1'], answered: ['t2', 't3'] })).toBe('The agent commented on 1 passage and answered 2 threads');
    expect(text({ opened: ['t1'], resolved: ['t2'] })).toBe('The agent commented on 1 passage and resolved 1 thread');
    expect(text({ opened: ['t1', 't2'], answered: ['t3'], resolved: ['t4'] })).toBe('The agent commented on 2 passages, answered 1 thread and resolved 1');
  });

  it('says who else wrote, marked as what they are, or how many comments when several did', () => {
    const OWNERS: Reader = { guest: false };
    const guest = (id: number, t: number, guestName: string, own = false): Comment => ({ ...comment(id, t, 'guest'), guestName, own });
    const started = (id: number, c: Comment): Thread => ({ ...thread(id), comments: [c] });
    const said = (before: Thread[], after: Thread[], reader = OWNERS) => {
      const h = renderHook(({ threads }) => useAgentNotices(threads, true, true, () => false, () => false, reader), { initialProps: { threads: before } });
      h.rerender({ threads: after });
      const { toast } = h.result.current;
      return toast && toastParts(toast, 'Claude', reader).map((p) => (typeof p === 'string' ? p : `[${p.name}|${p.tag ?? ''}]`)).join('');
    };
    const ana = guest(101, 1, 'Ana');
    expect(said([], [started(1, ana)])).toBe('[Ana|Guest] commented on a passage');
    expect(said([], [started(1, ana), started(2, guest(201, 2, 'Ana'))])).toBe('[Ana|Guest] commented on 2 passages');
    expect(said([thread(1), thread(2)], [thread(1, [ana]), thread(2, [guest(201, 2, 'Ana')])])).toBe('[Ana|Guest] replied in 2 threads');
    expect(said([thread(1)], [thread(1, [ana]), started(2, guest(201, 2, 'Ana'))])).toBe('[Ana|Guest] commented on a passage and replied');
    expect(said([thread(1)], [thread(1, [ana, guest(102, 1, 'Bo')])])).toBe('2 new comments');
    // A guest who took the agent's name is another writer than the agent.
    expect(said([thread(1)], [thread(1, [guest(101, 1, 'Claude'), comment(102, 1, 'agent')])])).toBe('2 new comments');
    expect(said([thread(1), thread(2)], [thread(1, [ana]), resolved(2)])).toBe('[Ana|Guest] replied; Claude resolved a thread');
    const doc = { above: false, below: true, at: { ranges: [], points: [], source: '' } };
    expect(toastParts({ opened: [], answered: ['t1'], resolved: [], doc, written: [ana] }, 'Claude', OWNERS).at(-1)).toBe('; Claude changed the doc below');

    const GUESTS: Reader = { guest: true, ownerName: 'Sam' };
    expect(said([thread(1)], [thread(1, [guest(101, 1, 'Ana', true)])], GUESTS)).toBeUndefined();
    expect(said([], [thread(1)], GUESTS)).toBe('[Sam|Owner] commented on a passage');
    expect(said([], [thread(1)], { guest: true })).toBe('[Owner|] commented on a passage');
    expect(said([thread(1)], [replied(1)], GUESTS)).toBe('Claude answered a thread');
    const report = started(1, comment(101, 1, 'device'));
    expect(said([], [report], GUESTS)).toBe('[A device|] reported a problem');
    expect(said([], [report])).toBeUndefined();
  });

  it('stays six seconds after its last change', () => {
    const h = notices([thread(1), thread(2)]);
    h.rerender({ threads: [replied(1), thread(2)] });
    act(() => vi.advanceTimersByTime(GROUP_MS - 1));
    h.rerender({ threads: [replied(1), replied(2)] });
    act(() => vi.advanceTimersByTime(TOAST_MS - 1));
    expect(h.text()).toBe('The agent answered 2 threads');
    act(() => vi.advanceTimersByTime(1));
    expect(h.result.current.toast).toBeUndefined();
  });

  it('goes when dismissed, and the next change starts another', () => {
    const h = notices([thread(1), thread(2)]);
    h.rerender({ threads: [replied(1), thread(2)] });
    act(() => h.result.current.dismiss());
    expect(h.result.current.toast).toBeUndefined();
    h.rerender({ threads: [replied(1), replied(2)] });
    expect(h.result.current.toast).toEqual({ opened: [], answered: ['t2'], resolved: [] });
  });

  it('isn’t for the owner’s comments or resolves, replayed changes, or while the threads aren’t shown', () => {
    const h = notices([thread(1), thread(2), thread(3)]);
    h.rerender({ threads: [thread(1, [comment(101, 1, 'owner')]), resolved(2, 'owner'), thread(3)] });
    h.rerender({ threads: [thread(1, [comment(101, 1, 'owner')]), resolved(2, 'owner'), replied(3)], live: false });
    h.rerender({ threads: [replied(1, 2), resolved(2, 'owner'), replied(3)], shown: false });
    // A copy of the same threads, as every view of the review brings, isn't a change.
    h.rerender({ threads: [replied(1, 2), resolved(2, 'owner'), replied(3)], live: true });
    expect(h.result.current.toast).toBeUndefined();
    expect(h.result.current.glows.size).toBe(0);
  });

  it('is hidden while the threads aren’t shown', () => {
    const h = notices([thread(1)]);
    h.rerender({ threads: [replied(1)] });
    h.rerender({ threads: [replied(1)], shown: false });
    expect(h.result.current.toast).toBeUndefined();
    h.rerender({ threads: [replied(1)], shown: true });
    expect(h.text()).toBe('The agent answered a thread');
  });
});

describe('the doc changed out of view', () => {
  const at: ChangedAt = { ranges: [{ start: 0, end: 4 }], points: [], source: 'Text.\n' };
  const changed = (h: ReturnType<typeof notices>, above: boolean, below: boolean, where = at) =>
    act(() => h.result.current.changedDoc({ above, below, at: where }));

  it('is a toast saying where, the sides of the versions within two seconds of the previous one counted together', () => {
    const h = notices([thread(1)]);
    changed(h, false, true);
    expect(h.text()).toBe('The agent changed the doc below');
    act(() => vi.advanceTimersByTime(GROUP_MS - 1));
    const later = { ranges: [{ start: 9, end: 12 }], points: [3], source: 'Text.\n\nMore text.\n' };
    changed(h, true, false, later);
    expect(h.text()).toBe('The agent changed the doc above and below');
    // The latest version's changes, which the toast goes to.
    expect(h.result.current.toast).toEqual({ opened: [], answered: [], resolved: [], doc: { above: true, below: true, at: later } });

    // Two seconds later, a new toast.
    act(() => vi.advanceTimersByTime(GROUP_MS));
    changed(h, true, false);
    expect(h.text()).toBe('The agent changed the doc above');
    act(() => vi.advanceTimersByTime(TOAST_MS - 1));
    expect(h.result.current.toast).toBeDefined();
    act(() => vi.advanceTimersByTime(1));
    expect(h.result.current.toast).toBeUndefined();
  });

  it('joins the toast of the agent’s thread activity within two seconds of it, or while it shows', () => {
    const h = notices([thread(1), thread(2)]);
    h.rerender({ threads: [replied(1), thread(2)] });
    act(() => vi.advanceTimersByTime(GROUP_MS + 1));
    changed(h, false, true);
    expect(h.text()).toBe('The agent answered 1 thread and changed the doc');
    // And threads the doc's change, within two seconds of it.
    act(() => vi.advanceTimersByTime(GROUP_MS - 1));
    h.rerender({ threads: [replied(1), replied(2)] });
    expect(h.text()).toBe('The agent answered 2 threads and changed the doc');
    // A change of the doc keeps it up for six seconds more.
    act(() => vi.advanceTimersByTime(TOAST_MS - 1));
    changed(h, true, false);
    act(() => vi.advanceTimersByTime(TOAST_MS - 1));
    expect(h.text()).toBe('The agent answered 2 threads and changed the doc');
  });

  it('is replaced by thread activity more than two seconds after it, as threads are', () => {
    const h = notices([thread(1)]);
    changed(h, false, true);
    act(() => vi.advanceTimersByTime(GROUP_MS));
    h.rerender({ threads: [replied(1)] });
    expect(h.result.current.toast).toEqual({ opened: [], answered: ['t1'], resolved: [] });
  });

  it('is hidden while the threads aren’t shown', () => {
    const h = notices([thread(1)]);
    changed(h, false, true);
    h.rerender({ threads: [thread(1)], shown: false });
    expect(h.result.current.toast).toBeUndefined();
    h.rerender({ threads: [thread(1)], shown: true });
    expect(h.text()).toBe('The agent changed the doc below');
  });

  it('words where, and that it did after the threads', () => {
    const text = (did: Partial<AgentToast>, agent?: string) => toastText({ opened: [], answered: [], resolved: [], ...did }, agent);
    expect(text({ doc: { above: true, below: false, at } }, 'Claude')).toBe('Claude changed the doc above');
    expect(text({ doc: { above: true, below: true, at } })).toBe('The agent changed the doc above and below');
    expect(text({ answered: ['t1'], doc: { above: true, below: false, at } })).toBe('The agent answered 1 thread and changed the doc');
    expect(text({ resolved: ['t1'], doc: { above: false, below: true, at } })).toBe('The agent resolved 1 thread and changed the doc');
    expect(text({ opened: ['t1'], answered: ['t2', 't3'], doc: { above: false, below: true, at } })).toBe(
      'The agent commented on 1 passage, answered 2 threads and changed the doc',
    );
  });

  it('is gone to where later versions moved its changes', () => {
    const before = '# Spec\n\nOne.\n\nTwo.\n\nThree.\n';
    const two = { start: before.indexOf('Two.'), end: before.indexOf('\nThree') };
    const three = { start: before.indexOf('Three.'), end: before.length };
    const changes: ChangedAt = { ranges: [two, three], points: [before.indexOf('One.')], source: before };
    expect(changesIn(changes, before)).toEqual({ ranges: [two, three], points: [before.indexOf('One.')] });

    // Text added above moves them; Three rewritten whole leaves the point where its rewrite ends.
    const after = '# Spec\n\nAdded.\n\nOne.\n\nTwo.\n\nThree, rewritten.\n';
    expect(changesIn(changes, after)).toEqual({
      ranges: [{ start: after.indexOf('Two.'), end: after.indexOf('\nThree') }],
      points: [after.length, after.indexOf('One.')],
    });
  });
});

describe('a card on screen', () => {
  it('makes the agent’s new replies in its thread glow for a while, not the card, instead of a toast', () => {
    const h = notices([replied(1), thread(2)], ['t1']);
    h.rerender({ threads: [thread(1, [comment(101, 1, 'agent'), comment(102, 1, 'owner'), comment(103, 1, 'agent'), comment(104, 1, 'agent')]), thread(2)] });
    expect([...h.result.current.glows.keys()]).toEqual(['c103', 'c104']);
    expect(h.result.current.toast).toBeUndefined();
    act(() => vi.advanceTimersByTime(GLOW_MS - 1));
    expect(h.result.current.glows.has('c103')).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(h.result.current.glows.size).toBe(0);
  });

  it('toasts a reply that came out of view in its thread, with no glow, and still not a resolve', () => {
    const h = notices([thread(1), thread(2)], ['t1', 't2'], []);
    h.rerender({ threads: [replied(1), resolved(2)] });
    expect(h.result.current.toast).toEqual({ opened: [], answered: ['t1'], resolved: [] });
    expect(h.result.current.glows.size).toBe(0);
  });

  it('shows nothing when the agent resolves its thread', () => {
    const h = notices([thread(1)], ['t1']);
    h.rerender({ threads: [resolved(1)] });
    expect(h.result.current.glows.size).toBe(0);
    expect(h.result.current.toast).toBeUndefined();
  });
});
