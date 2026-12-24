// The sample review the landing page's demo plays: a short rollout
// plan in two versions, the threads on it, and the timeline. Placements are written here by hand, as no
// instance places them.
import type { DocVersion, ReviewEvent } from '../api/reviews';
import { PlacementState, type Thread, type ThreadPlacement } from '../api/threads';
import type { CachedReview } from '../cache/reviewCache';

type Omitted<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

// A change to the review, as the instance would send it; the player numbers the revisions.
export type ScriptEvent = Omitted<Exclude<ReviewEvent, { kind: 'reviewDeleted' }>, 'revision'>;

// The review page's two layouts: the threads in a column beside the doc, or a phone's markers and sheets.
export type Layout = 'wide' | 'phone';

// What the camera frames: a range of the source of the version the doc frame shows, a thread's card, the
// new comment's card while it's written, or the whole page.
export type CameraTarget =
  | { kind: 'range'; start: number; end: number }
  | { kind: 'thread'; thread: bigint }
  | { kind: 'composer' }
  | { kind: 'page' };

// What the person watching would do on the page, or what the agent does to the review. Each step comes
// after a pause of wait milliseconds, in the layout only names, or in both.
export type Step = { wait: number; only?: Layout } & (
  | { kind: 'event'; event: ScriptEvent }
  // Scrolls a range of the latest version's source into view, clear of the page's bars.
  | { kind: 'reveal'; start: number; end: number }
  // Selects a range of the latest version's source through the frame.
  | { kind: 'select'; start: number; end: number }
  | { kind: 'comment' }
  // Types into the composer, a character every perChar milliseconds.
  | { kind: 'type'; text: string; perChar: number }
  | { kind: 'send' }
  | { kind: 'open'; thread: bigint }
  // On a phone, closes the open thread's sheet.
  | { kind: 'close' }
  // Scrolls the banner saying the doc changed to the top of the window, and the change under it into view.
  | { kind: 'showChange' }
  // Points the camera at target, at zoom times the fit-to-slot scale, or as close as it fills the slot
  // without one, and goes on at once. Only the wide layout has a camera.
  | { kind: 'camera'; target: CameraTarget; zoom?: number }
);

export interface Script {
  review: CachedReview;
  // The ids the instance would give each thread the owner makes, in turn, and its comment.
  created: { thread: bigint; comment: bigint }[];
  steps: Step[];
  // How long the page stays as the last step left it before the round ends, in milliseconds.
  hold: number;
  // The frame shown with reduced motion: the owner's comments and the agent's replies, with the second
  // thread open on a phone.
  still: CachedReview;
  stillOpen: bigint;
}

// Short enough that both passages commented on show at once in the wide layout's window.
const V1 = `# Checkout rollout

We enable the new checkout for everyone on Monday at 9:00, and watch the error rate for an hour.

## Why now

The new checkout drops a step from paying and lets customers keep a card for next time. Staff have used it behind a flag for two weeks.

## Rolling back

Turning the flag off sends new sessions to the old checkout within a minute. Carts already open keep the checkout they started with.

## Steps

1. Freeze deploys to the payment service from Friday.
2. Turn the flag on at 9:00 on Monday.
3. Watch the error rate and the share of carts paid.
4. Lift the freeze once the numbers hold.

## Watching

| Signal | Normal | Roll back above |
| --- | --- | --- |
| Checkout errors | 0.2% | 1% |
| Payment timeouts | 0.1% | 0.5% |
`;

const V2 = V1.replace(
  'for everyone on Monday at 9:00, and watch the error rate for an hour.',
  'for 5% of customers on Monday at 9:00, and watch the error rate for a day. If it holds, everyone gets it on Tuesday.',
);

// The owner's two threads, in the order they're made, each its comment and the agent's reply.
const ROLLBACK = {
  thread: 1n,
  comment: 1n,
  reply: 2n,
  quote: 'Turning the flag off sends new sessions to the old checkout within a minute.',
  text: 'Did anyone actually try this?',
  answer: 'Yes: staff flipped it off and on twice last week, under a minute each time.',
};
const ROLLOUT = {
  thread: 2n,
  comment: 3n,
  reply: 4n,
  quote: 'for everyone',
  text: 'Too risky. Start with 5%?',
  answer: 'Agreed: 5% for a day first, then everyone. Updating the plan.',
};

// Close enough to read the passage, with its line around it.
const PUSH_IN = 1.6;
const PER_CHAR = 55;

// Where quote is in source, as the instance would place a thread on it.
function on(thread: bigint, version: bigint, source: string, quote: string, state = PlacementState.UNCHANGED): ThreadPlacement {
  const start = source.indexOf(quote);
  if (start < 0) throw new Error(`"${quote}" isn't in v${version}`);
  return { thread, version, state, start, end: start + quote.length };
}

// The review as the page opens on it at now: the plan's first version, with no threads yet, and the agent
// listening.
function opening(now: Date): CachedReview {
  const v1: DocVersion = { number: 1n, hash: 'v1', recordedAt: new Date(now.getTime() - 20 * 60_000), content: V1, placements: [] };
  return {
    review: 'demo',
    revision: 1n,
    docPath: 'docs/plans/checkout-rollout.md',
    doc: v1,
    listening: true,
    ended: false,
    staysOpen: true,
    threads: [],
    others: [],
    openedAt: now.getTime(),
  };
}

export function script(now: Date): Script {
  const review = opening(now);
  const v2: DocVersion = {
    number: 2n,
    hash: 'v2',
    recordedAt: now,
    content: V2,
    placements: [on(ROLLBACK.thread, 2n, V2, ROLLBACK.quote), on(ROLLOUT.thread, 2n, V2, 'for 5% of customers', PlacementState.EDITED)],
  };
  const listening = (listening: boolean): ScriptEvent => ({ kind: 'listeningChanged', listening });
  const agent = (id: bigint, thread: bigint, text: string): ScriptEvent => ({
    kind: 'commentAdded',
    comment: { id, thread, author: 'agent', text, createdAt: now, pickedUp: false },
  });

  // A thread, from the whole page or the last thread: the camera eases in on the passage, which is selected
  // and commented on, follows to the comment's card, and holds there while the agent picks the comment up,
  // works on it and replies. The status line's states come from the agent's listening and the pick-up, as
  // the follower reports them.
  const thread = (t: typeof ROLLBACK): Step[] => {
    const start = V1.indexOf(t.quote);
    const end = start + t.quote.length;
    return [
      { wait: 1200, kind: 'camera', target: { kind: 'range', start, end }, zoom: PUSH_IN },
      { wait: 1200, kind: 'reveal', start, end, only: 'phone' },
      { wait: 1100, kind: 'select', start, end },
      { wait: 400, kind: 'comment' },
      { wait: 0, kind: 'camera', target: { kind: 'composer' } },
      { wait: 800, kind: 'type', text: t.text, perChar: PER_CHAR },
      { wait: 400, kind: 'send' },
      { wait: 0, kind: 'camera', target: { kind: 'thread', thread: t.thread } },
      // On a phone the sent comment shows through its marker.
      { wait: 600, kind: 'open', thread: t.thread, only: 'phone' },
      { wait: 1000, kind: 'event', event: { kind: 'commentPickedUp', comments: [t.comment], threads: [] } },
      { wait: 1300, kind: 'event', event: listening(false) },
      { wait: 1800, kind: 'event', event: agent(t.reply, t.thread, t.answer) },
    ];
  };

  const steps: Step[] = [
    ...thread(ROLLBACK),
    { wait: 700, kind: 'event', event: listening(true) },
    { wait: 1200, kind: 'close', only: 'phone' },
    ...thread(ROLLOUT),
    // The agent's edit: the camera pulls back to the whole page as the new version arrives. On a phone the
    // sheet covers the doc, where the change is, so it closes first and the page brings the change into
    // view.
    { wait: 1200, kind: 'camera', target: { kind: 'page' } },
    // Late in the move, so the change glows over most of the page.
    { wait: 700, kind: 'event', event: { kind: 'docChanged', doc: v2 }, only: 'wide' },
    { wait: 1000, kind: 'close', only: 'phone' },
    { wait: 800, kind: 'event', event: { kind: 'docChanged', doc: v2 }, only: 'phone' },
    { wait: 600, kind: 'showChange', only: 'phone' },
    { wait: 800, kind: 'event', event: listening(true) },
  ];

  const still = structuredClone(review);
  for (const t of [ROLLBACK, ROLLOUT]) {
    const p = on(t.thread, 1n, V1, t.quote);
    still.doc!.placements.push(p);
    still.threads.push({
      id: t.thread,
      kind: 'comment',
      anchor: { version: 1n, start: p.start, end: p.end, quote: t.quote },
      placement: p,
      createdAt: now,
      comments: [
        { id: t.comment, thread: t.thread, author: 'owner', text: t.text, createdAt: now, pickedUp: true },
        { id: t.reply, thread: t.thread, author: 'agent', text: t.answer, createdAt: now, pickedUp: false },
      ],
    } satisfies Thread);
  }

  return {
    review,
    created: [ROLLBACK, ROLLOUT].map(({ thread, comment }) => ({ thread, comment })),
    steps,
    hold: 2500,
    still,
    stillOpen: ROLLOUT.thread,
  };
}
