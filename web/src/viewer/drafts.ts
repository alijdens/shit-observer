// The owner's drafts on the page: replies being written, new
// comments not sent and the edit not saved, kept in the browser's cache through the store as they change.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Anchor } from '../api/threads';
import { NO_DRAFTS, type CommentDraft, type Drafts } from '../cache/reviewCache';
import { sameDraft, type EditDraft } from '../editor/draft';
import { hasText, type Part } from './replyParts';
import type { DraftStore } from './reviewInputs';
import type { ReplyDrafts } from './Threads';
import type { ShownThread } from './threadsModel';

// A reply box holds a draft while it has a quote or some text.
export const isReplyDraft = (parts: readonly Part[]) => parts.length > 1 || hasText(parts);

export interface PageDrafts {
  // What the page draws of them: it follows only when a draft comes or goes, or redraw is called, so that
  // typing doesn't draw the page again.
  shown: Drafts;
  // Another once the store's drafts came.
  replies: ReplyDrafts;
  comment: (id: string) => CommentDraft | undefined;
  // Keeps text as the new comment's on anchor; without text, it's no draft.
  setComment: (id: string, anchor: Anchor, text: string) => void;
  removeComment: (id: string) => void;
  // Drops the reply drafts of the threads whose ids are given.
  dropReplies: (ids: string[]) => void;
  // Draws them as they are now, as once a new comment's composer closes.
  redraw: () => void;
  // The edit draft, read once the store's drafts came.
  edit: KeptEdit;
}

export interface KeptEdit {
  loaded: boolean;
  get: () => EditDraft | undefined;
  set: (d: EditDraft | undefined) => void;
}

// The new comments of a file other than the shared doc are kept with its path, and shown only on it, as
// path gives it; the rest of the drafts are the review's whatever the file.
export function useDrafts(store: DraftStore | undefined, path?: string): PageDrafts {
  const kept = useRef<Drafts>(NO_DRAFTS);
  const [all, setShown] = useState<Drafts>(NO_DRAFTS);
  const shown = useMemo(() => {
    const comments = Object.entries(all.comments).filter(([, d]) => d.path === path);
    return comments.length === Object.keys(all.comments).length ? all : { ...all, comments: Object.fromEntries(comments) };
  }, [all, path]);
  const [loaded, setLoaded] = useState(!store);
  useEffect(() => {
    if (!store) return;
    let cancelled = false;
    store.load().then(
      (d) => {
        if (cancelled) return;
        // What was written before they came stays.
        const { replies, comments, edit = d.edit } = kept.current;
        kept.current = { replies: { ...d.replies, ...replies }, comments: { ...d.comments, ...comments }, ...(edit && { edit }) };
        setShown(kept.current);
        setLoaded(true);
      },
      (err: unknown) => {
        console.error('reading drafts failed', err);
        if (!cancelled) setLoaded(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [store]);

  const keep = useCallback(
    (next: Drafts, redraw: boolean) => {
      kept.current = next;
      store?.save(next);
      if (redraw) setShown(next);
    },
    [store],
  );

  const actions = useMemo<Omit<PageDrafts, 'shown'>>(
    () => ({
      replies: {
        get: (t: ShownThread) => (t.id === undefined ? undefined : kept.current.replies[t.id.toString()]),
        set: (t: ShownThread, parts: Part[]) => {
          if (t.id === undefined) return;
          const id = t.id.toString();
          const was = id in kept.current.replies;
          const is = isReplyDraft(parts);
          if (!was && !is) return;
          const replies = { ...kept.current.replies };
          if (is) replies[id] = parts;
          else delete replies[id];
          keep({ ...kept.current, replies }, was !== is);
        },
      },
      comment: (id) => kept.current.comments[id],
      setComment: (id, anchor, text) => {
        const was = id in kept.current.comments;
        const is = text.trim() !== '';
        if (!was && !is) return;
        const comments = { ...kept.current.comments };
        if (is) comments[id] = { anchor, text, ...(path !== undefined && { path }) };
        else delete comments[id];
        keep({ ...kept.current, comments }, false);
      },
      removeComment: (id) => {
        if (!(id in kept.current.comments)) return;
        const comments = { ...kept.current.comments };
        delete comments[id];
        keep({ ...kept.current, comments }, true);
      },
      dropReplies: (ids) => {
        const replies = { ...kept.current.replies };
        for (const id of ids) delete replies[id];
        keep({ ...kept.current, replies }, true);
      },
      redraw: () => setShown(kept.current),
      edit: {
        loaded,
        get: () => kept.current.edit,
        set: (d) => {
          if (sameDraft(d, kept.current.edit)) return;
          const next = { ...kept.current };
          if (d) next.edit = d;
          else delete next.edit;
          keep(next, false);
        },
      },
    }),
    // A new replies once they're loaded tells the cards to take theirs up.
    [keep, loaded, path],
  );
  return { ...actions, shown };
}
