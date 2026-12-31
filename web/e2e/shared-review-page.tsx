// What guest-asks.spec.ts, guest-names.spec.ts, guest-page.spec.ts, new-reply.spec.ts, send-guests.spec.ts and
// share-dialog.spec.ts run in the page: the review's screen over a scripted shared review, as its owner or as a guest
// sees it.
import { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';

import { HeaderNotices, Shell } from '../src/AppHeader';
import { PROTOCOL_VERSION } from '../src/channel/session';
import { OlderLine } from '../src/OlderLine';
import { PlacementState, type Comment, type Thread } from '../src/api/threads';
import { ReviewScreen } from '../src/viewer/ReviewScreen';
import { OWNER_NAME } from '../src/api/settings';
import type { Asking, OwnersAnswer, Share } from '../src/api/share';
import { ErrorCode } from '../src/protogen/shit/app/v1/envelope_pb';
import { restoreTextSize } from '../src/textSize';
import { ScriptedReview, type CallMethod } from '../src/viewer/scriptedReview';

// The app's own page follows the window in its own copy of breakpoints.ts, not in this script's.
restoreTextSize();

const SOURCE = [
  '# Rate limits',
  '',
  'Each client gets 100 requests a minute, counted in Redis.',
  '',
  'A client over its limit is answered 429, with the seconds to wait.',
  '',
  'Limits are per key, not per address, so an office behind one address is not one client.',
  '',
  'Back to [the start](#rate-limits).',
  '',
].join('\n');

// What the guests' comments that wait say.
const WAITING = [
  'Is this the limit for **every** plan, or only for the free one?\n\n- Free: 100\n- Team: `1000`',
  'We share one key between two services, so they would count as one.',
  'Say it in the header too.',
];

const at = new Date();
const said = (thread: bigint, id: bigint, author: Comment['author'], text: string, over: Partial<Comment> = {}): Comment => ({
  id,
  thread,
  author,
  text,
  createdAt: at,
  pickedUp: false,
  ...over,
});
const on = (id: bigint, quote: string, comments: Comment[]): Thread => {
  const start = SOURCE.indexOf(quote);
  const range = { version: 3n, start, end: start + quote.length };
  return { id, kind: 'comment', anchor: { ...range, quote }, placement: { thread: id, state: PlacementState.UNCHANGED, ...range }, createdAt: at, comments };
};

let review: ScriptedReview;
let needsUpdate: () => void;

// eslint-disable-next-line react-refresh/only-export-components -- fast refresh never loads a page script
function Shown() {
  const { view, device, reports } = useSyncExternalStore(review.subscribe, () => review.state);
  return (
    <ReviewScreen
      review="r1"
      view={view}
      commands={review.commands}
      device={device}
      reports={reports}
      drafts={review.drafts}
      versions={review.versions}
      settings={review.settings}
      share={review.share}
      {...(view.review?.sharing?.guest && review.asGuest)}
    />
  );
}

const sharedReview = {
  // Shows the review to a guest, whose own comments are Ana's, or to the owner. named: whether the guest's browser kept
  // their name. replies: how many more the agent wrote at the end of the first thread, of several lines each. waiting:
  // how many more comments of guests wait for the owner in threads of their own: on the doc's title, detached with no
  // place in it, and resolved, over and over. share: what the instance answers of its sharing, which it then does;
  // edits: how many the owner made that the agent hasn't picked up. asking: who waits to join as it opens. long: the
  // doc goes on well past the window. leavesAnswers: the owner's answers wait for refusesAnswer.
  show({
    guest,
    ana,
    owner,
    named = true,
    replies = 0,
    waiting = 0,
    share,
    asksOwner = true,
    edits = 0,
    asking,
    long = false,
    leavesAnswers = false,
  }: {
    guest: boolean;
    ana: string;
    owner?: string;
    named?: boolean;
    replies?: number;
    waiting?: number;
    share?: Share;
    asksOwner?: boolean;
    edits?: number;
    asking?: Asking[];
    long?: boolean;
    leavesAnswers?: boolean;
  }) {
    const content = long ? SOURCE + Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} of the rest.\n`).join('\n') : SOURCE;
    const anas = { guestName: ana, ...(guest && { own: true }) };
    const threads = [
      on(7n, 'counted in Redis', [
        said(7n, 1n, 'owner', 'Is Redis still what we want here?', { pickedUp: true }),
        said(7n, 2n, 'agent', 'Yes: it is already deployed, and the counters may be lost.'),
        said(7n, 3n, 'guest', 'What happens when Redis is down?', { ...anas, waiting: true }),
        ...Array.from({ length: replies }, (_, i) => said(7n, BigInt(10 + i), 'agent', Array(5).fill(`Reply ${i + 1}.`).join('\n\n'))),
      ]),
      on(8n, 'answered 429', [said(8n, 4n, 'guest', 'Does our client read Retry-After?', { guestName: guest ? ana : 'Bo' })]),
      ...Array.from({ length: waiting }, (_, i): Thread => {
        const id = BigInt(20 + i);
        const t = on(id, ['Rate limits', 'one client', 'seconds to wait'][i % 3], [said(id, 200n + BigInt(i), 'guest', WAITING[i % 3], { guestName: i % 2 ? ana : 'Bo', waiting: true })]);
        if (i % 3 === 1) return { ...t, placement: { thread: id, state: PlacementState.DETACHED, version: 3n, start: 0, end: 0 } };
        return i % 3 === 2 ? { ...t, resolved: { by: 'owner', at } } : t;
      }),
    ];
    review = new ScriptedReview({
      review: {
        review: 'r1',
        revision: 1n,
        docPath: 'docs/rate-limits.md',
        doc: { number: 3n, hash: 'h3', recordedAt: at, content, placements: threads.map((t) => t.placement!) },
        agentName: 'Claude',
        listening: true,
        ended: false,
        staysOpen: true,
        threads,
        others: [],
        openedAt: 0,
        takesShares: !!share,
        sharing: { guest, shared: !share || share.state.kind === 'shared', asksOwner, sendsOnArrival: false, ...(owner && { ownerName: owner }), ...(asking && { asking }) },
        ...(edits && { takesEdits: true, unreadEdits: { count: edits, told: false } }),
      },
      share,
      ...(!named && { guestName: null }),
      settings: [{ name: OWNER_NAME, value: owner ?? '' }],
      answering: (['getShare', 'createShare', 'stopSharing', 'removeGuest', 'answerGuest', 'getSettings', 'setSetting'] satisfies CallMethod[]).filter(
        (m) => m !== 'answerGuest' || !leavesAnswers,
      ),
    });
    const latest = new Promise<number>((resolve) => (needsUpdate = () => resolve(PROTOCOL_VERSION + 1)));
    document.body.replaceChildren();
    const container = document.createElement('div');
    document.body.append(container);
    createRoot(container).render(
      <MemoryRouter initialEntries={['/i/shared/r/r1']}>
        <Shell>
          <Shown />
          <HeaderNotices urgent>
            <OlderLine latest={() => latest} inSlot />
          </HeaderNotices>
        </Shell>
      </MemoryRouter>,
    );
  },
  // Someone else starts a thread, on a passage without one: the guest name, or the owner without it.
  comments(name?: string) {
    const thread = on(9n, 'per key', [said(9n, 5n, name === undefined ? 'owner' : 'guest', 'Who hands out the keys?', name === undefined ? {} : { guestName: name })]);
    review.event({ kind: 'threadCreated', thread });
  },
  asksToJoin(asking: Asking) {
    review.asks(asking);
  },
  // The owner answers asking on another device.
  answersElsewhere(asking: Asking, answer: OwnersAnswer) {
    review.answers(asking, answer);
  },
  // The notice that this shit needs updating shows, which renders nothing of the review again.
  notifies() {
    needsUpdate();
  },
  // The instance refuses the owner's answer that waits.
  refusesAnswer(why: string) {
    review.calls.find((c) => c.method === 'answerGuest' && !c.settled)!.refuse(ErrorCode.FAILED_PRECONDITION, why);
  },
  // Every guest's comment that waits is sent to the agent, from another device.
  sentElsewhere() {
    const { threads } = review.state.view.review!;
    review.event({ kind: 'guestCommentsSent', comments: threads.flatMap((t) => t.comments.filter((c) => c.waiting).map((c) => c.id)) });
  },
  // Bo replies at the end of the second thread, which waits for the owner.
  asks() {
    review.event({ kind: 'commentAdded', comment: said(8n, 300n, 'guest', 'And in which unit?', { guestName: 'Bo', waiting: true }) });
  },
  // The guest name replies at the end of the first thread.
  replies(name: string, text: string) {
    review.event({ kind: 'commentAdded', comment: said(7n, 100n, 'guest', text, { guestName: name }) });
  },
};

export type SharedReview = typeof sharedReview;

declare global {
  interface Window {
    sharedReview: SharedReview;
  }
}

window.sharedReview = sharedReview;
