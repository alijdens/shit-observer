// The owner's editor on the review's page: the editor's
// reducer (editor/editor.ts) fed what the owner does in the frame's field, the versions that arrive and the
// save's replies, and the requests its effects name sent through the review's commands, its draft kept with
// the review's drafts. The page alone sends the edit.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { RequestError } from '../api/client';
import type { EditOutcome } from '../api/edits';
import type { DocVersion } from '../api/reviews';
import { blockAt, insertionAt, insertionBack, type InsertionPoint, type PickedBlock } from '../editor/blockAt';
import { keptDraft, reopening, type EditDraft } from '../editor/draft';
import { closed, reduce, removedBase, tracked, type EditorEvent, type EditorState, type Effect, type Passage, type SaveReply } from '../editor/editor';
import { fieldOf, type ShownField } from '../editor/field';
import { opensRendered, type EditTarget } from '../editor/rendered';
import type { DocView } from '../frame/messages';
import { commandRefusal } from '../refusals';
import { alignDocs, markChanges } from './diff';
import type { KeptEdit } from './drafts';
import { mappedRange, openPlace, placeIn, type OpenPlace, type Side } from './openPlace';
import type { ReviewCommands } from './reviewInputs';

// Asks the page to open the block at a source offset of the latest version for editing, as the pencil or a
// phone's tap does; each new object asks once.
export interface EditAt {
  offset: number;
}

// What the strip says of a save refused as a conflict, over the passage as it is now and the owner's text.
export const PASSAGE_CHANGED = 'This passage changed since you opened it, so your edit wasn’t saved.';

// A conflict thread the owner settles by hand from its card: the passage as they started it, their text,
// and the passage as it is now in the latest version, which Keep mine and Merge by hand save over.
export interface ConflictOpen {
  thread: bigint;
  started: string;
  mine: string;
  current: Passage;
}

export type Settle = 'keepMine' | 'takeTheirs' | 'mergeByHand';

// The conflict being settled by hand in a thread's card: the texts it holds, which a settling edit that
// conflicted again replaced, and the field's text while merging.
export interface Settling {
  thread: bigint;
  started: string;
  mine: string;
  current: Passage;
  merging?: string;
  // A settling edit conflicted again.
  again?: boolean;
}
const NEWER = 'shit answered in a way this app doesn’t know: reload the page to get the newer app.';

export interface DocEditorOptions {
  // The latest version.
  doc: DocVersion;
  view: DocView;
  // The page takes edits: the review's instance does, and the doc shown is the latest, rendered.
  on: boolean;
  commands?: ReviewCommands;
  // The review ended read-only, for how a refusal reads.
  ended: boolean;
  // Fetches a version, set while versions can be fetched.
  getVersion?: (n: bigint) => Promise<DocVersion>;
  // The edit draft kept in the browser, which opens again once the page takes edits, and keeps the
  // editor's from then on.
  kept?: KeptEdit;
}

// That the kept edit couldn't be opened again.
export type EditNotice = { kind: 'unopened' };

export interface DocEditor {
  // The field the frame shows, if any.
  field?: ShownField;
  onDraft: (text: string) => void;
  onSave: (text: string) => void;
  onCancel: () => void;
  onEscape: () => void;
  // Whether another block may open: not while a save is under way.
  opens: boolean;
  // Another block was asked for over an edit with unsaved changes, and waits for what the owner does with
  // them, or for the save they chose.
  asking?: 'choice' | 'saving';
  onContinue: () => void;
  onDiscard: () => void;
  onAccept: () => void;
  // The question closed without a choice: the other block doesn't open.
  onDismiss: () => void;
  // Asks for the field to show in view, with the focus; each new object asks once.
  show?: object;
  // Asks for the field's draft as it is now, before another block opens over it; each new object asks once.
  flush?: object;
  // It came, with onDraft if it changed, but not a text too long for a doc.
  onFlushed: (long: boolean) => void;
  open: (offset: number) => void;
  // Opens an empty field for new text before or after the top-level block holding offset of the latest
  // version, as the margin's "+" and a phone's Add after do (insertionAt).
  add: (offset: number, side: 'before' | 'after') => void;
  // What a toast says of the kept edit, while it shows, and a tap on it, which tries opening it again.
  notice?: EditNotice;
  onNotice: () => void;
  dismissNotice: () => void;
  // The conflict thread the last save went to, which the page shows.
  sentTo?: bigint;
  // Keep mine and Take theirs on the field of a conflict refused to settle by hand.
  onKeepMine: () => void;
  onTakeTheirs: () => void;
  // A conflict thread settled by hand from its card, called only while canSettle: it's false while a field
  // is open in the doc or a kept edit waits to open, or a save is under way. Merge by hand's field types with onDraft, saves with onSave and goes with
  // onCancel.
  settle: (c: ConflictOpen, how: Settle) => void;
  canSettle: boolean;
  settling?: Settling;
}

// Where the tracked passage is in newer, and whether newer changed it, given older, the content of its
// version.
export function versionEvent(at: Passage, older: string, newer: DocVersion): Extract<EditorEvent, { type: 'version' }> {
  const edits = alignDocs(older, newer.content);
  const { start, end } = mappedRange(edits, at.range, newer.content);
  const touched = edits.some((e) => e.from < at.range.end && at.range.start < e.to);
  return { type: 'version', passage: { version: newer.number, range: { start, end }, text: newer.content.slice(start, end) }, touched };
}

// The reason a save was refused, other than as a conflict.
export function refusal(err: unknown, ended: boolean): string {
  if (err instanceof RequestError) return commandRefusal(err, ended, 'The review');
  console.error('saving an edit failed', err);
  return 'It couldn’t be sent from this browser.';
}

interface Instance {
  commands?: ReviewCommands;
  ended: boolean;
  getVersion?: (n: bigint) => Promise<DocVersion>;
  // The latest version, when the reply comes.
  doc: () => DocVersion;
}

// The save's reply, with the content of the version a conflict's passage was read from.
interface Replied {
  reply: SaveReply;
  content?: [bigint, string];
}

// The reducer's reply for the instance's outcome: a conflict's passage is read from its version, the
// latest or fetched.
async function replyOf(outcome: EditOutcome, to: Instance): Promise<Replied> {
  switch (outcome.kind) {
    case 'saved':
      return { reply: { kind: 'saved', version: outcome.version } };
    case 'sentToAgent':
      return { reply: { kind: 'sentToAgent', thread: outcome.thread } };
    case 'newer':
      return { reply: { kind: 'refused', reason: NEWER } };
    case 'conflict': {
      const doc = to.doc();
      try {
        const content = outcome.version === doc.number ? doc.content : to.getVersion ? (await to.getVersion(outcome.version)).content : undefined;
        if (content === undefined) return { reply: { kind: 'refused', reason: PASSAGE_CHANGED } };
        const { start, end } = outcome.range;
        const current = { version: outcome.version, range: outcome.range, text: content.slice(start, end) };
        return { reply: { kind: 'conflict', current }, content: [outcome.version, content] };
      } catch (err) {
        console.error('fetching the version an edit conflicted with failed', err);
        return { reply: { kind: 'refused', reason: PASSAGE_CHANGED } };
      }
    }
  }
}

// Sends the request effect names, resolving with the save's reply for an edit.
function sent(effect: Effect, to: Instance): Promise<Replied> | undefined {
  if (effect.kind === 'resolve') {
    to.commands?.resolve?.(effect.thread).catch((err: unknown) => console.error('resolving the conflict thread failed', err));
    return undefined;
  }
  if (!to.commands?.editDoc) return Promise.resolve({ reply: { kind: 'refused', reason: 'This review doesn’t take edits.' } });
  return to.commands.editDoc(effect.edit).then(
    (outcome) => replyOf(outcome, to),
    (err: unknown): Replied => ({ reply: { kind: 'refused', reason: refusal(err, to.ended) } }),
  );
}

// How long a notice shows.
export const NOTICE_MS = 4000;

// The editor as the page keeps it.
export interface EditorPage {
  editor: EditorState;
  // Closed with Escape, its text kept until its block opens again, or the owner lets another take its place.
  hidden: boolean;
  // The page opened the field from its kept draft, and the owner hasn't closed it since.
  reopened: boolean;
  // The contents of the versions the tracked passage may be mapped from, by number: the latest taken, the
  // one its field opened on, and one a conflict's passage was read from.
  contents: ReadonlyMap<bigint, string>;
  // The view the doc is shown in, and whether the field open is edited as it reads there.
  view: DocView;
  rendered: boolean;
  // How many fields opened, which tells one from the next.
  fields: number;
  // The block the owner asked for over an edit, and how far it is: its field's last words being read, the
  // choice to make about its unsaved changes, the save under way after which the block opens, or that save
  // with the block given up on.
  asked?: { place: OpenPlace; step: 'reading' | 'choice' | 'saving' | 'given up' };
  // The last ask for the field's draft as it is now.
  flush?: object;
  // The last ask for the field to show in view.
  show?: object;
}

export function editorPage(doc: DocVersion, view: DocView = 'rendered'): EditorPage {
  return { editor: closed, hidden: false, reopened: false, contents: new Map([[doc.number, doc.content]]), view, rendered: false, fields: 0 };
}

// Whether the field of e is edited as the doc reads, in view: a block or new text that opens rendered, on
// the text it opened on and its draft. Never a conflict's field.
function opensRenderedIn(e: EditorState, contents: EditorPage['contents'], view: DocView): boolean {
  if (view !== 'rendered' || !('base' in e) || (!e.block && !e.around)) return false;
  const content = contents.get(e.base.version);
  const target: EditTarget = e.around ? { kind: 'new text', marker: e.around.marker } : { kind: e.block!, range: e.base.range };
  return content !== undefined && opensRendered(content, target, e.draft);
}

// p shown in view. Which editor the field is in is decided again only as the view changes: what the agent
// or the owner changes meanwhile doesn't swap it under the owner's caret.
export function viewed(p: EditorPage, view: DocView): EditorPage {
  return p.view === view ? p : { ...p, view, rendered: opensRenderedIn(p.editor, p.contents, view) };
}

// Whether a conflict thread can be settled from its card: none is being saved, and no field shows in the
// doc but one put away with Escape that holds no draft.
export function settleable(p: EditorPage): boolean {
  const e = p.editor;
  if (e.kind === 'saving' || e.kind === 'saved') return false;
  return e.kind === 'closed' || e.kind === 'sentToAgent' || (p.hidden && !keptDraft(e)) || (e.kind === 'conflict' && e.thread !== undefined);
}

export function stepped(p: EditorPage, event: EditorEvent): { page: EditorPage; effect?: Effect } {
  const step = reduce(p.editor, event);
  const open = step.state.kind !== 'closed' && step.state.kind !== 'sentToAgent';
  // Only a kept draft's field opens with a text of its own.
  const reopened = open && (p.reopened || (event.type === 'open' && event.draft !== undefined));
  // Decided as the field opens; a conflict to settle by hand is its source, beside the passage as it is now.
  const opening = event.type === 'open' && step.state.kind === 'editing' && !tracked(p.editor);
  const rendered = opening ? opensRenderedIn(step.state, p.contents, p.view) : p.rendered && step.state.kind !== 'conflict';
  return { page: { ...p, editor: step.state, hidden: p.hidden && open, reopened, rendered, fields: opening ? p.fields + 1 : p.fields }, effect: step.effect };
}

// p with its draft's field showing, in view, and no other block waiting to open.
export function continued(p: EditorPage): EditorPage {
  return { ...p, asked: undefined, hidden: false, reopened: false, show: {} };
}

// p, whose edit is over, with the block asked for open where it is in doc, the latest version.
function openedAsked(p: EditorPage, place: OpenPlace, doc: DocVersion): EditorPage {
  const page = { ...p, asked: undefined, contents: new Map(p.contents).set(doc.number, doc.content) };
  const block = placeIn(place, doc.content);
  return block ? stepped(page, { type: 'open', block, version: doc.number }).page : page;
}

// p, its field's draft as it is now: the question about its unsaved changes, or without any, the block asked
// for in its place. A text too long to keep or save stays in its field, which says so.
export function flushed(p: EditorPage, long: boolean, doc: DocVersion): EditorPage {
  if (p.asked?.step !== 'reading' || p.editor.kind === 'saving' || p.editor.kind === 'saved') return p;
  if (long) return continued(p);
  return keptDraft(p.editor) ? { ...p, asked: { ...p.asked, step: 'choice' } } : discarded(p, doc);
}

export function discarded(p: EditorPage, doc: DocVersion): EditorPage {
  const { page } = stepped({ ...p, asked: undefined }, { type: 'cancel' });
  return p.asked ? openedAsked(page, p.asked.place, doc) : page;
}

// p once the save the owner chose for the unsaved changes is over, doc being the latest version: the block
// asked for opens when they were saved or sent to the agent; on any other outcome their field shows with it.
export function afterSave(p: EditorPage, doc: DocVersion): EditorPage {
  const { kind } = p.editor;
  if (!p.asked || p.asked.step === 'reading' || p.asked.step === 'choice' || kind === 'saving' || kind === 'saved') return p;
  if (kind !== 'closed' && kind !== 'sentToAgent') return continued(p);
  return p.asked.step === 'saving' ? openedAsked(p, p.asked.place, doc) : { ...p, asked: undefined };
}

// Whether block, picked in the latest version, is the one the edit e is of, or in it: a passage changed
// since may be several.
function ownBlock(e: EditorState, block: PickedBlock | InsertionPoint): boolean {
  const at = tracked(e)?.range;
  if (!at) return false;
  if ('kind' in block) return at.start < at.end && at.start <= block.range.start && block.range.end <= at.end;
  // A new item of a list and new text after the list may go at the same point.
  const around = e.kind === 'conflict' ? e.opened?.around : 'around' in e ? e.around : undefined;
  return at.start === at.end && at.start === block.insertAt && around?.marker === block.marker;
}

// The event of doc putting back the block of e's removed passage as the field opened on it, if it does. Only
// the same text counts: mapped from that far back, a change to the block beside it reads as what replaced it.
function putBack(e: EditorState, contents: EditorPage['contents'], doc: DocVersion): EditorEvent | undefined {
  const base = removedBase(e);
  const content = base && contents.get(base.version);
  if (!base || content === undefined) return undefined;
  const event = versionEvent(base, content, doc);
  return event.passage.text === base.text ? event : undefined;
}

// p following doc, the latest version: the tracked passage mapped into it before the frame lays the field
// out in it, and the contents it may be mapped from next. p itself when nothing changed.
export function followed(p: EditorPage, doc: DocVersion): EditorPage {
  return afterSave(mappedInto(p, doc), doc);
}

function mappedInto(p: EditorPage, doc: DocVersion): EditorPage {
  let page = p;
  const at = tracked(p.editor);
  if (at && at.version < doc.number) {
    const older = p.contents.get(at.version);
    const event = putBack(p.editor, p.contents, doc) ?? (older === undefined ? undefined : versionEvent(at, older, doc));
    if (event) page = stepped(page, event).page;
  }
  const e = page.editor;
  const keep = [tracked(e)?.version, 'base' in e ? e.base.version : undefined];
  const stale = [...page.contents.keys()].some((n) => n !== doc.number && !keep.includes(n));
  if (page === p && p.contents.get(doc.number) === doc.content && !stale) return p;
  const contents = new Map([...page.contents].filter(([n]) => keep.includes(n))).set(doc.number, doc.content);
  return { ...page, contents };
}

// The content of the version d was made on, when doc, the latest, has it or the page can fetch it.
function baseContent(d: EditDraft, doc: DocVersion, getVersion?: (n: bigint) => Promise<DocVersion>): Promise<string> | undefined {
  if (d.baseVersion === doc.number) return Promise.resolve(doc.content);
  // The cache's doc may be older than the draft, made in another tab: the page waits for the latest.
  if (d.baseVersion > doc.number) return undefined;
  // The cache keeps only the version last shown.
  return getVersion?.(d.baseVersion).then((v) => v.content);
}

export function useDocEditor({ doc, view, on, commands, ended, getVersion, kept }: DocEditorOptions): DocEditor {
  const [state, setPage] = useState<EditorPage>(() => editorPage(doc, view));
  const page = viewed(followed(state, doc), view);
  if (page !== state) setPage(page);
  // The page the next event steps from, which a reply that lands between renders must see.
  const current = useRef(page);
  const latest = useRef({ doc, commands, ended, getVersion, kept });
  useLayoutEffect(() => {
    current.current = page;
    latest.current = { doc, commands, ended, getVersion, kept };
  });
  // Another object for each, so a notice said again shows as long as the first.
  const [notice, setNotice] = useState<EditNotice>();
  // Whether the kept draft was read and opened again, or there was none: until then the editor's draft
  // isn't kept, so it can't overwrite the one kept.
  const [restored, setRestored] = useState(!kept);
  const restoredNow = useRef(restored);

  const put = useCallback((p: EditorPage) => {
    current.current = p;
    setPage(p);
    if (restoredNow.current) latest.current.kept?.set(keptDraft(p.editor));
  }, []);
  const dispatch = useCallback(
    function dispatch(event: EditorEvent, content?: [bigint, string]) {
      const p = current.current;
      const { page: next, effect } = stepped(content ? { ...p, contents: new Map(p.contents).set(...content) } : p, event);
      put(afterSave(next, latest.current.doc));
      if (!effect) return;
      const { commands: c, ended: e, getVersion: get } = latest.current;
      sent(effect, { commands: c, ended: e, getVersion: get, doc: () => latest.current.doc })?.then(({ reply, content }) =>
        dispatch({ type: 'reply', reply }, content),
      );
    },
    [put],
  );

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(undefined), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);

  // Opens the kept draft's field again on its base version, which followed maps into the latest, once the
  // page takes edits; or, with none, lets the editor keep its own.
  const loaded = kept?.loaded ?? true;
  // The drafts aren't read yet, or the kept one isn't open yet, as while its version is fetched: no other
  // field opens meanwhile, whose draft would take its place.
  const pending = !restored && (!loaded || kept?.get() !== undefined);
  // Whether fetching its version failed, and how many times the owner tried again.
  const failed = useRef(false);
  const [retries, setRetries] = useState(0);
  useEffect(() => {
    if (restored || !loaded) return;
    const restore = () => {
      restoredNow.current = true;
      setRestored(true);
    };
    const d = latest.current.kept?.get();
    if (!d) return restore();
    if (!on) return;
    let cancelled = false;
    failed.current = false;
    baseContent(d, doc, getVersion)?.then(
      (content) => {
        if (cancelled) return;
        restore();
        dispatch(reopening(d, content), [d.baseVersion, content]);
      },
      (err: unknown) => {
        console.error('fetching the version an edit draft was made on failed', err);
        if (cancelled) return;
        failed.current = true;
        setNotice({ kind: 'unopened' });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [restored, loaded, on, doc, getVersion, dispatch, retries]);
  const retry = () => {
    if (!failed.current) return;
    failed.current = false;
    setRetries((n) => n + 1);
  };

  // The passage as the owner last saw it over their text, of a conflict to settle by hand put away or asked
  // about.
  const seen = useRef<string>(undefined);
  const passageNow = (e: EditorState) => (e.kind === 'conflict' ? e.current.text : undefined);

  // Opens the block at offset of the latest version, or an empty field on that side of it.
  const openOn = (offset: number, side?: Side) => {
    if (pending) {
      retry();
      return;
    }
    const p = current.current;
    const e = p.editor;
    if ((p.asked && p.asked.step !== 'reading') || e.kind === 'saving' || e.kind === 'saved') return;
    const block = side ? insertionAt(doc.content, offset, side) : blockAt(doc.content, offset);
    const at = tracked(e);
    // A conflict being settled from its thread's card gives way: the thread keeps its texts.
    const settlingThread = e.kind === 'conflict' && e.thread !== undefined;
    if (!settlingThread && ownBlock(e, block)) {
      if (p.hidden) put({ ...p, hidden: false });
      return;
    }
    // One field at a time: unsaved changes go only as the owner says.
    if (at && !settlingThread) {
      const place = openPlace(doc.content, offset, side, at.range);
      if (!p.hidden) {
        // The press may come before the words typed right before it.
        seen.current = passageNow(e);
        return put({ ...p, asked: { place, step: 'reading' }, flush: {} });
      }
      if (keptDraft(e)) return put({ ...p, asked: { place, step: 'choice' } });
    }
    if (at) dispatch({ type: 'cancel' });
    dispatch({ type: 'open', block, version: doc.number });
  };

  const s = page.editor;
  const byHand = s.kind === 'conflict' && s.thread === undefined ? s : undefined;
  const started = byHand?.started;
  const nowText = byHand?.current.text;
  const marked = useMemo(() => (started === undefined || nowText === undefined ? undefined : markChanges(started, nowText)), [started, nowText]);
  let field = on && !page.hidden ? fieldOf(s) : undefined;
  if (field && page.rendered) field = { ...field, rendered: true };
  // Refused as a conflict with no thread: the field stays, with the owner's text, and the passage as it is
  // now above it, marked with the changes since they started.
  if (on && !page.hidden && byHand && marked && byHand.current.version === doc.number) {
    field = {
      range: byHand.current.range,
      text: byHand.current.text,
      draft: byHand.merging ?? byHand.mine,
      state: 'refused',
      reason: PASSAGE_CHANGED,
      conflict: { version: Number(byHand.current.version), now: marked, mine: byHand.mine },
    };
    // Named as the block it came from: it isn't new text.
    if (byHand.opened?.block) field.block = byHand.opened.block;
  }
  if (field) field = { ...field, key: page.fields };
  if (field && page.reopened) field = { ...field, unfocused: true };
  // Typing in a conflict's field is merging by hand.
  const typed = (text: string) => {
    const e = current.current.editor;
    if (e.kind === 'conflict' && e.merging === undefined) dispatch({ type: 'mergeByHand' });
    dispatch({ type: 'type', text });
  };

  const saveText = (text: string) => {
    typed(text);
    const e = current.current.editor;
    // A removed passage's field saves as new text where the passage was.
    if ((e.kind === 'editing' || e.kind === 'refused') && e.removed && e.now.version === doc.number) {
      dispatch({ type: 'saveAsNew', at: insertionBack(doc.content, e.now.range.start, e.block === 'list item'), version: doc.number });
    } else dispatch({ type: 'save' });
  };
  const accept = () => {
    const { asked, editor: e } = current.current;
    if (asked?.step !== 'choice') return;
    // The passage changed again where the owner couldn't see it: they settle it with that in sight.
    if (e.kind === 'conflict' && passageNow(e) !== seen.current) return put(continued(current.current));
    if (e.kind === 'conflict') saveText(e.merging ?? e.mine);
    else if ('draft' in e) saveText(e.draft);
    put(afterSave({ ...current.current, asked: { ...asked, step: 'saving' } }, doc));
  };

  const step = on ? page.asked?.step : undefined;
  return {
    field,
    opens: on && s.kind !== 'saving' && s.kind !== 'saved',
    asking: step === 'choice' || step === 'saving' ? step : undefined,
    flush: page.flush,
    onFlushed: (long) => put(flushed(current.current, long, doc)),
    onContinue: () => put(continued(current.current)),
    onDiscard: () => put(discarded(current.current, doc)),
    onAccept: accept,
    onDismiss: () => {
      const p = current.current;
      if (p.asked) put({ ...p, asked: p.asked.step === 'choice' ? undefined : { ...p.asked, step: 'given up' } });
    },
    show: page.show,
    onDraft: typed,
    onSave: saveText,
    onCancel: () => dispatch({ type: 'cancel' }),
    onKeepMine: () => dispatch({ type: 'keepMine' }),
    onTakeTheirs: () => dispatch({ type: 'takeTheirs' }),
    settle: (c, how) => {
      const p = current.current;
      const e = p.editor;
      if (e.kind !== 'conflict' || e.thread !== c.thread) {
        if (!on || !settleable(p)) return;
        if (e.kind === 'conflict' || (tracked(e) && p.hidden)) dispatch({ type: 'cancel' });
        dispatch({ type: 'openConflict', ...c });
      }
      dispatch({ type: how });
    },
    canSettle: on && !pending && settleable(page),
    settling:
      s.kind === 'conflict' && s.thread !== undefined
        ? { thread: s.thread, started: s.started, mine: s.mine, current: s.current, merging: s.merging, again: s.again }
        : undefined,
    // As the comment composer does: the field closes and its text stays.
    onEscape: () => {
      const p = current.current;
      if (p.editor.kind === 'saving' || !tracked(p.editor)) return;
      seen.current = passageNow(p.editor);
      put({ ...p, hidden: true, reopened: false });
    },
    open: (offset) => {
      if (on) openOn(offset);
    },
    add: (offset, side) => {
      if (on) openOn(offset, side);
    },
    notice,
    onNotice: () => {
      setNotice(undefined);
      retry();
    },
    dismissNotice: () => setNotice(undefined),
    sentTo: s.kind === 'sentToAgent' ? s.thread : undefined,
  };
}
