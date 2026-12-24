// An edit not saved, kept in the browser like a comment draft until saved or cancelled:
// what of
// the editor's state the page keeps, and the event that opens it again.
import { aroundText, frontmatterEnd, insertionAt, type Around, type BlockKind, type InsertionPoint, type PickedBlock, type SourceRange } from './blockAt';
import { edited, unchanged, written, type EditorEvent, type EditorState, type Opened } from './editor';

// The passage the field opened on, which the edit is made against whatever came since, and the field's
// text. New text keeps the blank lines it goes between, and a new list item its marker and renumbering.
export interface EditDraft {
  baseVersion: bigint;
  range: SourceRange;
  oldText: string;
  text: string;
  block?: BlockKind;
  around?: Around;
}

function draftOf(o: Opened, text: string): EditDraft | undefined {
  if (unchanged(text, o.base, o.around)) return undefined;
  const d: EditDraft = { baseVersion: o.base.version, range: o.base.range, oldText: o.base.text, text };
  if (o.block) d.block = o.block;
  if (o.around) d.around = o.around;
  return d;
}

// A conflict's text holds new text's blank lines and renumbered items: they go back around it, or stay in
// it, over the passage the edit replaced, when merging by hand changed them.
function conflictDraft(o: Opened, text: string): EditDraft | undefined {
  const a = o.around;
  if (!a) return draftOf(o, text);
  const saved = o.draft ?? '';
  const w = aroundText(a, saved);
  const [before, after] = [w.before, w.after + (w.renumber?.new ?? '')];
  const inner = text.length >= before.length + after.length && text.startsWith(before) && text.endsWith(after) && text.slice(before.length, text.length - after.length);
  if (inner !== false && written(inner, a) === text) return draftOf(o, inner);
  return draftOf({ block: o.block, base: edited(o.base, a, saved) }, text);
}

// The draft state keeps, if any: a field's text that changes its passage, until a save's outcome is saved
// or sent to the agent, or the owner cancels. A conflict refused to settle by hand keeps the owner's text on
// the base they started from, so opening it again and saving meets the conflict again rather than saving
// over what changed. A conflict settled from a thread is the thread's to hold.
export function keptDraft(state: EditorState): EditDraft | undefined {
  switch (state.kind) {
    case 'editing':
    case 'saving':
    case 'refused':
      return draftOf(state, state.draft);
    case 'conflict':
      return state.thread === undefined && state.opened ? conflictDraft(state.opened, state.merging ?? state.mine) : undefined;
    default:
      return undefined;
  }
}

// The event that opens d's field again on its base version, content, for the page to map into the latest. New
// text an older app kept above the frontmatter or among its lines goes after it; a list item there stays.
export function reopening(d: EditDraft, content: string): EditorEvent {
  const early = d.around?.marker === undefined && d.range.start < frontmatterEnd(content);
  const block: PickedBlock | InsertionPoint = d.around
    ? early ? insertionAt(content, 0, 'before') : { insertAt: d.range.start, ...d.around }
    : { kind: d.block ?? 'block', range: d.range, text: d.oldText };
  return { type: 'open', block, version: d.baseVersion, draft: d.text };
}

// Whether two drafts are the same, as the page compares them before keeping one.
export function sameDraft(a: EditDraft | undefined, b: EditDraft | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.baseVersion === b.baseVersion &&
    a.range.start === b.range.start &&
    a.range.end === b.range.end &&
    a.oldText === b.oldText &&
    a.text === b.text &&
    a.block === b.block &&
    a.around?.before === b.around?.before &&
    a.around?.after === b.around?.after &&
    a.around?.marker === b.around?.marker &&
    a.around?.renumber?.old === b.around?.renumber?.old &&
    a.around?.renumber?.new === b.around?.renumber?.new &&
    a.around?.apart === b.around?.apart &&
    JSON.stringify(a.around?.later) === JSON.stringify(b.around?.later)
  );
}
