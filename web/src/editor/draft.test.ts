// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { keptDraft, reopening, sameDraft, type EditDraft } from './draft';
import { closed, reduce, type EditorEvent, type EditorState, type Passage } from './editor';

const block = { kind: 'paragraph' as const, range: { start: 10, end: 20 }, text: 'Old words.' };
const current: Passage = { version: 12n, range: { start: 10, end: 22 }, text: 'Their words.' };
const typed: EditDraft = { baseVersion: 10n, range: block.range, oldText: 'Old words.', text: 'My words.', block: 'paragraph' };
const around = { before: '\n\n', after: '\n' };
const newText: EditDraft = { baseVersion: 10n, range: { start: 5, end: 5 }, oldText: '', text: 'New.', around };
const itemAround = { before: '\n', after: '', marker: '3. ', renumber: { old: '\n3', new: '\n4' } };
const openItem: EditorEvent = { type: 'open', block: { insertAt: 9, ...itemAround }, version: 10n };
const newItem: EditDraft = { baseVersion: 10n, range: { start: 9, end: 9 }, oldText: '', text: '3. New', around: itemAround };
const countedAround = { ...itemAround, apart: '\n', later: { text: '\n3. c', items: [{ start: 1, end: 5 }] } };
const openCounted: EditorEvent = { type: 'open', block: { insertAt: 9, ...countedAround }, version: 10n };

function run(...events: EditorEvent[]): EditorState {
  return events.reduce((s, e) => reduce(s, e).state, closed);
}

const open: EditorEvent = { type: 'open', block, version: 10n };
const type: EditorEvent = { type: 'type', text: 'My words.' };
const conflicted: EditorEvent = { type: 'reply', reply: { kind: 'conflict', current } };

describe('keptDraft', () => {
  it.each<[string, EditorEvent[], EditDraft]>([
    ['a field typed in', [open, type], typed],
    ['a field typed in, then moved by a version, on its base', [open, type, { type: 'version', passage: { ...current, text: 'Old words.' }, touched: false }], typed],
    ['a save under way', [open, type, { type: 'save' }], typed],
    ['a save refused', [open, type, { type: 'save' }, { type: 'reply', reply: { kind: 'refused', reason: 'offline' } }], typed],
    ['a field whose block a version deleted', [open, type, { type: 'version', passage: { version: 11n, range: { start: 10, end: 10 }, text: '' }, touched: true }], typed],
    ['new text, with its blank lines', [{ type: 'open', block: { insertAt: 5, ...around }, version: 10n }, { type: 'type', text: 'New.' }], newText],
    ['a conflict refused to settle by hand, on the base the owner started from', [open, type, { type: 'save' }, conflicted], typed],
    [
      'a conflict merged by hand, with the field’s text',
      [open, type, { type: 'save' }, conflicted, { type: 'mergeByHand' }, { type: 'type', text: 'Our words.' }],
      { ...typed, text: 'Our words.' },
    ],
    [
      'new text’s conflict, its blank lines back around it',
      [{ type: 'open', block: { insertAt: 5, ...around }, version: 10n }, { type: 'type', text: 'New.' }, { type: 'save' }, conflicted],
      newText,
    ],
    [
      'new text’s conflict whose blank lines merging by hand changed, holding them',
      [{ type: 'open', block: { insertAt: 5, ...around }, version: 10n }, { type: 'type', text: 'New.' }, { type: 'save' }, conflicted, { type: 'mergeByHand' }, { type: 'type', text: 'New.' }],
      { baseVersion: 10n, range: { start: 5, end: 5 }, oldText: '', text: 'New.' },
    ],
    ['a new list item, with its marker and the items it renumbers', [openItem, { type: 'type', text: '3. New' }], newItem],
    ['a new list item’s conflict, what goes around it back around it', [openItem, { type: 'type', text: '3. New' }, { type: 'save' }, conflicted], newItem],
    [
      'new list items’ conflict, what goes around them for their count back around them',
      [openCounted, { type: 'type', text: '3. x\n4. y' }, { type: 'save' }, conflicted],
      { ...newItem, text: '3. x\n4. y', around: countedAround },
    ],
    [
      'new list items’ conflict whose count merging by hand changed, over the passage the edit replaced',
      [openCounted, { type: 'type', text: '3. x\n4. y' }, { type: 'save' }, conflicted, { type: 'mergeByHand' }, { type: 'type', text: '\n3. x\n5' }],
      { baseVersion: 10n, range: { start: 9, end: 11 }, oldText: '\n3', text: '\n3. x\n5' },
    ],
    [
      'a new list item’s conflict whose renumbered items merging by hand changed, over the passage the edit replaces',
      [openItem, { type: 'type', text: '3. New' }, { type: 'save' }, conflicted, { type: 'mergeByHand' }, { type: 'type', text: '\n3. New\n5' }],
      { baseVersion: 10n, range: { start: 9, end: 11 }, oldText: '\n3', text: '\n3. New\n5' },
    ],
  ])('keeps %s', (_, events, draft) => {
    expect(keptDraft(run(...events))).toEqual(draft);
  });

  it.each<[string, EditorState]>([
    ['nothing open', closed],
    ['a field with nothing changed', run(open)],
    ['a field typed back to its text', run(open, type, { type: 'type', text: 'Old words.' })],
    ['an empty field for new text', run({ type: 'open', block: { insertAt: 5, ...around }, version: 10n })],
    ['a new list item’s field holding its marker alone', run(openItem)],
    ['a new list item’s field holding its marker without its space', run(openItem, { type: 'type', text: '3.' })],
    ['a save cancelled', run(open, type, { type: 'cancel' })],
    ['a save saved', run(open, type, { type: 'save' }, { type: 'reply', reply: { kind: 'saved', version: 11n } })],
    ['a save sent to the agent', run(open, type, { type: 'save' }, { type: 'reply', reply: { kind: 'sentToAgent', thread: 7n } })],
    ['a conflict refused, taken theirs', run(open, type, { type: 'save' }, conflicted, { type: 'takeTheirs' })],
    ['a conflict thread settled from its card, which holds its text', run({ type: 'openConflict', thread: 7n, started: 'Old words.', mine: 'My words.', current }, { type: 'mergeByHand' })],
  ])('keeps none for %s', (_, state) => {
    expect(keptDraft(state)).toBeUndefined();
  });
});

describe('reopening', () => {
  it('opens a draft again on its base, with its text, as kept', () => {
    for (const d of [typed, newText, newItem, { ...typed, block: undefined }]) {
      const state = run(reopening(d, ''));
      expect(state).toMatchObject({ kind: 'editing', base: { version: 10n, range: d.range, text: d.oldText }, draft: d.text });
      expect(keptDraft(state)).toEqual(d.block === undefined && !d.around ? { ...d, block: 'block' } : d);
    }
  });
});

it('reopens new text kept above the frontmatter after it', () => {
  const draft = { ...newText, range: { start: 0, end: 0 }, around: { before: '', after: '\n\n' } };
  const { effect } = reduce(run(reopening(draft, '---\na: 1\n---\n\nText.\n')), { type: 'save' });
  expect(effect).toMatchObject({ edit: { range: { start: 12, end: 12 }, newText: '\n\nNew.' } });
});

describe('sameDraft', () => {
  it('tells drafts apart by every field', () => {
    expect(sameDraft(typed, { ...typed })).toBe(true);
    expect(sameDraft(undefined, undefined)).toBe(true);
    expect(sameDraft(typed, undefined)).toBe(false);
    for (const other of [
      { ...typed, baseVersion: 11n },
      { ...typed, range: { start: 10, end: 21 } },
      { ...typed, oldText: 'Old words!' },
      { ...typed, text: 'Mine.' },
      { ...typed, block: undefined },
      { ...newText, around: { ...around, after: '' } },
    ]) {
      expect(sameDraft(other.around ? newText : typed, other)).toBe(false);
    }
    for (const other of [
      { ...newItem, around: { ...itemAround, marker: '- ' } },
      { ...newItem, around: { ...itemAround, renumber: { ...itemAround.renumber, old: '\n9' } } },
      { ...newItem, around: { ...itemAround, renumber: { ...itemAround.renumber, new: '\n9' } } },
      { ...newItem, around: { ...itemAround, apart: '\n' } },
      { ...newItem, around: countedAround },
      { ...newItem, around: { ...countedAround, later: { ...countedAround.later, items: [{ start: 1, end: 6 }] } } },
    ]) {
      expect(sameDraft(newItem, other)).toBe(false);
    }
  });
});
