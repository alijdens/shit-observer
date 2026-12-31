import { act, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import type { FileOutcome } from '../api/files';
import type { ReviewStatus } from '../cache/follow';
import { ScriptedReview } from './scriptedReview';
import { doc, frameReady, fromChip, fromFrame, liveScreen, media, nextCall, reviewOf, settle, showScreen } from './screenTesting';

const PLAN = 'docs/notes/plan.md';

const markdown = (path: string, content: string) => ({ kind: 'markdown', path, content, sharedDoc: false, fragment: '', line: 0 }) as const;

// Opens a link in the doc, which the instance answers with outcome.
async function follow(review: ScriptedReview, outcome: FileOutcome) {
  fromFrame({ kind: 'link', href: 'link' });
  const call = await nextCall(review, 'openFile');
  await settle(() => call.answer(outcome));
}

// As index.html has it.
beforeEach(() => {
  document.title = 'S.H.I.T.';
});

describe('the page’s title', () => {
  it('is the doc’s, follows the agent’s and the owner’s changes, and is S.H.I.T. once the page is left', async () => {
    const { review, unmount } = liveScreen();
    expect(document.title).toBe('Spec v2 · S.H.I.T.');
    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3') }));
    expect(document.title).toBe('Spec v3 · S.H.I.T.');
    await settle(() => void review.commands.editDoc!({ baseVersion: 3n, range: { start: 2, end: 6 }, oldText: 'Spec', newText: 'Plan' }));
    const edit = await nextCall(review, 'editDoc');
    await settle(() => edit.answer());
    expect(document.title).toBe('Plan v3 · S.H.I.T.');
    unmount();
    expect(document.title).toBe('S.H.I.T.');
  });

  it('stays the latest version’s while an earlier one shows', async () => {
    media({ wide: true });
    const { review } = liveScreen([], { doc: doc(3n, '# Spec v3') }, { versions: [doc(1n, '# Spec v1')] });
    fromChip('All versions');
    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer());
    act(() => within(screen.getByRole('complementary', { name: 'Versions' })).getByRole('button', { name: /^v1/ }).click());
    const version = await nextCall(review, 'getVersion');
    await settle(() => version.answer());
    expect(screen.getByRole('region', { name: 'Version' })).toBeInTheDocument();
    expect(document.title).toBe('Spec v3 · S.H.I.T.');
  });

  it('is S.H.I.T. until the doc is known, then the doc kept in the browser’s, offline too', () => {
    const { unmount } = showScreen(new ScriptedReview({ status: 'opening' }));
    expect(document.title).toBe('S.H.I.T.');
    unmount();
    showScreen(new ScriptedReview({ review: reviewOf(), status: 'offline' }));
    expect(document.title).toBe('Spec v2 · S.H.I.T.');
  });

  it.each<ReviewStatus>(['deleted', 'failed', 'newer'])('is S.H.I.T. on a review that is %s, whatever the browser kept', (status) => {
    showScreen(new ScriptedReview({ review: reviewOf(), status }));
    expect(document.title).toBe('S.H.I.T.');
  });

  it('is that of the file a link opened, which it follows, S.H.I.T. while it opens, and the shared doc’s again on the way back', async () => {
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: '../notes/plan.md' });
    expect(document.title).toBe('S.H.I.T.');
    const call = await nextCall(review, 'openFile');
    const { content, placements, ...version } = doc(4n, '# Plan v4');
    await settle(() => call.answer({ ...markdown(PLAN, content), joined: { version, placements, passages: [] } }));
    expect(document.title).toBe('Plan v4 · S.H.I.T.');
    await settle(() => review.event({ kind: 'fileChanged', path: PLAN, doc: doc(5n, '# Plan v5') }));
    expect(document.title).toBe('Plan v5 · S.H.I.T.');
    act(() => screen.getByRole('link', { name: 'Back to spec.md' }).click());
    expect(document.title).toBe('Spec v2 · S.H.I.T.');
  });

  it('is the title of a markdown file that didn’t join the review, and the name of one that isn’t markdown', async () => {
    const { review } = liveScreen();
    await follow(review, markdown(PLAN, '# Plan'));
    expect(document.title).toBe('Plan · S.H.I.T.');
    frameReady();
    await follow(review, { kind: 'text', path: 'src/run.sh', content: '# Install\n', line: 0 });
    expect(document.title).toBe('run.sh · S.H.I.T.');
  });

  it('is the name of a text file that joined the review', async () => {
    const { review } = liveScreen();
    const { content, placements, ...version } = doc(4n, '# Install\n');
    await follow(review, { kind: 'text', path: 'src/run.sh', content, line: 0, joined: { version, placements, passages: [] } });
    expect(document.title).toBe('run.sh · S.H.I.T.');
  });

  it('is a linked doc’s with a shit without OpenFile', async () => {
    const review = new ScriptedReview({ review: reviewOf() });
    showScreen(review, { path: '/r/r1#doc=..%2Fnotes%2Fplan.md' });
    const call = await nextCall(review, 'openLinked');
    await settle(() => call.answer({ kind: 'doc', path: PLAN, content: '# Plan', sharedDoc: false }));
    expect(document.title).toBe('Plan · S.H.I.T.');
  });
});
