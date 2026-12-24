// The owner's editor as a reducer: the page feeds it what
// the owner does, the save's replies and the versions that arrive, and sends the request an effect names.
// The cases live here, so the UI only wires them. Versions and threads are the API's bigints, and an
// edit's fields are the API's, but the reply union is the reducer's own: the page maps the API's onto it.
import { aroundText, type Around, type BlockKind, type InsertionPoint, type PickedBlock, type SourceRange } from './blockAt';

// A passage of one version of the doc.
export interface Passage {
  version: bigint;
  range: SourceRange;
  text: string;
}

export interface Edit {
  baseVersion: bigint;
  range: SourceRange;
  oldText: string;
  newText: string;
  // The conflict thread the edit settles.
  resolves?: bigint;
}

export type Effect = { kind: 'edit'; edit: Edit } | { kind: 'resolve'; thread: bigint };

// An open text field.
export interface Field {
  // What the strip names; none for new text or a conflict's.
  block?: BlockKind;
  // The passage as the field opened on it: the edit is made against it, whatever came since, and the
  // instance merges.
  base: Passage;
  // Where the passage is in the latest version, which the page shows the field at.
  now: Passage;
  draft: string;
  // A version since base rewrote the passage.
  changed: boolean;
  // What new text goes between, from the block picker.
  around?: Around;
  resolves?: bigint;
  // A version since base deleted the passage: the field shows where it was, and saves only as new text
  // there.
  removed?: boolean;
}

// What a field was opened on, kept by a conflict refused to settle by hand so its text stays a draft on
// the same base.
export interface Opened {
  block?: BlockKind;
  base: Passage;
  around?: Around;
  // New text's text as saved, which what is written around it depends on.
  draft?: string;
}

export interface Conflict {
  // None when the conflict came back to settle by hand without a thread (the agent doesn't merge them).
  thread?: bigint;
  // The passage as the owner started, which shows what changed since.
  started: string;
  // The owner's text.
  mine: string;
  current: Passage;
  // The field's text while merging by hand.
  merging?: string;
  // A settling edit conflicted again: the passage changed since the owner last saw it.
  again?: boolean;
  // The field the conflict came from, when it came from one rather than a thread.
  opened?: Opened;
}

export type EditorState =
  | { kind: 'closed' }
  | ({ kind: 'editing' } & Field)
  // The versions that arrived while saving: one may be the save's own, which the reply tells.
  | ({ kind: 'saving'; arrived: { version: bigint; touched: boolean }[] } & Field)
  // Kept showing the saved text until the page shows the version the save made, so it doesn't flash back.
  | ({ kind: 'saved'; version: bigint } & Field)
  | ({ kind: 'conflict' } & Conflict)
  // The conflict thread holds the owner's text, and the agent merges it.
  | { kind: 'sentToAgent'; thread: bigint }
  | ({ kind: 'refused'; reason: string } & Field);

export type SaveReply =
  | { kind: 'saved'; version: bigint }
  | { kind: 'sentToAgent'; thread: bigint }
  // Refused as a conflict, to settle by hand: the passage as it is now.
  | { kind: 'conflict'; current: Passage }
  | { kind: 'refused'; reason: string };

export type EditorEvent =
  | { type: 'open'; block: PickedBlock | InsertionPoint; version: bigint; draft?: string }
  | { type: 'openConflict'; thread: bigint; started: string; mine: string; current: Passage }
  | { type: 'type'; text: string }
  | { type: 'save' }
  // Saves a removed passage's field as new text at the point new text goes where the passage was, in
  // version.
  | { type: 'saveAsNew'; at: InsertionPoint; version: bigint }
  | { type: 'reply'; reply: SaveReply }
  // A version arrived: passage is the tracked one (see tracked) as the page mapped it into the version, and
  // touched says whether the version changed it.
  | { type: 'version'; passage: Passage; touched: boolean }
  | { type: 'cancel' }
  | { type: 'keepMine' }
  | { type: 'takeTheirs' }
  | { type: 'mergeByHand' };

export interface Step {
  state: EditorState;
  effect?: Effect;
}

export const closed: EditorState = { kind: 'closed' };

// The passage the page maps into each version that arrives, for the version event. It may be behind the
// version the page shows, as a conflict reply's passage is when versions came while saving: the page then
// maps it into that version and sends the version event again.
export function tracked(state: EditorState): Passage | undefined {
  switch (state.kind) {
    case 'editing':
    case 'saving':
    case 'saved':
    case 'refused':
      return state.now;
    case 'conflict':
      return state.current;
    default:
      return undefined;
  }
}

// The passage the field opened on, while the tracked one is removed: a version that arrives may put it back.
export function removedBase(state: EditorState): Passage | undefined {
  const at = tracked(state);
  return at && 'base' in state && removedFrom(state.base, at) ? state.base : undefined;
}

function field(s: Field): Field {
  return {
    block: s.block,
    base: s.base,
    now: s.now,
    draft: s.draft,
    changed: s.changed,
    around: s.around,
    resolves: s.resolves,
    ...(s.removed && { removed: true }),
  };
}

// Whether passage, where base is in a later version, holds nothing of a base that held something.
function removedFrom(base: Passage, passage: Passage): boolean {
  return base.text.trim() !== '' && passage.text.trim() === '';
}

function opened(block: PickedBlock | InsertionPoint, version: bigint, draft?: string): Field {
  if ('kind' in block) {
    const base = { version, range: block.range, text: block.text };
    return { block: block.kind, base, now: base, draft: draft ?? base.text, changed: false };
  }
  const { insertAt, ...around } = block;
  const base = { version, range: { start: insertAt, end: insertAt }, text: '' };
  return { block: undefined, base, now: base, draft: draft ?? around.marker ?? '', changed: false, around };
}

// Whether a field's text changes nothing: it's the passage's, or a new list item's marker alone.
export function unchanged(text: string, base: Passage, around?: Around): boolean {
  return text === base.text || (around?.marker !== undefined && text.trim() === around.marker.trim());
}

// The passage an edit of draft replaces: the field's, or past new list items, over the items they renumber.
export function edited(base: Passage, around: Around | undefined, draft: string): Passage {
  const r = around && aroundText(around, draft).renumber;
  return r ? { version: base.version, range: { start: base.range.start, end: base.range.start + r.old.length }, text: r.old } : base;
}

// What saving draft writes in place of the passage edited.
export function written(draft: string, around?: Around): string {
  if (!around) return draft;
  const a = aroundText(around, draft);
  return a.before + draft + a.after + (a.renumber?.new ?? '');
}

const newText = (f: Field) => written(f.draft, f.around);

// A draft that changes nothing saves nothing, but still settles the conflict it came from.
function save(f: Field): Step {
  if (unchanged(f.draft, f.base, f.around)) {
    return f.resolves === undefined ? { state: closed } : { state: closed, effect: { kind: 'resolve', thread: f.resolves } };
  }
  const old = edited(f.base, f.around, f.draft);
  const edit: Edit = { baseVersion: old.version, range: old.range, oldText: old.text, newText: newText(f) };
  if (f.resolves !== undefined) edit.resolves = f.resolves;
  return { state: { kind: 'saving', arrived: [], ...field(f) }, effect: { kind: 'edit', edit } };
}

// Settling a conflict by hand saves on the passage as it is now.
function settle(c: Conflict, text: string): Step {
  return save({ base: c.current, now: c.current, draft: text, changed: false, resolves: c.thread });
}

function replied(s: Extract<EditorState, { kind: 'saving' }>, reply: SaveReply): EditorState {
  switch (reply.kind) {
    case 'saved':
      return s.arrived.some((a) => a.version >= reply.version) ? closed : { kind: 'saved', version: reply.version, ...field(s) };
    case 'sentToAgent':
      return { kind: 'sentToAgent', thread: reply.thread };
    case 'conflict': {
      const c: Conflict = { thread: s.resolves, started: edited(s.base, s.around, s.draft).text, mine: newText(s), current: reply.current };
      if (s.resolves !== undefined) c.again = true;
      else c.opened = { block: s.block, base: s.base, around: s.around, ...(s.around && { draft: s.draft }) };
      return { kind: 'conflict', ...c };
    }
    case 'refused':
      // Nothing was written, so every version that arrived meanwhile was another's.
      return {
        kind: 'refused',
        reason: reply.reason,
        ...field(s),
        changed: s.changed || s.arrived.some((a) => a.touched),
        ...(removedFrom(s.base, s.now) && { removed: true }),
      };
  }
}

function arrived(state: EditorState, passage: Passage, touched: boolean): EditorState {
  switch (state.kind) {
    case 'editing':
    case 'refused': {
      const next = { ...state, now: passage, changed: state.changed || touched };
      if (removedFrom(state.base, passage)) next.removed = true;
      else delete next.removed;
      return next;
    }
    case 'saving':
      // Whether the version is the save's own is known only from the reply.
      return { ...state, now: passage, arrived: [...state.arrived, { version: passage.version, touched }] };
    case 'saved':
      return passage.version >= state.version ? closed : { ...state, now: passage };
    case 'conflict':
      return { ...state, current: passage };
    default:
      return state;
  }
}

export function reduce(state: EditorState, event: EditorEvent): Step {
  switch (event.type) {
    case 'open':
      if (state.kind !== 'closed' && state.kind !== 'sentToAgent') return { state };
      return { state: { kind: 'editing', ...opened(event.block, event.version, event.draft) } };
    case 'openConflict':
      if (state.kind !== 'closed' && state.kind !== 'sentToAgent') return { state };
      return { state: { kind: 'conflict', thread: event.thread, started: event.started, mine: event.mine, current: event.current } };
    case 'type':
      if (state.kind === 'editing') return { state: { ...state, draft: event.text } };
      if (state.kind === 'refused') return { state: { kind: 'editing', ...field(state), draft: event.text } };
      if (state.kind === 'conflict' && state.merging !== undefined) return { state: { ...state, merging: event.text } };
      return { state };
    case 'save':
      if ((state.kind === 'editing' || state.kind === 'refused') && !state.removed) return save(state);
      if (state.kind === 'conflict' && state.merging !== undefined) return settle(state, state.merging);
      return { state };
    case 'saveAsNew': {
      if ((state.kind !== 'editing' && state.kind !== 'refused') || !state.removed) return { state };
      const at = { version: event.version, range: { start: event.at.insertAt, end: event.at.insertAt }, text: '' };
      return save({ base: at, now: at, draft: state.draft, changed: false, around: { before: event.at.before, after: event.at.after } });
    }
    case 'reply':
      return state.kind === 'saving' ? { state: replied(state, event.reply) } : { state };
    case 'version': {
      const at = tracked(state);
      if (!at || event.passage.version <= at.version) return { state };
      return { state: arrived(state, event.passage, event.touched) };
    }
    case 'cancel':
      // While saving, a conflict reply still needs the owner's text.
      return state.kind === 'saving' ? { state } : { state: closed };
    case 'keepMine':
      return state.kind === 'conflict' ? settle(state, state.mine) : { state };
    case 'mergeByHand':
      return state.kind === 'conflict' ? { state: { ...state, merging: state.merging ?? state.mine } } : { state };
    case 'takeTheirs':
      if (state.kind !== 'conflict') return { state };
      return state.thread === undefined ? { state: closed } : { state: closed, effect: { kind: 'resolve', thread: state.thread } };
  }
}
