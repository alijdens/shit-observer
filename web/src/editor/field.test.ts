import { describe, expect, it } from 'vitest';

import { closed, reduce, type EditorEvent, type EditorState } from './editor';
import { fieldOf } from './field';

const SOURCE = 'Intro.\n\nThe relay keeps state.\n';
const block = { kind: 'paragraph' as const, range: { start: 8, end: 30 }, text: 'The relay keeps state.' };

function run(...events: EditorEvent[]): EditorState {
  return events.reduce((s, e) => reduce(s, e).state, closed);
}

describe('fieldOf', () => {
  const open: EditorEvent = { type: 'open', block, version: 1n };
  const moved = { version: 2n, range: { start: 15, end: 37 }, text: block.text };

  it('shows the field open where the block is now, with the draft and the strip’s state', () => {
    expect(fieldOf(run(open, { type: 'type', text: 'The relay keeps no state.' }))).toEqual({
      range: block.range,
      text: block.text,
      block: 'paragraph',
      draft: 'The relay keeps no state.',
      state: 'editing',
    });
    expect(fieldOf(run(open, { type: 'version', passage: moved, touched: false }))).toMatchObject({ range: moved.range, state: 'editing' });
    const saving = run(open, { type: 'type', text: 'x' }, { type: 'save' });
    expect(fieldOf(saving)).toMatchObject({ draft: 'x', state: 'saving' });
    expect(fieldOf(reduce(saving, { type: 'reply', reply: { kind: 'saved', version: 2n } }).state)).toMatchObject({ draft: 'x', state: 'saving' });
    expect(fieldOf(reduce(saving, { type: 'reply', reply: { kind: 'refused', reason: 'too big' } }).state)).toMatchObject({
      draft: 'x',
      state: 'refused',
      reason: 'too big',
    });
  });

  it('shows a field whose block a version deleted as removed, where it was, whatever a save said before', () => {
    const removed = { type: 'version' as const, passage: { version: 2n, range: { start: 8, end: 8 }, text: '' }, touched: true };
    const expected = { range: { start: 8, end: 8 }, text: '', block: 'paragraph', draft: 'x', state: 'removed' };
    expect(fieldOf(run(open, { type: 'type', text: 'x' }, removed))).toEqual(expected);
    const refused = run(open, { type: 'type', text: 'x' }, { type: 'save' }, { type: 'reply', reply: { kind: 'refused', reason: 'too big' } }, removed);
    expect(fieldOf(refused)).toEqual(expected);
  });

  it('names no kind for new text', () => {
    const shown = fieldOf(run({ type: 'open', block: { insertAt: SOURCE.length, before: '\n\n', after: '' }, version: 1n }));
    expect(shown).toEqual({ range: { start: SOURCE.length, end: SOURCE.length }, text: '', draft: '', state: 'editing' });
  });

  it('shows none while closed, sent to the agent or settling a conflict', () => {
    expect(fieldOf(closed)).toBeUndefined();
    expect(fieldOf({ kind: 'sentToAgent', thread: 3n })).toBeUndefined();
    expect(fieldOf(run({ type: 'openConflict', thread: 3n, started: 'a', mine: 'b', current: { version: 2n, range: { start: 0, end: 1 }, text: 'c' } }))).toBeUndefined();
  });
});
