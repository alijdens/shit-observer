// What the owner decides the agent hears of guests' comments with:
// the strip that says how many wait, and the preview that sends those the owner picks. A
// comment's own button is its card's (Threads.tsx).
import { useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';

import { theAgent, TheAgent } from '../agentName';
import { useAgentName } from './agentNameContext';
import { CommentMarkdown } from './CommentMarkdown';
import { areWaiting, guestComments, type WaitingThread } from './guestSends';
import { PassageQuote } from './PassageQuote';
import { CommentAuthor } from './Threads';
import { strokeSeed } from './threadsModel';

// onGone: it went while its button had the focus.
export function GuestStrip({ count, onReview, onGone }: { count: number; onReview: () => void; onGone: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const gone = useEffectEvent(onGone);
  useLayoutEffect(() => {
    const b = button.current;
    return () => {
      if (document.activeElement === b) gone();
    };
  }, []);
  return (
    <section className="guest-strip" aria-label="Guests’ comments">
      <p>
        <b>{guestComments(count)}</b> {areWaiting(count)}
      </p>
      <button ref={button} type="button" className="comment small" aria-haspopup="dialog" onClick={onReview}>
        Review and send
      </button>
    </section>
  );
}

// Holds the strip over a list of threads, the element after it. One that comes or goes with the list open scrolls the
// list, or the sheet it is in, by its height, so the rows stay where they are.
export function OverList({ children }: { children: ReactNode }) {
  const el = useRef<HTMLDivElement>(null);
  const shows = !!children;
  const had = useRef(shows);
  const height = useRef(0);
  useLayoutEffect(() => {
    const node = el.current!;
    const list = node.nextElementSibling;
    if (had.current !== shows && list) {
      const top = () => list.getBoundingClientRect().top;
      // Ahead of anything measured, which could cut the scroll short.
      node.style.height = `${height.current}px`;
      const before = top();
      node.style.removeProperty('height');
      (node.closest('.sheet') ?? list).scrollTop += top() - before;
    }
    had.current = shows;
    height.current = node.offsetHeight;
  });
  // Its height counts the strip's margin.
  return <div ref={el} style={{ display: 'flow-root' }}>{children}</div>;
}

// The setting that sends them on arrival, which only a terminal of the owner's machine changes.
const TURN_ON = 'shit config set sharing.send_guest_comments true';

// Every comment that waited as it opened, for the owner to send those they leave ticked: one that comes meanwhile is
// only told of, and one sent from elsewhere meanwhile says so, so what the owner is reading never moves. hint: whether
// it tells of the setting. A dialog, and a sheet on a phone; Escape, Back on a phone or a press outside closes it.
export function GuestPreview({ waiting, wide, hint, onSend, onClose }: { waiting: WaitingThread[]; wide: boolean; hint: boolean; onSend: (comments: bigint[]) => void; onClose: () => void }) {
  const ids = useId();
  const agent = useAgentName();
  const dialog = useRef<HTMLDialogElement>(null);
  const [listed] = useState(waiting);
  const [unticked, setUnticked] = useState<ReadonlySet<bigint>>(new Set());
  useLayoutEffect(() => {
    const d = dialog.current!;
    d.showModal();
    // Closed before it goes, which gives the focus back to what had it.
    return () => d.close();
  }, []);
  const still = new Set(waiting.flatMap((t) => t.comments.map((c) => c.id)));
  const shown = listed.flatMap((t) => t.comments.map((c) => c.id));
  const ticked = shown.filter((id) => still.has(id) && !unticked.has(id));
  const came = [...still].filter((id) => !shown.includes(id)).length;
  const tick = (id: bigint, on: boolean) =>
    setUnticked((was) => {
      const next = new Set(was);
      if (on) next.delete(id);
      else next.add(id);
      return next;
    });
  // The page's shortcuts and its clicks outside a card aren't this dialog's.
  const own = (e: SyntheticEvent) => e.stopPropagation();
  // Where the press began, as selecting the command may end outside.
  const outside = useRef(false);
  return (
    <dialog
      ref={dialog}
      className={`guest-preview${wide ? '' : ' phone'}`}
      aria-labelledby={`${ids}title`}
      aria-describedby={`${ids}intro`}
      onKeyDown={own}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onPointerDown={(e) => {
        outside.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        own(e);
        if (outside.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div className="guest-preview-body">
        <header>
          <h2 id={`${ids}title`}>{wide ? `Send guest comments to ${theAgent(agent)}` : 'Send guest comments'}</h2>
          <button type="button" className="guest-preview-close" aria-label="Close" onClick={onClose}>
            <span aria-hidden="true">×</span>
          </button>
        </header>
        <div className="guest-preview-list">
          <p id={`${ids}intro`} className="guest-preview-intro">
            {TheAgent(agent)} gets exactly these, marked as written by guests. Untick one to leave it waiting.
          </p>
          <ul className="guest-passages" aria-label="Passages">
            {listed.map(({ thread, file, comments }) => (
              <li key={thread.key}>
                {file !== undefined && <span className="list-file">{file}</span>}
                <PassageQuote quote={thread.quote} seed={strokeSeed(thread)} />
                <ul className="guest-rows" aria-label="Comments on this passage">
                  {comments.map((c) => {
                    const id = `${ids}${c.key}`;
                    const waits = still.has(c.id);
                    return (
                      <li key={c.key}>
                        <label className="guest-tick">
                          <input
                            type="checkbox"
                            aria-labelledby={`${id}author ${id}text`}
                            checked={waits && !unticked.has(c.id)}
                            disabled={!waits}
                            onChange={(e) => tick(c.id, e.target.checked)}
                          />
                          <span id={`${id}author`} className="comment-meta">
                            <CommentAuthor comment={c} />
                          </span>
                          {!waits && <span className="guest-sent">Already sent</span>}
                        </label>
                        <div id={`${id}text`} className="comment-text">
                          <CommentMarkdown text={c.text} />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
          {hint && (
            <div className="guest-hint">
              <p>
                <b>Rather not do this each time?</b> A setting sends guests’ comments to {theAgent(agent)} right away. It’s off because anyone with the link could then steer
                your agent. Turn it on where {theAgent(agent)} runs:
              </p>
              <code>{TURN_ON}</code>
            </div>
          )}
        </div>
        <footer>
          <p role="status" className="guest-came">
            {came > 0 && `${came} new ${came === 1 ? 'comment' : 'comments'} to review after these`}
          </p>
          {wide && (
            <button type="button" onClick={onClose}>
              Cancel
            </button>
          )}
          <button type="button" className="comment" disabled={ticked.length === 0} onClick={() => onSend(ticked)}>
            Send {ticked.length} {ticked.length === 1 ? 'comment' : 'comments'}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
