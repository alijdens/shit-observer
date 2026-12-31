import type { LostPassage } from './lost';
import type { ThreadState } from './threadsModel';

// The icon of a thread's state, the one a phone's marker shows and a desktop card's status line starts with.
// The state has none while there's nothing in flight. The draft's pencil also marks a reply draft.
export function StatusIcon({ state }: { state: ThreadState }) {
  switch (state) {
    case 'sending':
      return (
        <svg className="icon send" viewBox="0 0 24 24" aria-hidden="true">
          <path className="arrow" d="M12 19V5M6 11l6-6 6 6" />
        </svg>
      );
    case 'waiting':
      return (
        <svg className="icon hourglass" viewBox="0 0 24 24" aria-hidden="true">
          <g className="glass">
            <path d="M5 3h14M5 21h14M7 3.5c0 4.5 3.6 6.1 3.6 8.5s-3.6 4-3.6 8.5M17 3.5c0 4.5-3.6 6.1-3.6 8.5s3.6 4 3.6 8.5" />
            <path className="sand top" d="M9 5h6c0 3-2.4 4.8-3 6.6-.6-1.8-3-3.6-3-6.6z" />
            <path className="sand bottom" d="M15 19H9c0-3 2.4-4.8 3-6.6.6 1.8 3 3.6 3 6.6z" />
          </g>
        </svg>
      );
    // Drawn down and left of the view box's centre: the nib's weight is up and to the right.
    case 'agentOnIt':
      return (
        <svg className="icon pen" viewBox="0 0 24 24" aria-hidden="true">
          <path className="line" d="M2.5 22h11" pathLength="1" />
          <g className="nib">
            <path d="M13.5 4.5l3 3-9 9-4 1 1-4z" />
          </g>
        </svg>
      );
    // The owner's draft: a pencil, still, apart from the agent's pen at work.
    case 'draft':
      return (
        <svg className="icon pencil" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M5 19l1-4L16 5l3 3L9 18z" />
          <path d="M14 7l3 3" />
        </svg>
      );
    default:
      return null;
  }
}

// What happened to a thread's passage: changed (edited or rewritten) is the not-equal sign, detached a broken
// link, which a phone's marker badge shows too. pulses: once, as it mounts.
export function PassageIcon({ state, pulses }: { state: 'changed' | 'detached'; pulses?: boolean }) {
  return state === 'changed' ? (
    <svg className="icon not-equal" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 9h14M5 15h14M16 5L8 19" />
    </svg>
  ) : (
    <svg className={`icon broken-link${pulses ? ' pulse' : ''}`} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M13 7.5l2-2a3.5 3.5 0 0 1 5 5l-2 2M11 16.5l-2 2a3.5 3.5 0 0 1-5-5l2-2M8 3v3M3 8h3M16 21v-3M21 16h-3" />
    </svg>
  );
}

// Going to a thread's passage: a target, or the broken link for one gone from the doc (lost), which pulses each
// time lost.pulse changes.
export function GoToIcon({ lost }: { lost?: LostPassage }) {
  if (lost) return <PassageIcon key={lost.pulse} state="detached" pulses={lost.pulse !== undefined} />;
  return (
    <svg className="icon go-to" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="6" />
      <path d="M12 2.5v5M12 16.5v5M2.5 12h5M16.5 12h5" />
    </svg>
  );
}

// Going to a thread's reply box: an arrow turning back.
export function ReplyIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 6 6v4" />
    </svg>
  );
}

// Adding new text between two blocks.
export function PlusIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 4v16M4 12h16" />
    </svg>
  );
}

// Going to a thread's new replies further down: an arrow down.
export function DownIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 4v16M6 14l6 6 6-6" />
    </svg>
  );
}

// Sharing the review: two people, filled in once it is shared, so that the two tell apart without their words.
export function PeopleIcon({ shared }: { shared: boolean }) {
  return (
    <svg className={`icon people${shared ? ' shared' : ''}`} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M16 11.2a3.6 3.6 0 0 0 0-7M18 14.6c2.2.8 3.6 2.7 3.6 5.4" />
      <circle cx="9" cy="7.7" r="3.7" />
      <path className="body" d="M2.4 20c0-3.6 2.6-6 6.6-6s6.6 2.4 6.6 6z" />
    </svg>
  );
}

// The system's share sheet: an arrow up out of a box.
export function ShareSheetIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 15V3.5M7.5 8 12 3.5 16.5 8M8 11H5v9.5h14V11h-3" />
    </svg>
  );
}

// Going to a thread's first comment: an arrow up to a line.
export function FirstIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 4h14M12 21V9M6 14l6-6 6 6" />
    </svg>
  );
}
