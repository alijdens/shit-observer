// @vitest-environment node
import { describe, expect, it } from 'vitest';

import type { InsertionPoint, PickedBlock } from './blockAt';
import { closed, reduce, tracked, type EditorEvent, type EditorState, type Field, type Opened, type Passage, type Step } from './editor';

const block: PickedBlock = { kind: 'paragraph', range: { start: 10, end: 20 }, text: 'Old words.' };
const base: Passage = { version: 10n, range: block.range, text: block.text };
// v11 changed text before the block, moving it.
const moved: Passage = { version: 11n, range: { start: 14, end: 24 }, text: block.text };
// v11 rewrote the block.
const rewritten: Passage = { version: 11n, range: { start: 10, end: 22 }, text: 'Their words.' };

const field: Field = { block: 'paragraph', base, now: base, draft: 'My words.', changed: false };
const editing: EditorState = { kind: 'editing', ...field };
const saving: EditorState = { kind: 'saving', arrived: [], ...field };
const refused: EditorState = { kind: 'refused', reason: 'too big', ...field };

const current: Passage = { version: 12n, range: { start: 10, end: 22 }, text: 'Their words.' };
const conflict: EditorState = { kind: 'conflict', thread: 7n, started: 'Old words.', mine: 'My words.', current };
const byHand: EditorState = { kind: 'conflict', started: 'Old words.', mine: 'My words.', current };
const later: Passage = { version: 13n, range: { start: 15, end: 27 }, text: 'Their words.' };

// v11 deleted the block: the page maps it to the point where it was.
const removed: Passage = { version: 11n, range: { start: 10, end: 10 }, text: '' };
const opened: Opened = { block: 'paragraph', base };

const edit = { baseVersion: 10n, range: base.range, oldText: 'Old words.', newText: 'My words.' };
// After "2. b" in "1. a\n2. b\n3. c\n": the next number, and the item after it renumbered.
const newItem: InsertionPoint = { insertAt: 9, before: '\n', after: '', marker: '3. ', renumber: { old: '\n3', new: '\n4' } };
// The same, as insertionAt gives it now: the items after it, which however many new items count on from.
const counted: InsertionPoint = { ...newItem, apart: '\n', later: { text: '\n3. c', items: [{ start: 1, end: 5 }] } };
const onCurrent = { baseVersion: 12n, range: current.range, oldText: 'Their words.' };

function run(state: EditorState, ...events: EditorEvent[]): Step {
  let step: Step = { state };
  for (const e of events) step = reduce(step.state, e);
  return step;
}

type Case = [string, EditorState, EditorEvent[], Step];

const opening: Case[] = [
  [
    'open a block',
    closed,
    [{ type: 'open', block, version: 10n }],
    { state: { kind: 'editing', block: 'paragraph', base, now: base, draft: 'Old words.', changed: false } },
  ],
  [
    'open a block on its kept draft',
    closed,
    [{ type: 'open', block, version: 10n, draft: 'Half' }],
    { state: { kind: 'editing', block: 'paragraph', base, now: base, draft: 'Half', changed: false } },
  ],
  [
    'open an insertion point',
    closed,
    [{ type: 'open', block: { insertAt: 5, before: '\n\n', after: '\n' }, version: 10n }],
    {
      state: {
        kind: 'editing',
        base: { version: 10n, range: { start: 5, end: 5 }, text: '' },
        now: { version: 10n, range: { start: 5, end: 5 }, text: '' },
        draft: '',
        changed: false,
        around: { before: '\n\n', after: '\n' },
      },
    },
  ],
  [
    'open a new list item, its field holding the marker',
    closed,
    [{ type: 'open', block: newItem, version: 10n }],
    { state: expect.objectContaining({ kind: 'editing', draft: '3. ', around: { before: '\n', after: '', marker: '3. ', renumber: { old: '\n3', new: '\n4' } } }) },
  ],
  [
    'open a new list item on its kept draft',
    closed,
    [{ type: 'open', block: newItem, version: 10n, draft: '3. Half' }],
    { state: expect.objectContaining({ kind: 'editing', draft: '3. Half' }) },
  ],
  [
    'open after a conflict went to the agent',
    { kind: 'sentToAgent', thread: 7n },
    [{ type: 'open', block, version: 10n }],
    { state: { kind: 'editing', block: 'paragraph', base, now: base, draft: 'Old words.', changed: false } },
  ],
  ['open while editing is ignored', editing, [{ type: 'open', block, version: 11n }], { state: editing }],
  ['open while saving is ignored', saving, [{ type: 'open', block, version: 11n }], { state: saving }],
  ['open during a conflict is ignored', conflict, [{ type: 'open', block, version: 12n }], { state: conflict }],
  ['open while saved is ignored', { kind: 'saved', version: 11n, ...field }, [{ type: 'open', block, version: 10n }], { state: { kind: 'saved', version: 11n, ...field } }],
  ['open after a refusal is ignored', refused, [{ type: 'open', block, version: 10n }], { state: refused }],
  [
    'open a conflict after another went to the agent',
    { kind: 'sentToAgent', thread: 6n },
    [{ type: 'openConflict', thread: 7n, started: 'Old words.', mine: 'My words.', current }],
    { state: conflict },
  ],
  [
    'open a conflict from its thread',
    closed,
    [{ type: 'openConflict', thread: 7n, started: 'Old words.', mine: 'My words.', current }],
    { state: conflict },
  ],
  [
    'open a conflict while editing is ignored',
    editing,
    [{ type: 'openConflict', thread: 7n, started: 'Old words.', mine: 'My words.', current }],
    { state: editing },
  ],
];

const editingCases: Case[] = [
  ['type', editing, [{ type: 'type', text: 'Mine.' }], { state: { ...editing, draft: 'Mine.' } }],
  ['save', editing, [{ type: 'save' }], { state: saving, effect: { kind: 'edit', edit } }],
  [
    'save new text with its blank lines',
    closed,
    [{ type: 'open', block: { insertAt: 5, before: '\n\n', after: '\n' }, version: 10n }, { type: 'type', text: 'New.' }, { type: 'save' }],
    {
      state: expect.objectContaining({ kind: 'saving' }),
      effect: { kind: 'edit', edit: { baseVersion: 10n, range: { start: 5, end: 5 }, oldText: '', newText: '\n\nNew.\n' } },
    },
  ],
  ['save an unchanged draft closes', { ...editing, draft: 'Old words.' }, [{ type: 'save' }], { state: closed }],
  [
    'save a new list item after its marker, with the items it renumbers',
    closed,
    [{ type: 'open', block: newItem, version: 10n }, { type: 'type', text: '3. New' }, { type: 'save' }],
    {
      state: expect.objectContaining({ kind: 'saving' }),
      effect: { kind: 'edit', edit: { baseVersion: 10n, range: { start: 9, end: 11 }, oldText: '\n3', newText: '\n3. New\n4' } },
    },
  ],
  [
    'save two new list items, the items after them counting on from them',
    closed,
    [{ type: 'open', block: counted, version: 10n }, { type: 'type', text: '3. x\n4. y' }, { type: 'save' }],
    {
      state: expect.objectContaining({ kind: 'saving' }),
      effect: { kind: 'edit', edit: { baseVersion: 10n, range: { start: 9, end: 11 }, oldText: '\n3', newText: '\n3. x\n4. y\n5' } },
    },
  ],
  [
    'save a paragraph typed after leaving the list, apart from it and renumbering nothing',
    closed,
    [{ type: 'open', block: counted, version: 10n }, { type: 'type', text: 'Para.' }, { type: 'save' }],
    {
      state: expect.objectContaining({ kind: 'saving' }),
      effect: { kind: 'edit', edit: { baseVersion: 10n, range: { start: 9, end: 9 }, oldText: '', newText: '\n\nPara.\n' } },
    },
  ],
  ['save a new list item’s marker alone closes', closed, [{ type: 'open', block: newItem, version: 10n }, { type: 'save' }], { state: closed }],
  ['save a new list item’s marker without its space closes', closed, [{ type: 'open', block: newItem, version: 10n }, { type: 'type', text: '3.' }, { type: 'save' }], { state: closed }],
  ['save a new list item emptied closes', closed, [{ type: 'open', block: newItem, version: 10n }, { type: 'type', text: '' }, { type: 'save' }], { state: closed }],
  [
    'a new list item’s conflict starts from the passage the edit replaces',
    closed,
    [{ type: 'open', block: newItem, version: 10n }, { type: 'type', text: '3. New' }, { type: 'save' }, { type: 'reply', reply: { kind: 'conflict', current } }],
    { state: expect.objectContaining({ kind: 'conflict', started: '\n3', mine: '\n3. New\n4' }) },
  ],
  ['cancel', editing, [{ type: 'cancel' }], { state: closed }],
  [
    'a version that leaves the block keeps editing on the old base',
    editing,
    [{ type: 'version', passage: moved, touched: false }],
    { state: { ...editing, now: moved } },
  ],
  [
    'a version that rewrites the block keeps the draft and marks it changed',
    editing,
    [{ type: 'version', passage: rewritten, touched: true }],
    { state: { ...editing, now: rewritten, changed: true } },
  ],
  [
    'a later version that leaves a changed block keeps it marked',
    { ...editing, now: rewritten, changed: true },
    [{ type: 'version', passage: { ...rewritten, version: 12n }, touched: false }],
    { state: { ...editing, now: { ...rewritten, version: 12n }, changed: true } },
  ],
  [
    'a version no newer than the one shown is ignored',
    { ...editing, now: moved },
    [{ type: 'version', passage: rewritten, touched: true }],
    { state: { ...editing, now: moved } },
  ],
  [
    'a changed block saves on the old base, for the instance to merge',
    { ...editing, now: rewritten, changed: true },
    [{ type: 'save' }],
    { state: { ...saving, now: rewritten, changed: true }, effect: { kind: 'edit', edit } },
  ],
  [
    'a version that deletes the block keeps the draft where it was, removed',
    editing,
    [{ type: 'version', passage: removed, touched: true }],
    { state: { ...editing, now: removed, changed: true, removed: true } },
  ],
  [
    'a removed block saves only as new text, at the point given',
    { ...editing, now: removed, changed: true, removed: true },
    [{ type: 'save' }, { type: 'saveAsNew', at: { insertAt: 12, before: '\n\n', after: '' }, version: 12n }],
    {
      state: expect.objectContaining({ kind: 'saving', base: { version: 12n, range: { start: 12, end: 12 }, text: '' } }),
      effect: { kind: 'edit', edit: { baseVersion: 12n, range: { start: 12, end: 12 }, oldText: '', newText: '\n\nMy words.' } },
    },
  ],
  [
    'a block put back by a later version is no longer removed',
    { ...editing, now: removed, changed: true, removed: true },
    [{ type: 'version', passage: { ...rewritten, version: 12n }, touched: false }],
    { state: { ...editing, now: { ...rewritten, version: 12n }, changed: true } },
  ],
  ['save as new text is only for a removed block', editing, [{ type: 'saveAsNew', at: { insertAt: 12, before: '', after: '' }, version: 12n }], { state: editing }],
  [
    'typing after a refusal keeps a removed block removed',
    { ...refused, now: removed, changed: true, removed: true },
    [{ type: 'type', text: 'More.' }],
    { state: { ...editing, now: removed, changed: true, removed: true, draft: 'More.' } },
  ],
  [
    'new text is never removed',
    { kind: 'editing', base: removed, now: removed, draft: 'New.', changed: false, around: { before: '', after: '' } },
    [{ type: 'version', passage: { ...removed, version: 12n }, touched: true }],
    { state: { kind: 'editing', base: removed, now: { ...removed, version: 12n }, draft: 'New.', changed: true, around: { before: '', after: '' } } },
  ],
];

const savingCases: Case[] = [
  [
    'a refusal of a save whose block a version deleted meanwhile leaves it removed',
    saving,
    [{ type: 'version', passage: removed, touched: true }, { type: 'reply', reply: { kind: 'refused', reason: 'offline' } }],
    { state: expect.objectContaining({ kind: 'refused', now: removed, changed: true, removed: true }) },
  ],
  ['save while saving is ignored', saving, [{ type: 'save' }], { state: saving }],
  ['cancel while saving is ignored', saving, [{ type: 'cancel' }], { state: saving }],
  ['typing while saving is ignored', saving, [{ type: 'type', text: 'x' }], { state: saving }],
  [
    'saved keeps the text until its version shows',
    saving,
    [{ type: 'reply', reply: { kind: 'saved', version: 11n } }],
    { state: { kind: 'saved', version: 11n, ...field } },
  ],
  [
    'saved, then its own version, closes without marking a change',
    saving,
    [{ type: 'reply', reply: { kind: 'saved', version: 11n } }, { type: 'version', passage: rewritten, touched: true }],
    { state: closed },
  ],
  [
    'a version while saving marks no change before the reply says whose it is',
    saving,
    [{ type: 'version', passage: rewritten, touched: true }],
    { state: { ...saving, now: rewritten, arrived: [{ version: 11n, touched: true }] } },
  ],
  [
    'its own version arriving first closes on the reply',
    saving,
    [{ type: 'version', passage: rewritten, touched: true }, { type: 'reply', reply: { kind: 'saved', version: 11n } }],
    { state: closed },
  ],
  [
    "another's version arriving first keeps waiting for the save's own",
    saving,
    [{ type: 'version', passage: rewritten, touched: true }, { type: 'reply', reply: { kind: 'saved', version: 12n } }],
    { state: { kind: 'saved', version: 12n, ...field, now: rewritten } },
  ],
  [
    'saved ignores versions before its own',
    { kind: 'saved', version: 12n, ...field },
    [{ type: 'version', passage: moved, touched: false }],
    { state: { kind: 'saved', version: 12n, ...field, now: moved } },
  ],
  [
    'sent to the agent closes the field',
    saving,
    [{ type: 'reply', reply: { kind: 'sentToAgent', thread: 7n } }],
    { state: { kind: 'sentToAgent', thread: 7n } },
  ],
  [
    'refused as a conflict on a version older than one that arrived takes the passage the page maps forward',
    saving,
    [
      { type: 'version', passage: later, touched: true },
      { type: 'reply', reply: { kind: 'conflict', current } },
      { type: 'version', passage: later, touched: true },
    ],
    { state: { kind: 'conflict', thread: undefined, started: 'Old words.', mine: 'My words.', current: later, opened } },
  ],
  ['typing while saved is ignored', { kind: 'saved', version: 11n, ...field }, [{ type: 'type', text: 'x' }], { state: { kind: 'saved', version: 11n, ...field } }],
  ['cancel while saved closes', { kind: 'saved', version: 11n, ...field }, [{ type: 'cancel' }], { state: closed }],
  ['cancel after a conflict went to the agent closes', { kind: 'sentToAgent', thread: 7n }, [{ type: 'cancel' }], { state: closed }],
  [
    'refused as a conflict settles by hand, without a thread, keeping what the field opened on',
    saving,
    [{ type: 'reply', reply: { kind: 'conflict', current } }],
    { state: { kind: 'conflict', thread: undefined, started: 'Old words.', mine: 'My words.', current, opened } },
  ],
  [
    'refused as a conflict keeps the thread a save from a conflict resolves, conflicted again',
    { ...saving, base: current, now: current, resolves: 7n },
    [{ type: 'reply', reply: { kind: 'conflict', current: later } }],
    { state: { kind: 'conflict', thread: 7n, started: 'Their words.', mine: 'My words.', current: later, again: true } },
  ],
  [
    "refused as a conflict, new text's conflict holds it with its blank lines",
    { ...saving, base: { version: 10n, range: { start: 5, end: 5 }, text: '' }, draft: 'New.', around: { before: '\n\n', after: '' } },
    [{ type: 'reply', reply: { kind: 'conflict', current } }],
    {
      state: {
        kind: 'conflict',
        thread: undefined,
        started: '',
        mine: '\n\nNew.',
        current,
        opened: { block: 'paragraph', base: { version: 10n, range: { start: 5, end: 5 }, text: '' }, around: { before: '\n\n', after: '' }, draft: 'New.' },
      },
    },
  ],
  [
    'refused leaves the field open with the draft and the reason',
    saving,
    [{ type: 'reply', reply: { kind: 'refused', reason: 'too big' } }],
    { state: refused },
  ],
  [
    'refused marks the block changed by a version that arrived while saving',
    saving,
    [{ type: 'version', passage: rewritten, touched: true }, { type: 'reply', reply: { kind: 'refused', reason: 'too big' } }],
    { state: { ...refused, now: rewritten, changed: true } },
  ],
  ['a reply when not saving is ignored', editing, [{ type: 'reply', reply: { kind: 'saved', version: 11n } }], { state: editing }],
];

const refusedCases: Case[] = [
  ['typing after a refusal edits again', refused, [{ type: 'type', text: 'Less.' }], { state: { ...editing, draft: 'Less.' } }],
  ['saving after a refusal tries again', refused, [{ type: 'save' }], { state: saving, effect: { kind: 'edit', edit } }],
  ['cancel after a refusal', refused, [{ type: 'cancel' }], { state: closed }],
  [
    'a version after a refusal marks the block changed',
    refused,
    [{ type: 'version', passage: rewritten, touched: true }],
    { state: { ...refused, now: rewritten, changed: true } },
  ],
];

const conflictCases: Case[] = [
  [
    "Keep mine saves the owner's text over the current passage, resolving the thread",
    conflict,
    [{ type: 'keepMine' }],
    {
      state: { kind: 'saving', arrived: [], base: current, now: current, draft: 'My words.', changed: false, resolves: 7n },
      effect: { kind: 'edit', edit: { ...onCurrent, newText: 'My words.', resolves: 7n } },
    },
  ],
  [
    'Keep mine without a thread saves a plain edit',
    byHand,
    [{ type: 'keepMine' }],
    { state: expect.objectContaining({ kind: 'saving' }), effect: { kind: 'edit', edit: { ...onCurrent, newText: 'My words.' } } },
  ],
  [
    'Keep mine of the text the passage already has resolves the thread alone',
    { ...conflict, mine: 'Their words.' },
    [{ type: 'keepMine' }],
    { state: closed, effect: { kind: 'resolve', thread: 7n } },
  ],
  ['Take theirs resolves the thread', conflict, [{ type: 'takeTheirs' }], { state: closed, effect: { kind: 'resolve', thread: 7n } }],
  ['Take theirs without a thread closes', byHand, [{ type: 'takeTheirs' }], { state: closed }],
  ["Merge by hand opens the field on the owner's text", conflict, [{ type: 'mergeByHand' }], { state: { ...conflict, merging: 'My words.' } }],
  [
    'Merge by hand, typed and saved, resolves the thread',
    conflict,
    [{ type: 'mergeByHand' }, { type: 'type', text: 'Our words.' }, { type: 'save' }],
    {
      state: expect.objectContaining({ kind: 'saving', resolves: 7n }),
      effect: { kind: 'edit', edit: { ...onCurrent, newText: 'Our words.', resolves: 7n } },
    },
  ],
  [
    'Merge by hand without a thread saves a plain edit',
    byHand,
    [{ type: 'mergeByHand' }, { type: 'type', text: 'Our words.' }, { type: 'save' }],
    { state: expect.objectContaining({ kind: 'saving' }), effect: { kind: 'edit', edit: { ...onCurrent, newText: 'Our words.' } } },
  ],
  ['typing before Merge by hand is ignored', conflict, [{ type: 'type', text: 'x' }], { state: conflict }],
  ['saving before Merge by hand is ignored', conflict, [{ type: 'save' }], { state: conflict }],
  ['cancel closes, leaving the thread', conflict, [{ type: 'cancel' }], { state: closed }],
  ['a new version updates the current passage', conflict, [{ type: 'version', passage: later, touched: true }], { state: { ...conflict, current: later } }],
  [
    'Keep mine after a new version saves on it',
    conflict,
    [{ type: 'version', passage: later, touched: false }, { type: 'keepMine' }],
    {
      state: expect.objectContaining({ kind: 'saving' }),
      effect: { kind: 'edit', edit: { baseVersion: 13n, range: later.range, oldText: 'Their words.', newText: 'My words.', resolves: 7n } },
    },
  ],
  [
    'Merge by hand after a new version saves on it',
    conflict,
    [{ type: 'mergeByHand' }, { type: 'version', passage: later, touched: true }, { type: 'save' }],
    {
      state: expect.objectContaining({ kind: 'saving' }),
      effect: { kind: 'edit', edit: { baseVersion: 13n, range: later.range, oldText: 'Their words.', newText: 'My words.', resolves: 7n } },
    },
  ],
  ['conflict actions outside a conflict are ignored', editing, [{ type: 'keepMine' }, { type: 'takeTheirs' }, { type: 'mergeByHand' }], { state: editing }],
];

const closedCases: Case[] = [
  ['a version while closed is ignored', closed, [{ type: 'version', passage: moved, touched: true }], { state: closed }],
  ['save while closed is ignored', closed, [{ type: 'save' }], { state: closed }],
];

describe('reduce', () => {
  it.each([...opening, ...editingCases, ...savingCases, ...refusedCases, ...conflictCases, ...closedCases])('%s', (_, state, events, step) => {
    expect(run(state, ...events)).toEqual(step);
  });
});

describe('tracked', () => {
  it('is the passage a version maps forward', () => {
    expect(tracked({ ...editing, now: moved })).toBe(moved);
    expect(tracked(saving)).toBe(base);
    expect(tracked(conflict)).toBe(current);
    expect(tracked(closed)).toBeUndefined();
    expect(tracked({ kind: 'sentToAgent', thread: 7n })).toBeUndefined();
  });
});
