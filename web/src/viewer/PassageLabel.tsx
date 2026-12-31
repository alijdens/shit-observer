import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

import type { Rect } from '../frame/messages';
import { firstText } from './commentText';
import { labelPlace } from './labelPlace';
import { uncovered } from './scroll';
import { CommentAuthor, ThreadNumber } from './Threads';
import { newReplies, type ShownThread } from './threadsModel';

// On a desktop with a thread open, or a new comment being written, the start of another thread by its passage, which
// the mouse is on: over the doc, as the column keeps its cards where they are, and drawn by the page, as a comment
// never goes into the doc's frame. Only for the mouse: the thread's card or
// circle has it for the keyboard and assistive technology. passage and line, the one under the mouse, are from the
// top left corner of area.
export function PassageLabel({ thread, passage, line, area }: { thread: ShownThread; passage: Rect[]; line: Rect; area: RefObject<HTMLElement | null> }) {
  const label = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<{ top: number; left: number }>();
  useLayoutEffect(() => {
    const [el, doc] = [label.current, area.current];
    if (!el || !doc) return;
    const { top } = doc.getBoundingClientRect();
    const view = uncovered();
    const at = labelPlace(passage, line, { width: el.offsetWidth, height: el.offsetHeight }, doc.clientWidth, { top: view.top - top, bottom: view.bottom - top });
    setPlaced((p) => (p?.top === at.top && p.left === at.left ? p : at));
  }, [thread, passage, line, area]);
  const first = thread.comments[0];
  return (
    <div ref={label} className="passage-label" style={placed ?? { top: 0, left: 0, visibility: 'hidden' }} aria-hidden="true">
      <p className="comment-meta">
        {first && <CommentAuthor comment={first} />}
        {newReplies(thread) > 0 && <span className="new-badge">New</span>}
        {thread.id !== undefined && <ThreadNumber id={thread.id} />}
      </p>
      <p className="passage-label-text">{firstText(thread)}</p>
    </div>
  );
}
