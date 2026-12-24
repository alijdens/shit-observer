// The doc's versions through the instance: what the page shows of them is ReviewScreen's
// (ReviewScreenChanges and ReviewScreenVersions tests).
import { anyUnpack, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Client } from '../api/client';
import type { DocVersion } from '../api/reviews';
import { answer, event, nextRequest } from '../api/testing';
import { ReviewCache, type CachedReview } from '../cache/reviewCache';
import { DocChangedSchema, GetDocVersionRequestSchema, GetDocVersionResponseSchema, ListDocVersionsResponseSchema } from '../protogen/shit/app/v1/review_pb';
import { docVersion, frameReady, fromChip, lastRender, start, subscribe, versionChip } from './testing';

const v2 = '# Spec\n\nFirst.\n\nSecond.\n';
const v5 = '# Spec\n\nFirst, revised.\n\nSecond.\n\nThird.\n';

const shownVersion = (number: bigint, content: string): DocVersion => ({
  number,
  hash: `hash${number}`,
  recordedAt: new Date('2026-12-06T10:00:00Z'),
  content,
  placements: [],
});

// The page of r1, live at v2, with its frame ready.
async function live() {
  const page = await start();
  const instance = await page.accept();
  await subscribe(instance, { state: { case: 'snapshot', value: { revision: 3n, docPath: 'docs/specs/spec.md', doc: docVersion(2n, v2) } } });
  await screen.findByText('spec.md');
  return { page, instance, posted: frameReady() };
}

describe('the doc’s versions', () => {
  it('are listed and fetched by the instance', async () => {
    const { instance, posted } = await live();
    fromChip('All versions');
    const listing = await nextRequest(instance);
    expect(listing.request.method).toBe('ListDocVersions');
    const info = (number: bigint) => ({ number, hash: `hash${number}`, recordedAt: timestampFromDate(new Date('2026-12-06T10:00:00Z')) });
    await answer(instance, listing.request.id, ListDocVersionsResponseSchema, { versions: [info(1n), info(2n)] });
    const list = await screen.findByRole('complementary', { name: 'Versions' });
    expect(await within(list).findAllByRole('listitem')).toHaveLength(2);

    act(() => within(list).getByRole('button', { name: /^v1/ }).click());
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('GetDocVersion');
    expect(anyUnpack(request.params!, GetDocVersionRequestSchema)!.version).toBe(1n);
    await answer(instance, request.id, GetDocVersionResponseSchema, { version: docVersion(1n, '# Spec\n\nFirst draft.\n') });
    expect(await screen.findByRole('region', { name: 'Version' })).toHaveTextContent(/^v1/);
    await waitFor(() => expect(lastRender(posted)?.source).toBe('# Spec\n\nFirst draft.\n'));
  });

  it('offline, are the ones this browser keeps, which open with no request to the instance', async () => {
    const requests = vi.spyOn(Client.prototype, 'request');
    const cached: CachedReview = {
      review: 'r1',
      revision: 3n,
      docPath: 'docs/specs/spec.md',
      doc: shownVersion(3n, v5),
      listening: false,
      ended: false,
      threads: [],
      others: [],
      openedAt: Date.now(),
    };
    const page = await start(cached, '/r/r1', shownVersion(2n, v2));
    await page.unreachable();
    await screen.findByRole('status', { name: 'Viewing the offline version' });
    await screen.findByTitle('Doc');
    const posted = frameReady();
    fromChip('All versions');
    const list = screen.getByRole('complementary', { name: 'Versions' });
    const items = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatch(/^v3.*Showing$/);
    expect(items[1]).toMatch(/^v2.*Last seen on this device$/);

    act(() => within(list).getByRole('button', { name: /^v2/ }).click());
    expect(await screen.findByRole('region', { name: 'Version' })).toHaveTextContent(/^v2, recorded/);
    await waitFor(() => expect(lastRender(posted)?.source).toBe(v2));
    expect(requests).not.toHaveBeenCalled();
    requests.mockRestore();
  });

  it('keep the one the owner marked shown in the browser’s cache', async () => {
    const { page, instance } = await live();
    await event(instance, 4n, DocChangedSchema, { change: { case: 'version', value: docVersion(3n, v2.replace('Second.', 'Second, revised.')) } }, 'r1');
    await waitFor(() => expect(versionChip()).toHaveClass('new'));
    fromChip('Show the 1 change since you last looked');
    act(() => screen.getByRole('button', { name: 'Done' }).click());
    await waitFor(async () => {
      const cache = await ReviewCache.open(page.peers.pub);
      expect((await cache.lastShown('r1'))?.number).toBe(3n);
      cache.close();
    });
  });
});
