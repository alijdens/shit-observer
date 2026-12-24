// Tell Claude, in the review bar or a phone's bottom bar, and who made each version.
import { act, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { THIS_DEVICE } from './scriptedReview';
import { doc, liveScreen, media, nextCall, offline, phone, settle, versionChip, versionNews, type ReviewOver } from './screenTesting';

const tell = (name: RegExp = /^Tell /) => screen.queryByRole('button', { name });
const edited = (count: number, over: ReviewOver = {}): ReviewOver => ({ takesEdits: true, unreadEdits: { count, told: false }, ...over });

describe('Tell Claude', () => {
  it('shows in the review bar with the count of edits, and goes once pressed, until another edit', async () => {
    media({ wide: true });
    const { review } = liveScreen([], { takesEdits: true, agentName: 'Claude' });
    expect(tell()).not.toBeInTheDocument();
    await settle(() => review.event({ kind: 'unreadEditsChanged', edits: { count: 1, told: false } }));
    expect(within(screen.getByRole('banner')).getByRole('button', { name: 'Tell Claude, 1 edit' })).toBeInTheDocument();
    await settle(() => review.event({ kind: 'unreadEditsChanged', edits: { count: 2, told: false } }));
    expect(tell()).toHaveTextContent(/^Tell Claude \(2\)$/);

    act(() => tell(/^Tell Claude, 2 edits$/)!.click());
    // Before the instance answers, as while it can't be reached.
    expect(tell()).not.toBeInTheDocument();
    const call = await nextCall(review, 'tellAgent');
    await settle(() => call.answer());
    expect(tell()).not.toBeInTheDocument();
    expect(review.calls.filter((c) => c.method === 'tellAgent')).toHaveLength(1);

    await settle(() => review.event({ kind: 'unreadEditsChanged', edits: { count: 3, told: false } }));
    expect(tell(/^Tell Claude, 3 edits$/)).toBeInTheDocument();
    // The agent read the threads.
    await settle(() => review.event({ kind: 'unreadEditsChanged' }));
    expect(tell()).not.toBeInTheDocument();
  });

  // What the page hears between the press and new edits, which depends on when it was connected.
  it.each([
    ['that the agent was told', { count: 2, told: true }, 2],
    ['that the agent read them', undefined, 2],
    ['nothing', { count: 2, told: false }, 1],
  ])('shows for edits made after those told, however few, having heard %s', async (_, edits, count) => {
    const { review } = liveScreen([], edited(2));
    act(() => tell()!.click());
    await settle(() => review.event({ kind: 'unreadEditsChanged', edits }));
    expect(tell()).not.toBeInTheDocument();
    await settle(() => review.event({ kind: 'unreadEditsChanged', edits: { count, told: false } }));
    expect(tell()).toHaveAccessibleName(`Tell the agent, ${count === 1 ? '1 edit' : '2 edits'}`);
  });

  // After a reconnect the page sees only where the review got to: the agent told, the edits read, one more saved.
  it('shows for an edit made after those told, however few, once the review is past the answer without the page seeing what came between', async () => {
    const { review } = liveScreen([], edited(1));
    act(() => tell()!.click());
    await settle(() => review.waiting('tellAgent')[0].answer(undefined, { event: false }));
    expect(tell()).not.toBeInTheDocument();
    await settle(() => review.replace({ ...review.review, revision: 6n, unreadEdits: { count: 1, told: false } }));
    expect(tell(/^Tell the agent, 1 edit$/)).toBeInTheDocument();
  });

  it('stays gone after a second press when only the first is answered', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { review } = liveScreen([], edited(1));
    act(() => tell()!.click());
    await settle(() => review.event({ kind: 'unreadEditsChanged', edits: { count: 2, told: false } }));
    act(() => tell()!.click());
    await settle(() => review.waiting('tellAgent')[0].refuse(ErrorCode.INTERNAL, 'disk full'));
    expect(tell()).not.toBeInTheDocument();
    error.mockRestore();
  });

  it.each([
    ['desktop', () => media({ wide: true })],
    ['phone', phone],
  ])('gives the focus to Threads on a %s, and says the agent was told once it was', async (_, device) => {
    device();
    const { review } = liveScreen([], edited(2, { agentName: 'Claude' }));
    act(() => tell()!.focus());
    act(() => tell()!.click());
    expect(screen.getByRole('button', { name: /^Threads/ })).toHaveFocus();
    expect(screen.queryByText(/^Told /)).not.toBeInTheDocument();
    await settle(() => review.waiting('tellAgent')[0].answer());
    expect(screen.getByText('Told Claude about 2 edits.')).toHaveAttribute('role', 'status');
  });

  it('shows in a phone’s bottom bar, saying "the agent" for one without a name', async () => {
    phone();
    const { review } = liveScreen([], edited(2));
    const button = within(screen.getByRole('navigation', { name: 'Threads' })).getByRole('button', { name: 'Tell the agent, 2 edits' });
    expect(button).toHaveTextContent(/^Tell the agent \(2\)$/);
    expect(within(screen.getByRole('banner')).queryByRole('button', { name: /^Tell / })).not.toBeInTheDocument();
    act(() => button.click());
    expect(tell()).not.toBeInTheDocument();
    expect(review.waiting('tellAgent')).toHaveLength(1);
  });

  it('comes back when the instance refuses', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { review } = liveScreen([], edited(1));
    act(() => tell()!.click());
    expect(tell()).not.toBeInTheDocument();
    await settle(() => review.waiting('tellAgent')[0].refuse(ErrorCode.INTERNAL, 'disk full'));
    expect(tell()).toBeInTheDocument();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('isn’t offered without commands', () => {
    liveScreen([], edited(1), { props: { commands: undefined } });
    expect(tell()).not.toBeInTheDocument();
  });
});

describe('who made each version', () => {
  const PHONE = { id: 'p1', description: 'Chrome on Android' };
  const v2 = { ...doc(2n, '# Spec v2'), author: { by: 'owner' as const, device: PHONE } };
  const v3 = { ...doc(3n, '# Spec v3'), author: { by: 'owner' as const, device: THIS_DEVICE } };

  // The rows of the versions in list, each by the texts of its parts but its time.
  const rows = (list: HTMLElement) =>
    [...list.querySelectorAll('.version-number')].map((n) => [...n.parentElement!.querySelectorAll('.version-number, .version-by, .version-device')].map((e) => e.textContent));

  it.each([
    ['Claude', 'Claude'],
    [undefined, 'Agent'],
  ])('is in the chip’s menu and the list of versions, with the agent’s name %s', async (agentName, shown) => {
    media({ wide: true });
    liveScreen([], { doc: v3, takesEdits: true, agentName }, { versions: [doc(1n, '# Spec'), v2], answering: ['listVersions'] });
    const all = [
      ['v3', 'You edited', 'This browser'],
      ['v2', 'You edited', 'Chrome on Android'],
      ['v1', shown],
    ];
    act(() => versionChip().click());
    expect(document.querySelector('.chip-who')).toHaveTextContent(/^You edited the doc /);
    await settle(() => {});
    expect(rows(screen.getByRole('menu', { name: 'Version' }))).toEqual(all);
    act(() => screen.getByRole('menuitem', { name: 'All versions' }).click());
    await settle(() => {});
    expect(rows(screen.getByRole('complementary', { name: 'Versions' }))).toEqual(all);
  });

  it('is told for the versions at hand while the instance can’t be reached', () => {
    liveScreen([], { doc: v3, takesEdits: true, agentName: 'Claude' }, { lastShown: doc(1n, '# Spec'), props: offline });
    act(() => versionChip().click());
    expect(rows(screen.getByRole('menu', { name: 'Version' }))).toEqual([
      ['v3', 'You edited', 'This browser'],
      ['v1', 'Claude'],
    ]);
  });

  it('names nobody for an author the app doesn’t know', () => {
    liveScreen([], { doc: { ...v3, author: { by: 'unknown' } }, agentName: 'Claude' }, { props: offline });
    act(() => versionChip().click());
    expect(rows(screen.getByRole('menu', { name: 'Version' }))).toEqual([['v3']]);
    expect(document.querySelector('.chip-who')).toHaveTextContent(/^The doc was updated /);
  });

  it('brings no agent toast for an owner’s version from another device, and says it’s the owner’s', async () => {
    const { review } = liveScreen([], { takesEdits: true, agentName: 'Claude' }, { lastShown: doc(2n, '# Spec v2') });
    await settle(() => review.event({ kind: 'docChanged', doc: { ...v3, author: { by: 'owner', device: PHONE } } }));
    expect(versionChip()).toHaveTextContent('v3 · 1 new');
    expect(versionNews()).toHaveTextContent('You edited the doc (Chrome on Android): v2 → v3, 1 passage changed.');
    expect(document.querySelector('.toast-region')).toBeEmptyDOMElement();
  });

  it('names nobody in the news of several versions, as the latest’s author may not have made the others', async () => {
    const { review } = liveScreen([], { takesEdits: true, agentName: 'Claude' }, { lastShown: doc(2n, '# Spec v2') });
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3') }));
    expect(versionNews()).toHaveTextContent('Claude changed the doc: v2 → v3, 1 passage changed.');
    await settle(() => review.event({ kind: 'docChanged', doc: { ...doc(4n, '# Spec v4'), author: { by: 'owner', device: PHONE } } }));
    expect(versionNews()).toHaveTextContent('The doc changed: v2 → v4, 1 passage changed.');
  });
});
