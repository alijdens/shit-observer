import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { FileOutcome } from '../api/files';
import type { DocVersion } from '../api/reviews';
import { ScriptedReview } from './scriptedReview';
import { doc, frameReady, fromChip, fromFrame, lastChanges, lastRender, liveScreen, media, nextCall, settle, versionChip } from './screenTesting';

const PLAN = 'docs/notes/plan.md';
const p4 = '# Plan\n\nWe keep sessions in Redis.\n\nThey last a day.\n';
const p6 = '# Plan\n\nWe keep sessions in Postgres.\n\nThey last a day.\n';
const p8 = '# Plan\n\nWe keep sessions in Postgres.\n\nThey last a week.\n';

const joined = (v: DocVersion): FileOutcome => {
  const { content, placements, ...version } = v;
  return { kind: 'markdown', path: PLAN, content, sharedDoc: false, fragment: '', line: 0, joined: { version, placements, passages: [] } };
};

// The screen of r1, whose doc is at v2 and shown, with the plan's versions v4 and v6 recorded since it
// joined, last shown at shown; then the plan opened from the doc's link, at v6.
async function planOpened(shown?: DocVersion) {
  const s = liveScreen([], {}, { filesShown: shown && { [PLAN]: shown } });
  for (const v of [doc(4n, p4), doc(6n, p6)]) await settle(() => s.review.event({ kind: 'fileChanged', path: PLAN, doc: v }, false));
  fromFrame({ kind: 'link', href: '../notes/plan.md' });
  const call = await nextCall(s.review, 'openFile');
  await settle(() => call.answer(joined(doc(6n, p6))));
  return { ...s, posted: frameReady() };
}

const changed = (posted: unknown[], source: string) => lastChanges(posted)!.map((c) => [source.slice(c.start, c.end), c.removed]);
const filesShown = (review: ScriptedReview) => review.state.view.filesShown;

describe('what changed in another file of the review', () => {
  it('is diffed against the version of the file last shown on this browser, counting only the file’s versions', async () => {
    const { review, posted } = await planOpened(doc(4n, p4));
    expect(lastRender(posted)).toMatchObject({ source: p6, changes: [] });
    // Its numbers skip the other files’: how many are new waits for its versions’ list.
    expect(versionChip()).toHaveTextContent('v6 · new');
    expect(versionChip()).toHaveClass('new');
    const listing = await nextCall(review, 'listFileVersions');
    expect(listing.args).toEqual([PLAN]);
    await settle(() => listing.answer());
    expect(versionChip()).toHaveTextContent('v6 · 1 new');

    fromChip('Show the 1 change since you last looked');
    expect(screen.getByRole('region', { name: 'Changes' })).toHaveTextContent('Changes since v4, the version you last saw on this device, up to v6');
    expect(changed(posted, p6)).toEqual([['We keep sessions in Postgres.\n', 'We keep sessions in Redis.\n']]);
    // The menu took the list already made.
    expect(review.calls.filter((c) => c.method === 'listFileVersions')).toHaveLength(1);

    act(() => screen.getByRole('button', { name: 'Done' }).click());
    expect(filesShown(review)).toEqual({ [PLAN]: doc(6n, p6) });
    expect(versionChip()).not.toHaveClass('new');
    expect(versionChip()).toHaveTextContent(/^v6 · /);
    // The shared doc’s stays.
    expect(review.state.view.lastShown).toEqual(doc(2n, '# Spec v2'));
  });

  it('starts at the version this browser first shows of the file', async () => {
    const { review, posted } = await planOpened();
    await waitFor(() => expect(filesShown(review)).toEqual({ [PLAN]: doc(6n, p6) }));
    expect(versionChip()).not.toHaveClass('new');
    expect(lastRender(posted)).toMatchObject({ source: p6 });
  });

  it('counts a version that comes while the file shows, whose change glows, and shows its change', async () => {
    const { review, posted } = await planOpened(doc(6n, p6));
    const before = posted.length;
    await settle(() => review.event({ kind: 'fileChanged', path: PLAN, doc: doc(8n, p8) }));
    await waitFor(() => expect(lastRender(posted)).toMatchObject({ source: p8 }));
    expect(posted.slice(before).some((m) => (m as { kind: string }).kind === 'flash' || !!(m as { flash?: unknown }).flash)).toBe(true);
    const listing = await nextCall(review, 'listFileVersions');
    await settle(() => listing.answer());
    expect(versionChip()).toHaveTextContent('v8 · 1 new');
    fromChip('Show the 1 change since you last looked');
    expect(changed(posted, p8)).toEqual([['They last a week.\n', 'They last a day.\n']]);
  });
});

describe('the versions of another file of the review', () => {
  for (const wide of [true, false]) {
    it(`are listed from the file, and an older one opens fetched from it, ${wide ? 'on a desktop' : 'on a phone'}`, async () => {
      media({ wide });
      const { review, posted } = await planOpened(doc(6n, p6));
      fromChip('All versions');
      await settle(() => review.waiting('listFileVersions')[0].answer());
      const list = screen.getByRole(wide ? 'complementary' : 'dialog', { name: 'Versions' });
      expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringMatching(/^v6/), expect.stringMatching(/^v4/)]);

      act(() => within(list).getByRole('button', { name: /^v4/ }).click());
      const fetch = await nextCall(review, 'getFileVersion');
      expect(fetch.args).toEqual([PLAN, 4n]);
      await settle(() => fetch.answer());
      await waitFor(() => expect(lastRender(posted)).toMatchObject({ source: p4 }));
      expect(screen.getByRole('region', { name: 'Version' })).toHaveTextContent('v4, recorded');
      // On a desktop the navigator takes the bar's line, and on a phone the chip reads what's shown.
      if (!wide) expect(versionChip()).toHaveTextContent(/^v4 ▾$/);

      act(() => screen.getByRole('button', { name: 'Compare with latest' }).click());
      await waitFor(() => expect(screen.getByRole('region', { name: 'Changes' })).toHaveTextContent('Changes from v4 to v6'));
      expect(changed(posted, p6)).toEqual([['We keep sessions in Postgres.\n', 'We keep sessions in Redis.\n']]);
      act(() => within(screen.getByRole('region', { name: 'Changes' })).getByRole('button', { name: 'Close' }).click());
      expect(lastRender(posted)).toMatchObject({ source: p6 });
      expect(versionChip()).toHaveTextContent(/^v6 · /);
    });
  }
});
