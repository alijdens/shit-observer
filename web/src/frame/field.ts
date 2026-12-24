// The field a block turns into, in place, for the owner to edit it: what
// they type in, which is a FieldText of any kind, and a strip under it naming the block, with Preview, Cancel
// and Save; with the viewer's bar, as on a phone, the bar holds them and the strip shows only what else there
// is to say or do, the field bare without it. On a conflict to settle by hand, the passage as it is now shows
// above the field, its changes marked, and the strip offers Take theirs and Keep mine; Save saves the field's
// text, merged by hand. Where its passage was removed since, the strip says so and Save is Save as new text.
// It only reports what the owner does; the viewer decides what comes of it.
import type { BlockKind } from '../editor/blockAt';
import { isMac } from '../shortcuts';
import { withinDocLimit, type EditConflict, type EditState } from './messages';

export const FIELD_CLASS = 'doc-editor';
// Marks the doc's elements the field stands in for, hidden while it's open.
export const EDITED = 'data-edited';
// How long after the owner stops typing the draft is reported.
const DRAFT_WAIT = 300;

// What the owner types in, in the field. Whichever kind it is, it gives and takes markdown.
export interface FieldText {
  element: HTMLElement;
  // It shows the block as the doc reads, so there is no preview to show.
  rendered: boolean;
  // What the strip calls a block of this name.
  kind(name: string): string;
  // Names it for assistive technology, after the block.
  setName(name: string): void;
  markdown(): string;
  setMarkdown(markdown: string): void;
  setReadOnly(on: boolean): void;
  // Without scrolling to it.
  focus(): void;
  focused(): boolean;
  caretToEnd(): void;
  // The caret as it is now, selection included, which what it returns puts back.
  keepCaret(): () => void;
  // Sizes it to what it holds.
  fit(): void;
  // Where the caret's line is, from the frame's top.
  caretLine(): { top: number; bottom: number };
}

export interface FieldTextHooks {
  // The owner typed, and it is sized to what it holds now.
  typed(): void;
  blurred(): void;
}

export interface FieldHooks {
  // The owner typed, and the field is sized to what it holds now; before its draft.
  typed(): void;
  // What they type in lost the focus, be it to the strip.
  blurred(): void;
  draft(text: string): void;
  save(text: string): void;
  cancel(): void;
  escape(): void;
  keepMine(): void;
  takeTheirs(): void;
  // Preview was pressed, to show the rendered draft under the field or not.
  preview(on: boolean): void;
}

export interface Field extends Pick<FieldText, 'rendered' | 'markdown' | 'focus' | 'focused' | 'caretToEnd' | 'keepCaret' | 'fit'> {
  box: HTMLElement;
  setText(text: string): void;
  setBlock(block: BlockKind | undefined): void;
  setState(state: EditState, reason?: string): void;
  setConflict(conflict: EditConflict | undefined): void;
  // Whether the viewer's bar holds Cancel and Save.
  setBar(on: boolean): void;
  // Whether the preview shows, which Preview says.
  setPreview(on: boolean): void;
  // Saves, as Save does.
  save(): void;
  // What to keep in view while the owner types, from the frame's top, where the view has room px: the whole
  // box, or of one taller than that the most around the caret that fits, the strip's controls with it while
  // it shows.
  needed(room: number): { top: number; bottom: number };
  // Reports the draft now, if it changed since last reported. False when it's too long to.
  flush(): boolean;
}

function capitalized(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function eye(doc: Document): SVGElement {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z');
  svg.append(path);
  return svg;
}

// tag is the box's element: an li in place of a list item, which keeps its number in the list.
export function createField(doc: Document, createText: (doc: Document, hooks: FieldTextHooks) => FieldText, hooks: FieldHooks, tag = 'div'): Field {
  const box = doc.createElement(tag);
  box.className = FIELD_CLASS;
  const text = createText(doc, {
    typed() {
      hooks.typed();
      clearTimeout(timer);
      timer = setTimeout(flush, DRAFT_WAIT);
    },
    blurred: hooks.blurred,
  });
  box.toggleAttribute('data-rendered', text.rendered);
  const strip = doc.createElement('div');
  strip.className = 'doc-editor-strip';
  const kind = doc.createElement('span');
  kind.className = 'doc-editor-kind';
  const notice = doc.createElement('p');
  notice.className = 'doc-editor-notice';
  notice.setAttribute('role', 'alert');
  const cancel = doc.createElement('button');
  cancel.type = 'button';
  cancel.className = 'doc-editor-cancel';
  cancel.textContent = 'Cancel';
  const save = doc.createElement('button');
  save.type = 'button';
  save.className = 'doc-editor-save';
  const keys = doc.createElement('kbd');
  keys.textContent = isMac() ? '⌘↵' : 'Ctrl+↵';
  save.append('Save', keys);
  save.setAttribute('aria-keyshortcuts', isMac() ? 'Meta+Enter' : 'Control+Enter');
  const theirs = doc.createElement('button');
  theirs.type = 'button';
  theirs.className = 'doc-editor-theirs';
  theirs.textContent = 'Take theirs';
  const mine = doc.createElement('button');
  mine.type = 'button';
  mine.className = 'doc-editor-mine';
  mine.textContent = 'Keep mine';
  const preview = doc.createElement('button');
  preview.type = 'button';
  preview.className = 'doc-editor-preview-toggle';
  preview.setAttribute('aria-pressed', 'false');
  preview.append(eye(doc), 'Preview');
  // The caret stays in the field.
  preview.addEventListener('mousedown', (e) => e.preventDefault());
  preview.addEventListener('click', () => hooks.preview(preview.getAttribute('aria-pressed') !== 'true'));
  preview.hidden = text.rendered;
  strip.append(kind, preview, notice, cancel, theirs, mine, save);
  const now = doc.createElement('div');
  now.className = 'doc-editor-now';
  const nowLabel = doc.createElement('p');
  nowLabel.className = 'doc-editor-now-label';
  const nowText = doc.createElement('p');
  nowText.className = 'doc-editor-now-text';
  now.append(nowLabel, nowText);
  box.append(now, text.element, strip);

  let state: EditState = 'editing';
  let reason: string | undefined;
  let block: BlockKind | undefined;
  let conflict: EditConflict | undefined;
  let bar = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The text last reported, or given.
  let reported = '';
  // Whether the text as last read is too long to save. Read as the draft is, not on each key: the rendered
  // editor writes its markdown at a cost.
  let long = false;

  // Reports the draft now, if it changed, and returns the text.
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const markdown = text.markdown();
    if (long !== !withinDocLimit(markdown)) {
      long = !long;
      show();
    }
    if (markdown !== reported && !long) {
      reported = markdown;
      hooks.draft(reported);
    }
    return markdown;
  };
  const show = () => {
    const name = block ? capitalized(block) : 'New text';
    kind.textContent = text.kind(name);
    text.setName(name);
    notice.textContent = long
      ? 'Too long to save: a doc holds 1 MiB at most.'
      : state === 'refused'
        ? `Not saved: ${reason ?? 'shit refused it.'}`
        : state === 'removed'
          ? 'This passage was removed.'
          : '';
    notice.hidden = !notice.textContent;
    const saving = state === 'saving';
    // What's typed while saving would be lost to the save under way.
    text.setReadOnly(saving);
    save.disabled = saving || long;
    cancel.disabled = saving;
    save.firstChild!.textContent = saving ? 'Saving…' : state === 'removed' ? 'Save as new text' : 'Save';
    box.toggleAttribute('data-removed', state === 'removed');
    box.toggleAttribute('data-saving', saving);
    // A conflict's text is the owner's: taking theirs drops it, so it takes Cancel's place.
    cancel.hidden = !!conflict;
    theirs.hidden = mine.hidden = now.hidden = !conflict;
    theirs.disabled = mine.disabled = saving;
    box.toggleAttribute('data-conflict', !!conflict);
    box.toggleAttribute('data-bar', bar);
    strip.hidden = bar && !conflict && notice.hidden;
  };
  const showNow = () => {
    if (!conflict) return;
    nowLabel.textContent = `Now · v${conflict.version}, since you started`;
    now.setAttribute('aria-label', `The passage now, v${conflict.version}, with the changes since you started`);
    // Text only: the passage is the doc's, and never markup.
    nowText.replaceChildren(
      ...conflict.now.map((r) => {
        if (!r.mark) return doc.createTextNode(r.text);
        const e = doc.createElement(r.mark === 'removed' ? 'del' : 'ins');
        e.textContent = r.text;
        return e;
      }),
    );
  };
  const doSave = () => {
    if (state === 'saving') return;
    const markdown = flush();
    if (!long) hooks.save(markdown);
  };

  // On the strip's buttons too.
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // Not the frame's: it leaves the field to the viewer.
      e.preventDefault();
      flush();
      hooks.escape();
    } else if (e.key === 'Enter' && (isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      doSave();
    }
  });
  save.addEventListener('click', doSave);
  cancel.addEventListener('click', () => {
    if (cancel.disabled) return;
    clearTimeout(timer);
    hooks.cancel();
  });
  theirs.addEventListener('click', () => {
    if (theirs.disabled) return;
    clearTimeout(timer);
    hooks.takeTheirs();
  });
  mine.addEventListener('click', () => {
    if (mine.disabled) return;
    clearTimeout(timer);
    hooks.keepMine();
  });
  show();

  return {
    box,
    rendered: text.rendered,
    markdown: text.markdown,
    focus: text.focus,
    focused: text.focused,
    caretToEnd: text.caretToEnd,
    keepCaret: text.keepCaret,
    fit: text.fit,
    setText(t) {
      text.setMarkdown(t);
      reported = t;
      long = !withinDocLimit(t);
      show();
    },
    setBlock(b) {
      block = b;
      show();
    },
    setState(s, r) {
      state = s;
      reason = r;
      show();
    },
    setConflict(c) {
      conflict = c;
      showNow();
      show();
    },
    setBar(on) {
      bar = on;
      show();
    },
    setPreview(on) {
      preview.setAttribute('aria-pressed', String(on));
    },
    save: doSave,
    needed(room) {
      const whole = box.getBoundingClientRect();
      if (whole.height <= room) return { top: whole.top, bottom: whole.bottom };
      const controls = (strip.hidden ? text.element : strip).getBoundingClientRect().bottom;
      const { top } = text.element.getBoundingClientRect();
      if (controls - top <= room) return { top, bottom: controls };
      const caret = text.caretLine();
      return controls - caret.top <= room ? { top: caret.top, bottom: controls } : caret;
    },
    flush() {
      flush();
      return !long;
    },
  };
}
