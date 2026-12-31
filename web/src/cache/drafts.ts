// The owner's drafts, kept in the review cache a moment after the
// last change, and at once when the page is hidden or closed: a phone's browser put in the background may be
// killed there without another word.
import type { Drafts, ReviewCache } from './reviewCache';

export const SAVE_AFTER_MS = 500;

// Keeps the drafts of one instance's reviews until closed, which keeps what is still unsaved.
export class DraftKeeper {
  // By review, the drafts not saved yet.
  private readonly unsaved = new Map<string, Drafts>();
  // By review, the drafts the page last read or wrote, which outlive the cache.
  private readonly last = new Map<string, Drafts>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onHide = (e: Event) => {
    if (e.type === 'pagehide' || document.visibilityState === 'hidden') void this.flush();
  };

  constructor(
    private readonly cache: ReviewCache,
    private readonly saveAfterMs = SAVE_AFTER_MS,
  ) {
    window.addEventListener('pagehide', this.onHide);
    document.addEventListener('visibilitychange', this.onHide);
  }

  async load(review: string): Promise<Drafts> {
    const drafts = this.unsaved.get(review) ?? (await this.cache.drafts(review));
    if (!this.last.has(review)) this.last.set(review, drafts);
    return drafts;
  }

  // The review's drafts as the page has them, once a guest's access ended and its cache is gone.
  latest(review: string): Drafts | undefined {
    return this.last.get(review);
  }

  // Keeps drafts as the review's once no other change came for a moment, or at once on a hidden page: the
  // doc's frame sends the edit's last words as the page goes.
  save(review: string, drafts: Drafts): void {
    this.unsaved.set(review, drafts);
    this.last.set(review, drafts);
    clearTimeout(this.timer);
    if (document.visibilityState === 'hidden') void this.flush();
    else this.timer = setTimeout(() => void this.flush(), this.saveAfterMs);
  }

  // Saves what isn't yet. Its writes start before it returns, so a cache closed right after still makes them.
  flush(): Promise<void> {
    clearTimeout(this.timer);
    const writes = [...this.unsaved].map(([review, drafts]) => this.cache.putDrafts(review, drafts).catch((err: unknown) => console.error('keeping drafts failed', err)));
    this.unsaved.clear();
    return Promise.all(writes).then(() => {});
  }

  close(): void {
    window.removeEventListener('pagehide', this.onHide);
    document.removeEventListener('visibilitychange', this.onHide);
    void this.flush();
  }
}
