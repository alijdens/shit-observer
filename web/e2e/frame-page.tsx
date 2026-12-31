// What frame.spec.ts runs in the page: the viewer's DocFrame, showing what the test gives it and
// recording what it reports. Results are plain values, which page.evaluate can return.
import { createRoot } from 'react-dom/client';

import { blockAt, insertionAt } from '../src/editor/blockAt';
import { closed, reduce, tracked, type EditorEvent, type EditorState } from '../src/editor/editor';
import { fieldOf } from '../src/editor/field';
import type { BlockProblem, DocView, EditConflict, FlashRange, FrameChange, FrameStruck, FromFrame, HighlightPosition, SourceHighlight, SourceRange, TapSelects } from '../src/frame/messages';
import { setTextSize, type TextSize } from '../src/textSize';
import { DocFrame, type DocFrameProps, type DocHover, type DocSelection, type Sides } from '../src/viewer/DocFrame';
import { alignDocs } from '../src/viewer/diff';
import { mappedRange } from '../src/viewer/openPlace';

const reported = {
  selections: [] as (DocSelection | null)[],
  links: [] as string[],
  // The fragment of each anchor the frame found, which the page scrolls to.
  anchors: [] as string[],
  highlightClicks: [] as string[],
  docClicks: 0,
  positions: [] as HighlightPosition[][],
  // The reveal each positions entry follows.
  revealed: [] as (string | undefined)[],
  escapes: 0,
  // For each comment shortcut, how many selections were reported before it.
  comments: [] as number[],
  // Each step as its direction, an unread one's prefixed with "unread ".
  steps: [] as string[],
  // The ids of the blocks that failed to draw, in the latest render.
  failed: [] as string[],
  // The answers to each ask for sides.
  sides: [] as Sides[],
  // What the owner did in the field: each draft reported, and each save, cancel and Escape, as
  // "save <text>", "cancel", "escape", "keep mine" and "take theirs"; and each edit the editor asked to send,
  // its new text.
  drafts: [] as string[],
  fieldActions: [] as string[],
  sent: [] as string[],
  // The offset of each gap whose button was pressed.
  adds: [] as number[],
  // Each report of what is under the mouse and has the focus, and the offset of each edit shortcut.
  hovers: [] as DocHover[],
  editKeys: [] as number[],
  // Each report of the mouse on the doc: the highlight it points at, null for none, or 'left' as it leaves.
  pointed: [] as (string | null)[],
};

// The page's editor, which owns whether a block is being edited, as the review's page drives it: the frame
// shows fieldOf its state.
let editor: EditorState = closed;
let docVersion = 1n;
// How many fields opened, which tells one from the next, as the page's key does.
let fields = 0;
// The field open is edited as the doc reads, as the page decided when it opened.
let rendered = false;
// A gap's button opens its field as the doc reads.
let addsRendered = false;

function dispatch(event: EditorEvent) {
  const step = reduce(editor, event);
  editor = step.state;
  if (step.effect?.kind === 'edit') reported.sent.push(step.effect.edit.newText);
  if (event.type === 'open') fields++;
  const field = fieldOf(editor);
  const edit = field && { ...field, key: fields };
  shown = { ...shown, edit: edit && rendered ? { ...edit, rendered } : edit };
}

const fieldProps: Partial<DocFrameProps> = {
  onEditDraft: (text) => {
    reported.drafts.push(text);
    const before = shown.edit;
    dispatch({ type: 'type', text });
    // Typing in a conflict's field merges by hand: the conflict stays, as on the review's page.
    if (before?.conflict) shown = { ...shown, edit: { ...before, draft: text } };
    root.render(<DocFrame {...shown} />);
  },
  onEditSave: (text) => {
    reported.fieldActions.push(`save ${text}`);
    dispatch({ type: 'type', text });
    dispatch({ type: 'save' });
    root.render(<DocFrame {...shown} />);
  },
  onEditCancel: () => {
    reported.fieldActions.push('cancel');
    dispatch({ type: 'cancel' });
    root.render(<DocFrame {...shown} />);
  },
  // Closes the field, as the comment composer does; keeping its draft is the drafts'.
  onEditEscape: () => {
    reported.fieldActions.push('escape');
    dispatch({ type: 'cancel' });
    root.render(<DocFrame {...shown} />);
  },
  onEditKeepMine: () => reported.fieldActions.push('keep mine'),
  onEditTakeTheirs: () => reported.fieldActions.push('take theirs'),
  onEditPreview: (on) => {
    shown = { ...shown, editPreview: on };
    root.render(<DocFrame {...shown} />);
  },
  onSendProblem: () => {},
  onAdd: (offset) => {
    reported.adds.push(offset);
    rendered = addsRendered;
    dispatch({ type: 'open', block: insertionAt(shown.source, offset, 'before'), version: docVersion });
    root.render(<DocFrame {...shown} />);
  },
  onHover: (hover) => reported.hovers.push(hover),
  onEditKey: (offset) => reported.editKeys.push(offset),
  onPointed: (over, at) => reported.pointed.push(at?.id ?? (over ? null : 'left')),
};

let firstBlocks!: () => void;
const firstDrawn = new Promise<void>((resolve) => (firstBlocks = resolve));

document.body.replaceChildren();
const container = document.createElement('div');
// Room beside the doc column for the frame's gutter, as the review's page has.
container.style.paddingInline = 'var(--doc-gutter)';
// The page's edit bar, which only covers the window's bottom here.
const editBar = document.createElement('div');
editBar.className = 'edit-bar';
editBar.dataset.covers = 'bottom';
editBar.hidden = true;
editBar.style.cssText = 'position: fixed; left: 0; right: 0; bottom: 0; height: 53px; background: #ccc';
document.body.append(container, editBar);
const root = createRoot(container);
let shown: DocFrameProps = { source: '' };

const docFrame = {
  // Each call with flash asks for one glow, of its ranges and of the points, and for the passages in removed
  // to leave.
  show(
    source: string,
    highlights: SourceHighlight[] = [],
    changes: FrameChange[] = [],
    view: DocView = 'rendered',
    reveal?: string,
    flash?: FlashRange[],
    removed?: FrameChange[],
    points?: number[],
  ) {
    shown = {
      source,
      view,
      // Another doc, which version shows new versions of.
      versionOf: {},
      highlights,
      changes,
      flash: flash && { ranges: flash, removed, points },
      reveal: reveal === undefined ? undefined : { id: reveal },
      onSelection: (s) => reported.selections.push(s),
      onLink: (href) => reported.links.push(href),
      onHighlightClick: (id) => reported.highlightClicks.push(id),
      onDocClick: () => reported.docClicks++,
      onPositions: (p, r) => {
        reported.positions.push(p);
        reported.revealed.push(r);
      },
      onEscape: () => reported.escapes++,
      onComment: () => reported.comments.push(reported.selections.length),
      onStep: ({ to, unread }) => reported.steps.push(unread ? `unread ${to}` : to),
      onBlocks: ({ failed }) => {
        reported.failed = failed.map((f) => f.id);
        firstBlocks();
      },
      ...fieldProps,
    };
    root.render(<DocFrame {...shown} />);
  },
  // Shows a new version of the doc shown, which glows the words and the blocks at ranges, and the passages in
  // removed and the words in struck leave, when given, as one that arrived live; or not, as one replayed after
  // a reconnect. The block open in the field is mapped into it first, as the review's page does, so the render
  // lays the field out where it is.
  version(source: string, words?: FlashRange[], removed?: FrameChange[], ranges: FlashRange[] = [], struck?: FrameStruck[]) {
    const at = tracked(editor);
    docVersion++;
    if (at) {
      const edits = alignDocs(shown.source, source);
      const { start, end } = mappedRange(edits, at.range, source);
      const touched = edits.some((e) => e.from < at.range.end && at.range.start < e.to);
      dispatch({ type: 'version', passage: { version: docVersion, range: { start, end }, text: source.slice(start, end) }, touched });
    }
    shown = { ...shown, source, flash: words || ranges.length ? { ranges, words, removed, struck } : undefined };
    root.render(<DocFrame {...shown} />);
  },
  // Says whether the doc takes edits, and whether the page's bar holds the field's Cancel and Save, as a
  // phone's does: a bar of that height then covers the window's bottom, as the review's does.
  edits(on: boolean, bar = false) {
    shown = { ...shown, edits: on, editBar: bar };
    root.render(<DocFrame {...shown} />);
    editBar.hidden = !bar;
  },
  // Shows the preview under the field or not, as the browser remembers it.
  preview(on: boolean) {
    shown = { ...shown, editPreview: on };
    root.render(<DocFrame {...shown} />);
  },
  // Save pressed in the page's bar.
  save() {
    shown = { ...shown, saveEdit: {} };
    root.render(<DocFrame {...shown} />);
  },
  // Opens the block at the source offset, as the pencil or E will, or unfocused, as a kept draft's is; edited
  // as it reads when the page decided so. It takes the place of a field open already, at once.
  open(offset: number, unfocused = false, asRendered = false) {
    rendered = asRendered;
    dispatch({ type: 'cancel' });
    dispatch({ type: 'open', block: blockAt(shown.source, offset), version: docVersion });
    if (unfocused) shown = { ...shown, edit: { ...shown.edit!, unfocused } };
    root.render(<DocFrame {...shown} />);
  },
  // Opens an empty field after the block at the source offset, as a phone's Add after does; edited as it
  // reads when the page decided so.
  addAfter(offset: number, asRendered = false) {
    rendered = asRendered;
    dispatch({ type: 'open', block: insertionAt(shown.source, offset, 'after'), version: docVersion });
    root.render(<DocFrame {...shown} />);
  },
  // Whether a gap's button opens its field as the doc reads, as the page decides in the rendered view.
  addsAsRendered(on: boolean) {
    addsRendered = on;
  },
  // The instance refused the save under way, for reason.
  refuse(reason: string) {
    dispatch({ type: 'reply', reply: { kind: 'refused', reason } });
    root.render(<DocFrame {...shown} />);
  },
  // Shows the field open as a conflict to settle by hand, as the review's page words it.
  conflict(conflict: EditConflict, reason: string) {
    const f = shown.edit!;
    rendered = false;
    shown = { ...shown, edit: { ...f, draft: conflict.mine, state: 'refused', reason, conflict, rendered } };
    root.render(<DocFrame {...shown} />);
  },
  // The editor's state, as the strip's tests read it.
  editor: () => editor.kind,
  // Shows the doc in the other view and changes nothing else, so the frame draws it once: show gives new
  // highlights and changes each time, and the frame draws the source view again for them.
  view(view: DocView) {
    shown = { ...shown, view };
    root.render(<DocFrame {...shown} />);
  },
  // Gives the frame new highlights and changes nothing else, so the frame paints them over the doc it drew.
  highlight(highlights: SourceHighlight[]) {
    shown = { ...shown, highlights };
    root.render(<DocFrame {...shown} />);
  },
  // Asks the frame to select the source range, in what it shows.
  select(start: number, end: number) {
    shown = { ...shown, select: { start, end } };
    root.render(<DocFrame {...shown} />);
  },
  // Tells the frame what a tap on a touch screen leaves selected.
  tapSelects(selects: TapSelects) {
    shown = { ...shown, tapSelects: selects };
    root.render(<DocFrame {...shown} />);
  },
  // Asks the frame to pulse the highlight's strokes, or to light up a linked passage.
  pulse(id: string) {
    shown = { ...shown, pulse: { id } };
    root.render(<DocFrame {...shown} />);
  },
  // Has the frame outline the highlight in ink, or none.
  outline(id?: string) {
    shown = { ...shown, outline: id };
    root.render(<DocFrame {...shown} />);
  },
  // Tells the frame what the viewer offers on the failed blocks.
  problems(problems: BlockProblem[]) {
    shown = { ...shown, problems };
    root.render(<DocFrame {...shown} />);
  },
  // Asks the frame to collapse its selection.
  collapse() {
    shown = { ...shown, collapse: {} };
    root.render(<DocFrame {...shown} />);
  },
  // Scrolls the page to what the fragment names, as a comment's link to it does.
  anchor(fragment: string) {
    shown = { ...shown, anchor: { fragment } };
    root.render(<DocFrame {...shown} />);
  },
  // Asks where the source ranges and points are from the view.
  sides(ranges: SourceRange[], points: number[]) {
    shown = { ...shown, sides: { ranges, points }, onSides: (_, s) => reported.sides.push(s) };
    root.render(<DocFrame {...shown} />);
  },
  // Chooses the device's text size, as the header's control does.
  textSize(size: TextSize) {
    setTextSize(size);
  },
  // Resolves once the frame has drawn the diagrams of the first doc shown, or failed to, and reported them.
  // A page's first diagram loads Mermaid and draws cold, over a second of work: the ones after take
  // milliseconds.
  firstDrawn: () => firstDrawn,
  reported: () => reported,
};

export type DocFrameHarness = typeof docFrame;

declare global {
  interface Window {
    docFrame: DocFrameHarness;
  }
}

window.addEventListener('message', (e: MessageEvent<FromFrame>) => {
  const { anchor } = shown;
  if (e.data?.kind === 'anchor' && e.data.rect && anchor && 'fragment' in anchor) reported.anchors.push(anchor.fragment);
});
window.docFrame = docFrame;
