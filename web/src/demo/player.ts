// Plays a script (script.ts) on the review page: the agent's changes go through the follower's own update
// function, marked live as if they had just arrived, and the owner's inputs through the page as a
// person's would, whose commands change the review in turn.
import type { DocVersion } from '../api/reviews';
import { PlacementState } from '../api/threads';
import { update, type LiveReview, type ReviewView } from '../cache/follow';
import type { ReviewCommands } from '../viewer/reviewInputs';
import type { CameraTarget, Layout, Script, ScriptEvent, Step } from './script';

// What a person does on the page. Each rejects when the page doesn't show what it needs.
export interface PageInputs {
  // Selects from start through each of ends in turn, as a press and drag over its words would.
  select(start: number, ends: number[]): Promise<void>;
  pressComment(): Promise<void>;
  // Sets the composer's text to text.
  type(text: string): Promise<void>;
  send(): Promise<void>;
  open(thread: bigint): Promise<void>;
  closeSheet(): Promise<void>;
  showChange(): Promise<void>;
  // Resolves once the page has started scrolling start to end into view.
  reveal(start: number, end: number): Promise<void>;
  camera(target: CameraTarget, zoom?: number): void;
}

// Resolves after ms, or rejects once signal aborts.
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

export class Player {
  private live!: LiveReview;
  private lastShown?: DocVersion;
  private revision = 0n;
  // How many of the script's created threads the owner made.
  private created = 0;
  private listener: (view: ReviewView) => void = () => {};
  readonly commands: ReviewCommands;

  constructor(private readonly script: Script) {
    this.reset();
    const now = () => new Date();
    this.commands = {
      createThread: async (anchor, text) => {
        const { thread: id, comment } = this.script.created[this.created++];
        this.take({
          kind: 'threadCreated',
          thread: {
            id,
            kind: 'comment',
            anchor,
            placement: { thread: id, version: anchor.version, state: PlacementState.UNCHANGED, start: anchor.start, end: anchor.end },
            createdAt: now(),
            comments: [{ id: comment, thread: id, author: 'owner', text, createdAt: now(), pickedUp: false }],
          },
        });
      },
      reply: async (thread, text) => {
        const ids = this.live.review.threads.flatMap((t) => t.comments.map((c) => c.id));
        const id = ids.reduce((a, b) => (a > b ? a : b), 0n) + 1n;
        this.take({ kind: 'commentAdded', comment: { id, thread, author: 'owner', text, createdAt: now(), pickedUp: false } });
      },
      resolve: async (thread) => this.setResolved(thread, { by: 'owner', at: now() }),
      reopen: async (thread) => this.setResolved(thread, undefined),
      markShown: (version) => {
        this.lastShown = version;
        this.emit();
      },
    };
  }

  get view(): ReviewView {
    const { review, docLive, threadsLive } = this.live;
    return { review: structuredClone(review), lastShown: this.lastShown, docLive, threadsLive, status: 'live' };
  }

  // Calls listener with every new view, until the function returned is called.
  listen(listener: (view: ReviewView) => void): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) this.listener = () => {};
    };
  }

  // Plays the script's steps for layout from its start, speed times as fast, until it ends or signal aborts,
  // and rejects when the page doesn't follow it.
  async play(page: PageInputs, layout: Layout, speed: number, signal: AbortSignal): Promise<void> {
    this.reset();
    this.emit();
    for (const step of this.script.steps) {
      if ((step.only && step.only !== layout) || (step.kind === 'camera' && layout !== 'wide')) continue;
      await sleep(step.wait / speed, signal);
      await this.step(step, page, speed, signal);
    }
    await sleep(this.script.hold / speed, signal);
  }

  private async step(step: Step, page: PageInputs, speed: number, signal: AbortSignal): Promise<void> {
    switch (step.kind) {
      case 'event':
        return this.take(step.event);
      case 'select': {
        const words = this.live.review.doc!.content.slice(step.start, step.end).matchAll(/\S+/g);
        return page.select(
          step.start,
          [...words].map((w) => step.start + w.index + w[0].length),
        );
      }
      case 'comment':
        return page.pressComment();
      case 'type':
        for (let i = 1; i <= step.text.length; i++) {
          await page.type(step.text.slice(0, i));
          await sleep(step.perChar / speed, signal);
        }
        return;
      case 'send':
        return page.send();
      case 'open':
        return page.open(step.thread);
      case 'close':
        return page.closeSheet();
      case 'showChange':
        return page.showChange();
      case 'reveal':
        return page.reveal(step.start, step.end);
      case 'camera':
        return page.camera(step.target, step.zoom);
    }
  }

  private reset(): void {
    const review = structuredClone(this.script.review);
    this.live = { review, docLive: false, threadsLive: false };
    this.lastShown = review.doc;
    this.revision = review.revision;
    this.created = 0;
  }

  private setResolved(id: bigint, resolved: { by: 'owner' | 'agent'; at: Date } | undefined): void {
    this.take({ kind: 'threadUpdated', thread: id, ...(resolved && { resolved }) });
  }

  private take(e: ScriptEvent): void {
    // A copy, as the review keeps what an event holds and changes it with later ones.
    update(this.live, structuredClone({ ...e, revision: ++this.revision }), true);
    this.emit();
  }

  private emit(): void {
    this.listener(this.view);
  }
}
