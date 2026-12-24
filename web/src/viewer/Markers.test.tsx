import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PlacementState } from '../api/threads';
import { AgentNameContext } from './agentNameContext';
import { Markers } from './Markers';
import type { Delivery, ShownComment, ShownThread } from './threadsModel';

let keys = 0;
const owner = (delivery: Delivery): ShownComment => ({ key: `c${keys++}`, author: 'owner', text: 'Why?', delivery, isNew: false });
const agent = (isNew: boolean): ShownComment => ({ key: `c${keys++}`, author: 'agent', text: 'Because.', isNew });

function thread(id: number, comments: ShownComment[], start = id): ShownThread {
  return {
    key: `t${id}`,
    id: BigInt(id),
    kind: 'comment',
    quote: 'Spec',
    version: 1n,
    where: { kind: 'placed', start, end: start + 4, state: PlacementState.UNCHANGED },
    comments,
    agentWorking: false,
  };
}

const at = (top: number) => [{ top, left: 0, width: 100, height: 16 }];

// agentName: the name the review has for its agent, if any.
function show(threads: ShownThread[], tops: number[], active?: string, agentName?: string) {
  const onOpen = vi.fn((_t: ShownThread) => {});
  const positions = new Map(threads.map((t, i) => [t.key, at(tops[i])]));
  render(
    <AgentNameContext.Provider value={agentName}>
      <Markers threads={threads} positions={positions} active={active} onOpen={onOpen} />
    </AgentNameContext.Provider>,
  );
  return onOpen;
}

const face = (marker: HTMLElement) => marker.querySelector('.face')!;

describe('a phone’s marker', () => {
  it('shows an icon while something is happening, and the number of messages once there is something to read', () => {
    show(
      [
        thread(1, [owner('sending')]),
        thread(2, [owner('pickedUp'), agent(false), owner('waiting')]),
        thread(3, [owner('pickedUp')]),
        thread(4, [owner('pickedUp'), agent(true), agent(true), owner('pickedUp'), agent(true)]),
        thread(5, [owner('pickedUp'), agent(false), owner('sending')]),
      ],
      [10, 20, 30, 40, 50],
    );
    const markers = screen.getAllByRole('button');
    expect(markers.map((m) => m.getAttribute('aria-label'))).toEqual([
      'Thread, sending',
      'Thread, waiting for the agent',
      'Thread, the agent is on it',
      'Thread, 5 messages, new reply',
      'Thread, sending',
    ]);
    expect(markers.map((m) => m.className)).toEqual(['marker sending', 'marker waiting', 'marker agentOnIt', 'marker newReply', 'marker sending']);
    expect(markers.map((m) => face(m).querySelector('svg')?.getAttribute('class') ?? face(m).textContent)).toEqual([
      'icon send',
      'icon hourglass',
      'icon pen',
      '5',
      'icon send',
    ]);
    expect(markers.map((m) => m.querySelector('.new-dot') !== null)).toEqual([false, false, false, true, false]);
  });

  it('names the agent by the name the review has for it, alone on a line and as the first of several', () => {
    show(
      [thread(1, [owner('waiting')]), thread(2, [owner('pickedUp')]), thread(3, [owner('waiting')]), thread(4, [agent(false)]), thread(5, [owner('pickedUp')]), thread(6, [agent(false)])],
      [10, 20, 30, 30, 40, 40],
      undefined,
      'Claude',
    );
    expect(screen.getAllByRole('button').map((m) => m.getAttribute('aria-label'))).toEqual([
      'Thread, waiting for Claude',
      'Thread, Claude is on it',
      '2 threads; the first is waiting for Claude',
      '2 threads; the first has Claude on it',
    ]);
  });

  it('counts every message of a quiet thread, and says one message as one', () => {
    show([thread(1, [owner('pickedUp'), agent(false), owner('pickedUp'), agent(false)]), thread(2, [agent(false)])], [10, 20]);
    const markers = screen.getAllByRole('button');
    expect(markers.map((m) => m.getAttribute('aria-label'))).toEqual(['Thread, 4 messages', 'Thread, 1 message']);
    expect(markers.map((m) => face(m).textContent)).toEqual(['4', '1']);
  });

  it('shows no new reply on the open thread, which the owner is reading', () => {
    show([thread(1, [owner('pickedUp'), agent(true)])], [10], 't1');
    const marker = screen.getByRole('button');
    expect(marker).toHaveAccessibleName('Thread, 2 messages');
    expect(marker.querySelector('.new-dot')).toBeNull();
  });

  it('says a thread the agent opened has a new comment, not a new reply, alone on a line and as the first of several', () => {
    show([thread(1, [agent(true)]), thread(2, [agent(true), agent(true)]), thread(3, [owner('pickedUp'), agent(false)])], [10, 20, 20]);
    const markers = screen.getAllByRole('button');
    expect(markers.map((m) => m.getAttribute('aria-label'))).toEqual(['Thread, 1 message, new comment', '2 threads; the first has a new comment']);
    expect(markers.map((m) => m.querySelector('.new-dot') !== null)).toEqual([true, true]);
  });

  it('shows the most pressing of the threads on a line, the first in the doc among equals, and opens it', () => {
    const quiet = thread(1, [owner('pickedUp'), agent(false)]);
    const agentOnIt = thread(2, [owner('pickedUp')]);
    const waiting = thread(3, [owner('waiting')]);
    const waitingToo = thread(4, [owner('waiting')]);
    const sending = thread(5, [owner('sending')]);
    const newReply = thread(6, [owner('pickedUp'), agent(true)]);
    // Given out of doc order: the threads' starts put them in it.
    const onOpen = show([waitingToo, quiet, waiting, agentOnIt, sending, newReply], [10, 10, 10, 10, 30, 30]);
    const markers = screen.getAllByRole('button');
    expect(markers.map((m) => m.getAttribute('aria-label'))).toEqual(['4 threads; the first is waiting for the agent', '2 threads; the first has a new reply']);
    expect(markers.map((m) => m.classList.contains('several'))).toEqual([true, true]);
    act(() => markers[0].click());
    act(() => markers[1].click());
    expect(onOpen.mock.calls.map(([t]) => t.key)).toEqual([waiting.key, newReply.key]);
  });

  it('ranks a new reply, then sending, waiting, the agent on it, and quiet', () => {
    const states = [
      thread(1, [owner('pickedUp'), agent(false)]),
      thread(2, [owner('pickedUp')]),
      thread(3, [owner('waiting')]),
      thread(4, [owner('sending')]),
      thread(5, [owner('pickedUp'), agent(true)]),
    ];
    const onOpen = vi.fn((_t: ShownThread) => {});
    const positions = new Map(states.map((t) => [t.key, at(10)]));
    const { rerender } = render(<Markers threads={states} positions={positions} onOpen={onOpen} />);
    for (let i = states.length; i > 0; i--) {
      rerender(<Markers threads={states.slice(0, i)} positions={positions} onOpen={onOpen} />);
      act(() => screen.getByRole('button').click());
    }
    expect(onOpen.mock.calls.map(([t]) => t.key)).toEqual(['t5', 't4', 't3', 't2', 't1']);
    expect(screen.getByRole('button')).toHaveAccessibleName('Thread, 2 messages');
  });

  it('says how many threads share the line, and what the shown one has', () => {
    show([thread(1, [owner('pickedUp')]), thread(2, [owner('pickedUp')])], [10, 10]);
    expect(screen.getByRole('button')).toHaveAccessibleName('2 threads; the first has the agent on it');
  });

  it('leaves out threads waiting to be placed, and counts a detached one with no point on the line it was given', () => {
    const detached: ShownThread = { ...thread(2, [owner('pickedUp'), agent(true)]), where: { kind: 'detached' } };
    const placing: ShownThread = { ...thread(4, [owner('pickedUp'), agent(true)]), where: { kind: 'placing' } };
    show([detached, thread(3, [owner('waiting')]), placing], [10, 10, 10]);
    expect(screen.getByRole('button')).toHaveAccessibleName('2 threads; the first is detached and has a new reply');
  });

  it('badges a thread detached at a point with a broken link where a draft’s pencil goes, and says it’s detached', () => {
    const detached = (id: number, at: number): ShownThread => ({ ...thread(id, [owner('pickedUp'), agent(true)]), where: { kind: 'detached', at } });
    const resolved = { ...detached(3, 40), resolved: { by: 'agent' as const } };
    // The detached thread's point comes after the placed thread's start, so it is second on its line.
    show([detached(1, 0), thread(2, [owner('pickedUp'), agent(true)], 5), detached(4, 9), resolved, { ...detached(5, 60), draft: 'reply' }], [10, 30, 30, 50, 70]);
    const markers = screen.getAllByRole('button');
    expect(markers.map((m) => m.getAttribute('aria-label'))).toEqual([
      'Detached thread, 2 messages, new reply',
      '2 threads; the first has a new reply',
      'Resolved, detached thread, 2 messages, new reply',
      'Detached thread, 2 messages, new reply; your reply is a draft',
    ]);
    expect(markers.map((m) => m.querySelector('.badge svg')?.getAttribute('class'))).toEqual(['icon broken-link', undefined, 'icon broken-link', 'icon pencil']);
  });

  it('says a line’s first thread is detached, and resolved too', () => {
    const detached = (id: number, at: number): ShownThread => ({ ...thread(id, [owner('pickedUp'), agent(true)]), where: { kind: 'detached', at } });
    const placed = (id: number, start: number) => thread(id, [owner('pickedUp'), agent(true)], start);
    show([detached(1, 0), placed(2, 5), { ...detached(3, 20), resolved: { by: 'agent' as const } }, placed(4, 25)], [10, 10, 30, 30]);
    expect(screen.getAllByRole('button').map((m) => m.getAttribute('aria-label'))).toEqual([
      '2 threads; the first is detached and has a new reply',
      '2 threads; the first is resolved, detached and has a new reply',
    ]);
  });

  it('badges a resolved thread with a check where a draft’s pencil goes, and says it’s resolved', () => {
    const resolved = (id: number) => ({ ...thread(id, [owner('pickedUp'), agent(true)]), resolved: { by: 'agent' as const } });
    show([resolved(1), resolved(2), thread(3, [owner('pickedUp'), agent(false)]), { ...thread(4, [owner('waiting')]), draft: 'reply' }], [10, 30, 30, 50]);
    const markers = screen.getAllByRole('button');
    expect(markers.map((m) => m.getAttribute('aria-label'))).toEqual([
      'Resolved thread, 2 messages, new reply',
      '2 threads; the first is resolved and has a new reply',
      'Thread, waiting for the agent; your reply is a draft',
    ]);
    expect(markers.map((m) => m.querySelector('.badge svg')?.getAttribute('class'))).toEqual(['icon check', 'icon check', 'icon pencil']);
  });

  it('badges a line with a resolved thread and another’s reply draft with the pencil', () => {
    const resolved = { ...thread(1, [owner('pickedUp'), agent(true)]), resolved: { by: 'agent' as const } };
    show([resolved, { ...thread(2, [owner('waiting')]), draft: 'reply' }], [10, 10]);
    const marker = screen.getByRole('button');
    expect(marker).toHaveAccessibleName('2 threads; the first is resolved and has a new reply; your reply is a draft');
    expect([...marker.querySelectorAll('.badge svg')].map((s) => s.getAttribute('class'))).toEqual(['icon pencil']);
  });
});
