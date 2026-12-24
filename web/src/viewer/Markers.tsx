// On a phone, a marker beside each commented passage: a circle that shows its thread's state and number of
// messages, so the owner sees whose turn it is without opening anything,
// and a badge on it: a pencil while a reply to a thread on its line is a draft, or else a broken link when its
// thread is detached (at the point where its passage was, or with none, the doc's first block) or a check
// when it's resolved.
// On a desktop, the cards of a crowded column collapse into the same circles (ThreadsView.tsx, Column).
import { theAgent } from '../agentName';
import type { Rect } from '../frame/messages';
import { useAgentName } from './agentNameContext';
import type { Lost } from './lost';
import { PassageIcon, StatusIcon } from './StatusIcon';
import { markerLines, mostPressing, newNoun, threadState, type ShownThread, type ThreadState } from './threadsModel';

const messages = (n: number) => (n === 1 ? '1 message' : `${n} messages`);

// What the label says of a thread alone on its line, and of the one shown among several. noun: "Thread",
// or "Resolved thread". fresh: what its unseen agent comment is called (threadsModel.ts, newNoun). agent:
// the agent's name, if the review has one.
function alone(state: ThreadState, count: number, noun: string, fresh: string, agent?: string): string {
  switch (state) {
    case 'draft':
      return 'New comment, not sent';
    case 'sending':
      return `${noun}, sending`;
    case 'waiting':
      return `${noun}, waiting for ${theAgent(agent)}`;
    case 'agentOnIt':
      return `${noun}, ${theAgent(agent)} is on it`;
    case 'newReply':
      return `${noun}, ${messages(count)}, new ${fresh}`;
    case 'quiet':
      return `${noun}, ${messages(count)}`;
  }
}

function first(state: ThreadState, count: number, fresh: string, agent?: string): string {
  switch (state) {
    case 'draft':
      return 'is a new comment not sent';
    case 'sending':
      return 'is sending';
    case 'waiting':
      return `is waiting for ${theAgent(agent)}`;
    case 'agentOnIt':
      return `has ${theAgent(agent)} on it`;
    case 'newReply':
      return `has a new ${fresh}`;
    case 'quiet':
      return `has ${messages(count)}`;
  }
}

// One line's marker, which opens the most pressing of its threads (its data-thread); a desktop's circle of
// several explodes into their cards instead (CirclePreview.tsx). active: the open thread, whose replies the
// owner is reading, so none of them is new on its marker. Its marker sits closer to the text, as a second
// "you are here". lost: the point the doc went to, which the badge marks when it's one of its threads'.
export function Marker({ top, threads, active, lost, onOpen }: { top: number; threads: ShownThread[]; active?: string; lost?: Lost; onOpen: (t: ShownThread) => void }) {
  const stateOf = (t: ShownThread) => {
    const s = threadState(t);
    return s === 'newReply' && t.key === active ? 'quiet' : s;
  };
  const agent = useAgentName();
  const t = mostPressing(threads, stateOf);
  const state = stateOf(t);
  const count = t.comments.length;
  const counted = state === 'newReply' || state === 'quiet';
  const drafted = threads.some((s) => s.draft === 'reply');
  // Beside the doc only while it holds a reply the owner hasn't seen, or is open (threadsModel.ts, besideDoc).
  const resolved = !!t.resolved;
  // At the point where its passage was lost, or at the top (threadsModel.ts, atTop).
  const detached = t.where.kind === 'detached';
  const wentTo = threads.some((s) => s.key === lost?.id) ? lost : undefined;
  const marks = [...(resolved ? ['resolved'] : []), ...(detached ? ['detached'] : [])].join(', ');
  const label =
    threads.length === 1
      ? alone(state, count, marks ? `${marks[0].toUpperCase()}${marks.slice(1)} thread` : 'Thread', newNoun(t), agent)
      : `${threads.length} threads; the first ${marks ? `is ${marks} and ` : ''}${first(state, count, newNoun(t), agent)}`;
  return (
    <button
      type="button"
      className={`marker ${state}${threads.length > 1 ? ' several' : ''}${threads.some((s) => s.key === active) ? ' open' : ''}`}
      style={{ top }}
      aria-label={drafted ? `${label}; your reply is a draft` : label}
      data-thread={t.key}
      onClick={() => onOpen(t)}
    >
      <span className="face" aria-hidden="true">
        {counted ? count : <StatusIcon state={state} />}
      </span>
      {state === 'newReply' && <span className="new-dot" aria-hidden="true" />}
      {/* The pencil wins: the draft is what the owner can act on, and the label still says "resolved" or
          "detached". Detached wins over resolved: it says why the marker is on no passage. And over all while
          the doc goes there, as it marks where the passage was. */}
      {wentTo ? (
        <span key={wentTo.n} className="badge detached-badge pulse" aria-hidden="true">
          <PassageIcon state="detached" />
        </span>
      ) : drafted ? (
        <span className="badge draft-badge" aria-hidden="true">
          <StatusIcon state="draft" />
        </span>
      ) : detached ? (
        <span className="badge detached-badge" aria-hidden="true">
          <PassageIcon state="detached" />
        </span>
      ) : (
        resolved && (
          <span className="badge resolved-badge" aria-hidden="true">
            <svg className="icon check" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </svg>
          </span>
        )
      )}
    </button>
  );
}

// On a phone, one marker per line the passages of the threads beside the doc start on.
export function Markers({
  threads,
  positions,
  active,
  lost,
  onOpen,
}: {
  threads: ShownThread[];
  positions: Map<string, Rect[]>;
  active?: string;
  lost?: Lost;
  onOpen: (t: ShownThread) => void;
}) {
  return (
    <div className="markers">
      {Array.from(markerLines(threads, positions), ([top, ts]) => (
        <Marker key={top} top={top} threads={ts} active={active} lost={lost} onOpen={onOpen} />
      ))}
    </div>
  );
}
