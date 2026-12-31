// A notification of a review's activity, as an instance sends it (internal/push/notify.go), and the
// page of the app it opens. The payload comes from an instance and is hostile, like everything an
// instance sends: its words are shown as text, and the page it opens is
// built from its ids alone, on the app's own origin, never taken from it.
import { agentLabel, agentName } from '../agentName';
import { reviewPath } from '../appPages';
import { isInstanceId } from '../channel/keys';

export interface Notice {
  title: string;
  body: string;
  // A newer notification with the same tag replaces this one.
  tag: string;
  // The app's page it opens: a path on the app's origin.
  page: string;
}

// What the worker tells a window of the app to open, as a path and query, which App routes to.
export const OPEN_PAGE = 'OPEN_PAGE';

export interface OpenPage {
  type: typeof OPEN_PAGE;
  page: string;
}

// Review handles are random base32 text; anything that could leave the path segment is refused.
const REVIEW = /^[A-Za-z0-9_-]{1,64}$/;
const THREAD = /^[1-9][0-9]{0,18}$/;

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

// A push the worker can't read still shows, since a push must, and opens the start page.
const UNREADABLE: Notice = { title: 'S.H.I.T.', body: 'The agent did something in a review.', tag: 'shit', page: '/' };

// The notification to show for a push's data: the payload's title and body, the agent's words marked as
// theirs, and the page of its review, at the thread or the doc's changes when it is about one.
export function notice(data: string | undefined): Notice {
  let p: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(data ?? '');
    if (typeof parsed !== 'object' || parsed === null) return UNREADABLE;
    p = parsed as Record<string, unknown>;
  } catch {
    return UNREADABLE;
  }
  const title = text(p.title, 200);
  if (!title) return UNREADABLE;
  const body = text(p.body, 4096);
  const thread = p.thread === undefined ? undefined : text(p.thread, 20);
  return {
    title,
    // The instance sends a thread's body as the agent's reply alone, and the doc's as what happened.
    body: thread !== undefined ? `${agentLabel(agentName(p.agent))}: ${body}` : body,
    tag: text(p.tag, 200) || 'shit',
    page: page(p.instance, p.review, thread, p.asks === true),
  };
}

function page(instance: unknown, review: unknown, thread: string | undefined, asks: boolean): string {
  if (typeof instance !== 'string' || !isInstanceId(instance)) return '/';
  if (typeof review !== 'string' || !REVIEW.test(review)) return '/';
  // The review's bar has who asks to join, whatever the page shows.
  if (thread === undefined) return reviewPath(instance, review, asks ? undefined : 'changes');
  if (!THREAD.test(thread)) return '/';
  return reviewPath(instance, review, { thread: BigInt(thread) });
}
