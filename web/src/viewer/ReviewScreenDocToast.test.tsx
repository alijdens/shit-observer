// A live version none of whose changes is in the view brings a toast saying where they are, which goes to
// the nearest. Which side of the view
// each change is on is the frame's answer, played by the tests.
import { act, fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { Rect, ViewSide } from '../frame/messages';
import { agentReply, card, cardsInWindow, other, spec, toast } from './agentActivityTesting';
import { ScriptedReview } from './scriptedReview';
import { doc, fromChip, fromFrame, frameReady, lastRender, liveScreen, nextCall, offline, reviewOf, scrollEnds, settle, showScreen } from './screenTesting';

const v2 = '# Spec\n\nFirst.\n\nSecond.\n';
const v3 = '# Spec\n\nFirst, revised.\n\nSecond, revised.\n';

const kind = (m: unknown) => (m as { kind: string }).kind;
interface Ask {
  seq: number;
  id: number;
  ranges: { start: number; end: number }[];
  points: number[];
}
const asks = (posted: unknown[]) => posted.filter((m) => kind(m) === 'sides') as Ask[];
// The frame's answer to the last ask: the sides of its ranges, then its points, and their boxes.
function answer(posted: unknown[], ranges: ViewSide[], points: ViewSide[] = [], boxes: (Rect | null)[] = [...ranges, ...points].map(() => null)) {
  const ask = asks(posted).at(-1)!;
  fromFrame({ kind: 'sides', seq: ask.seq, id: ask.id, ranges, points, boxes });
}
const flashes = (posted: unknown[]) => posted.filter((m) => kind(m) === 'flash').map((m) => ({ words: (m as { words: Ask['ranges'] }).words, points: (m as Ask).points }));
const arrives = (review: ScriptedReview, number: bigint, content: string) => act(() => review.event({ kind: 'docChanged', doc: doc(number, content) }));
const docToast = () => screen.queryByRole('button', { name: /^The agent changed the doc/ });

describe('a toast for changes out of view', () => {
  it('asks the frame where a live version’s changes are, its removed passages at their points, and says where when none is in view', () => {
    const { review, posted } = liveScreen([], { doc: doc(2n, v2) });
    expect(asks(posted)).toEqual([]);
    arrives(review, 3n, v3);
    expect(asks(posted).map((a) => ({ ranges: a.ranges.map((r) => v3.slice(r.start, r.end)), points: a.points }))).toEqual([
      { ranges: [', revised', ', revised'], points: [] },
    ]);
    expect(asks(posted)[0].seq).toBe((lastRender(posted) as unknown as { seq: number }).seq);
    answer(posted, ['below', 'below']);
    expect(docToast()).toHaveTextContent('The agent changed the doc below');

    // Within the grouping window, one toast, its sides counted together.
    const v4 = '# Spec\n\nFirst, revised.\n';
    arrives(review, 4n, v4);
    expect(asks(posted).at(-1)).toMatchObject({ ranges: [], points: [v4.length] });
    answer(posted, [], ['above']);
    expect(docToast()).toHaveTextContent('The agent changed the doc above and below');

    act(() => screen.getByRole('button', { name: 'Dismiss' }).click());
    expect(docToast()).not.toBeInTheDocument();
  });

  it('asks about words removed from a block at a point in it, or about the whole block when none is left', () => {
    const before = '# Spec\n\nFirst, revised.\n\n| a |\n| - |\n| 1 |\n';
    const after = '# Spec\n\nFirst.\n\n| a |\n| - |\n|  |\n';
    const { review, posted } = liveScreen([], { doc: doc(2n, before) });
    arrives(review, 3n, after);
    const { ranges, points } = asks(posted)[0];
    expect({ ranges: ranges.map((r) => after.slice(r.start, r.end)), points: points.map((p) => after.slice(p, p + 5)) }).toEqual({ ranges: ['|  |'], points: ['First'] });
  });

  it('isn’t for a version with any change in view, which its glow shows', () => {
    const { review, posted } = liveScreen([], { doc: doc(2n, v2) });
    arrives(review, 3n, v3);
    answer(posted, ['in', 'below']);
    arrives(review, 4n, '# Spec\n\nFirst.\n\nSecond, revised.\n\nThird.\n');
    expect(asks(posted)).toHaveLength(2);
    answer(posted, ['above', 'in']);
    expect(toast()).not.toBeInTheDocument();
  });

  it('goes to the change nearest the view when tapped, and glows it once the page is there', () => {
    const v1 = '# Spec\n\nOne.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.\n';
    const { review, posted } = liveScreen([], { doc: doc(2n, v1) });
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    onTestFinished(() => scrollTo.mockRestore());
    const v5 = '# Spec\n\nOne, revised.\n\nTwo.\n\nThree, revised.\n\nFour.\n\nFive, revised.\n';
    arrives(review, 3n, v5);
    const [one, three, five] = asks(posted)[0].ranges;
    expect([one, three, five].map((r) => v5.slice(r.start, r.end))).toEqual([', revised', ', revised', ', revised']);
    answer(posted, ['below', 'below', 'above']);

    act(() => docToast()!.click());
    expect(docToast()).not.toBeInTheDocument();
    // Asked again, where they are now. The window is 768 tall: Three is 132 below it, One 732 below it and
    // Five 880 above it, so the nearest is neither the first, the last nor the first below.
    expect(asks(posted)).toHaveLength(2);
    expect(asks(posted)[1]).toMatchObject({ ranges: [one, three, five], points: [] });
    answer(posted, ['below', 'below', 'above'], [], [
      { top: 1500, left: 0, width: 300, height: 20 },
      { top: 900, left: 0, width: 300, height: 20 },
      { top: -900, left: 0, width: 300, height: 20 },
    ]);
    // A third of the way down the window.
    expect(scrollTo.mock.calls).toEqual([[{ top: 900 - 256, behavior: 'smooth' }]]);
    expect(flashes(posted)).toEqual([]);
    scrollEnds();
    expect(flashes(posted)).toEqual([{ words: [three], points: [] }]);
  });

  it('goes to its changes where a later version that didn’t join it moved them', () => {
    const { review, posted } = liveScreen([], { doc: doc(2n, v2) });
    const below = '# Spec\n\nFirst.\n\nSecond, revised.\n';
    arrives(review, 3n, below);
    const [second] = asks(posted)[0].ranges;
    answer(posted, ['below']);
    // Text added in the view brings no toast, and the toast stays.
    const v4 = '# Spec\n\nAdded.\n\nFirst.\n\nSecond, revised.\n';
    arrives(review, 4n, v4);
    answer(posted, ['in']);

    act(() => docToast()!.click());
    const [moved] = asks(posted)[2].ranges;
    expect(moved.start).toBe(second.start + 'Added.\n\n'.length);
    expect(v4.slice(moved.start, moved.end)).toBe(below.slice(second.start, second.end));
  });

  it('joins the toast of the agent’s thread activity, which opens the thread', () => {
    cardsInWindow();
    const { review, posted } = liveScreen([spec, other], { doc: doc(2n, v2) });
    act(() => review.event(agentReply(1n, 8n)));
    arrives(review, 3n, v3);
    answer(posted, ['below', 'below']);
    act(() => screen.getByRole('button', { name: 'The agent answered 1 thread and changed the doc' }).click());
    expect(within(card('Other')).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(asks(posted)).toHaveLength(1);
  });

  it('isn’t asked about for the version the page opens with, one replayed after a reconnect, nor on an older version', async () => {
    const review = new ScriptedReview({ review: reviewOf([], { doc: doc(2n, v2) }), status: 'offline' });
    const { setProps } = showScreen(review, { props: offline });
    const posted = frameReady();
    act(() => review.setStatus('live'));
    setProps({});
    act(() => review.setStatus('offline'));
    setProps(offline);
    act(() => {
      review.event({ kind: 'docChanged', doc: doc(3n, v3) }, false);
      review.setStatus('live');
    });
    setProps({});
    expect(lastRender(posted)?.source).toBe(v3);

    fromChip('All versions');
    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer([2n, 3n].map((number) => ({ number, hash: `hash${number}`, recordedAt: new Date('2026-12-06T10:00:00Z') }))));
    const list = screen.getByRole('complementary', { name: 'Versions' });
    act(() => within(list).getByRole('button', { name: /^v2/ }).click());
    act(() => within(list).getByRole('button', { name: 'Close' }).click());
    const fetching = await nextCall(review, 'getVersion');
    await settle(() => fetching.answer(doc(2n, v2)));
    arrives(review, 4n, `${v3}\nThird.\n`);
    fireEvent.click(screen.getByRole('button', { name: 'Back to latest' }));
    expect(lastRender(posted)?.source).toBe(`${v3}\nThird.\n`);
    expect(asks(posted)).toEqual([]);
  });
});
