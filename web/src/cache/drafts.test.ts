import 'fake-indexeddb/auto';

import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { DraftKeeper, SAVE_AFTER_MS } from './drafts';
import { NO_DRAFTS, ReviewCache, type CachedReview, type Drafts } from './reviewCache';

const instance = new Uint8Array(65).fill(0xa);

const entry = (review: string): CachedReview => ({ review, revision: 1n, docPath: 'docs/spec.md', listening: true, ended: false, threads: [], others: [], openedAt: Date.now() });

const draft = (text: string): Drafts => ({ replies: { '7': [{ kind: 'text', text }] }, comments: {} });

let cache: ReviewCache;

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  cache = await ReviewCache.open(instance);
  await cache.put(entry('r1'));
  // Not setImmediate, which the IndexedDB fake runs on.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
  cache.close();
});

function keeper() {
  const k = new DraftKeeper(cache);
  onTestFinished(() => k.close());
  return k;
}

// What the cache holds once the writes started so far are done.
async function saved(): Promise<Drafts> {
  const other = await ReviewCache.open(instance);
  try {
    return await other.drafts('r1');
  } finally {
    other.close();
  }
}

describe('the draft keeper', () => {
  it('saves a review’s drafts once no change came for a moment, and loads the latest at once', async () => {
    const k = keeper();
    k.save('r1', draft('Hal'));
    vi.advanceTimersByTime(SAVE_AFTER_MS - 1);
    k.save('r1', draft('Half'));
    vi.advanceTimersByTime(SAVE_AFTER_MS - 1);
    expect(await k.load('r1')).toEqual(draft('Half'));
    expect(await saved()).toEqual(NO_DRAFTS);

    vi.advanceTimersByTime(1);
    expect(await saved()).toEqual(draft('Half'));
  });

  it('gives the drafts the page last had once the review’s cache is gone', async () => {
    const k = keeper();
    expect(k.latest('r1')).toBeUndefined();
    await cache.putDrafts('r1', draft('Kept'));
    await k.load('r1');
    await cache.remove('r1');
    expect(k.latest('r1')).toEqual(draft('Kept'));
    k.save('r1', draft('Half'));
    vi.advanceTimersByTime(SAVE_AFTER_MS);
    await k.load('r1');
    expect(k.latest('r1')).toEqual(draft('Half'));
  });

  it.each([
    ['the page is hidden', () => document.dispatchEvent(new Event('visibilitychange')), 'hidden'],
    ['the page is closed', () => window.dispatchEvent(new Event('pagehide')), 'visible'],
  ])('saves at once when %s', async (_, hide, visibility) => {
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibility as DocumentVisibilityState);
    onTestFinished(() => state.mockRestore());
    keeper().save('r1', draft('Half'));
    hide();
    expect(await saved()).toEqual(draft('Half'));
  });

  it('saves at once what comes while the page is hidden, as an edit’s last words from the doc’s frame', async () => {
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    onTestFinished(() => state.mockRestore());
    const edit: Drafts = { ...NO_DRAFTS, edit: { baseVersion: 3n, range: { start: 0, end: 6 }, oldText: '# Spec', text: '# Spec, edited', block: 'heading' } };
    keeper().save('r1', edit);
    expect(await saved()).toEqual(edit);
  });

  it('saves nothing when the page shows again, and what is unsaved once closed', async () => {
    const k = new DraftKeeper(cache);
    k.save('r1', draft('Half'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(await saved()).toEqual(NO_DRAFTS);
    k.close();
    expect(await saved()).toEqual(draft('Half'));
  });
});
