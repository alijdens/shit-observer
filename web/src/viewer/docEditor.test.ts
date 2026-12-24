// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { insertionAt, type SourceRange } from '../editor/blockAt';
import type { EditorState } from '../editor/editor';
import { editorPage, followed, settleable, stepped, versionEvent, viewed } from './docEditor';

const v10 = '# Spec\n\nFirst.\n\nOld words.\n\nLast.\n';
const lines = 'First.\n\nOld\nwords.\n\nLast.\n';

// The range of text in source, or the point after it when text ends in '|'.
function rangeOf(source: string, text: string): SourceRange {
  if (text.endsWith('|')) {
    const point = source.indexOf(text.slice(0, -1)) + text.length - 1;
    return { start: point, end: point };
  }
  const start = source.indexOf(text);
  return { start, end: start + text.length };
}

describe('settleable', () => {
  const base = { version: 10n, range: { start: 0, end: 6 }, text: '# Spec' };
  const editing = (draft: string): EditorState => ({ kind: 'editing', block: 'heading', base, now: base, draft, changed: false });
  const page = (editor: EditorState, hidden: boolean) => ({ ...editorPage({ number: 10n, hash: '', recordedAt: new Date(0), content: v10, placements: [] }), editor, hidden });

  it('is so for a field put away with Escape only while it holds no draft', () => {
    expect(settleable(page(editing('# Spec'), true))).toBe(true);
    expect(settleable(page(editing('# Spec, edited'), true))).toBe(false);
    expect(settleable(page(editing('# Spec'), false))).toBe(false);
  });
});

describe('versionEvent', () => {
  it.each<[string, string, string, string, string, boolean]>([
    ['moves a passage with the text before it', v10, 'Old words.', '# Spec\n\nFirst, longer.\n\nOld words.\n\nLast.\n', 'Old words.', false],
    ['takes in the new text of a block rewritten whole', v10, 'Old words.', '# Spec\n\nFirst.\n\nTheir words.\n\nLast.\n', 'Their words.', true],
    ['takes in a changed line of a block, without its line break', lines, 'Old\nwords.', 'First.\n\nOld\ntheir words.\n\nLast.\n', 'Old\ntheir words.', true],
    ['maps a deleted block to the point where it was, holding nothing', v10, 'Old words.', '# Spec\n\nFirst.\n\nLast.\n', '# Spec\n\nFirst.\n\n|', true],
    ['keeps the point new text goes a point', v10, '# Spec\n\n|', '# Spec, longer\n\nFirst.\n\nOld words.\n\nLast.\n', '# Spec, longer\n\n|', false],
    ['keeps a point before a block rewritten after it', v10, '# Spec\n\nFirst.\n\n|', '# Spec\n\nFirst.\n\nTheir words.\n\nLast.\n', '# Spec\n\nFirst.\n\n|', false],
    ['moves a point in a changed line after it', v10, '# Spec\n\nFirst.|', '# Spec\n\nFirst, longer.\n\nOld words.\n\nLast.\n', '# Spec\n\nFirst, longer.\n|', true],
  ])('%s', (_, older, was, newer, is, touched) => {
    const range = rangeOf(older, was);
    const mapped = rangeOf(newer, is);
    const doc = { number: 11n, hash: '', recordedAt: new Date(0), content: newer, placements: [] };
    expect(versionEvent({ version: 10n, range, text: older.slice(range.start, range.end) }, older, doc)).toEqual({
      type: 'version',
      passage: { version: 11n, range: mapped, text: newer.slice(mapped.start, mapped.end) },
      touched,
    });
  });
});

describe('whether the field is edited as the doc reads', () => {
  const source = '# Spec\n\nFirst words.\n\n| a |\n| - |\n| b |\n\n![logo](logo.png) Last.\n';
  const version = (number: bigint, content: string) => ({ number, hash: '', recordedAt: new Date(0), content, placements: [] });
  const block = (kind: 'paragraph' | 'heading' | 'table', text: string) => ({ kind, range: rangeOf(source, text), text });
  const opened = (b: ReturnType<typeof block>, view: 'rendered' | 'source' = 'rendered', draft?: string) =>
    stepped(editorPage(version(1n, source), view), { type: 'open', block: b, version: 1n, draft }).page;

  it('is decided as it opens, from the block and the draft kept, in the rendered view alone', () => {
    expect(opened(block('paragraph', 'First words.')).rendered).toBe(true);
    expect(opened(block('heading', '# Spec')).rendered).toBe(true);
    expect(opened(block('table', '| a |\n| - |\n| b |')).rendered).toBe(false);
    expect(opened(block('paragraph', '![logo](logo.png) Last.')).rendered).toBe(false);
    expect(opened(block('paragraph', 'First words.'), 'rendered', 'First ![x](x.png)').rendered).toBe(false);
    expect(opened(block('paragraph', 'First words.'), 'source').rendered).toBe(false);
  });

  it('is decided for new text as it opens, from the draft kept, in the rendered view alone', () => {
    const add = (view: 'rendered' | 'source', draft?: string, at = source) =>
      stepped(editorPage(version(1n, at), view), { type: 'open', block: insertionAt(at, 0, 'after'), version: 1n, draft }).page.rendered;
    expect(add('rendered')).toBe(true);
    expect(add('rendered', 'New **words**.')).toBe(true);
    expect(add('rendered', '```mermaid\ngraph TD\n```')).toBe(true);
    expect(add('rendered', '| a |\n| - |')).toBe(false);
    expect(add('source')).toBe(false);
    // After a nested item, the marker and what follows leaving the list are at its indent.
    const list = '- a\n  - b\n';
    const item = (draft?: string) =>
      stepped(editorPage(version(1n, list)), { type: 'open', block: insertionAt(list, list.indexOf('b'), 'after'), version: 1n, draft }).page.rendered;
    expect(item()).toBe(true);
    expect(item('  - c\n  - d')).toBe(true);
    expect(item('  - c\n\n  Left the list.')).toBe(true);
  });

  it('stays as the owner types and as the agent changes the block, whatever they write', () => {
    let page = opened(block('paragraph', 'First words.'));
    page = stepped(page, { type: 'type', text: 'First ![x](x.png)' }).page;
    page = followed(page, version(2n, source.replace('First words.', 'First <b>words</b>.')));
    expect(page.rendered).toBe(true);
  });

  it('is decided again as the view changes, from the draft as it is then', () => {
    let page = opened(block('paragraph', 'First words.'));
    page = viewed(page, 'source');
    expect(page.rendered).toBe(false);
    page = viewed(stepped(page, { type: 'type', text: 'First **words**.' }).page, 'rendered');
    expect(page.rendered).toBe(true);
    page = viewed(viewed(stepped(page, { type: 'type', text: 'First ![x](x.png)' }).page, 'source'), 'rendered');
    expect(page.rendered).toBe(false);
  });

  it('is the source on a conflict to settle by hand, and after it', () => {
    let page = stepped(opened(block('paragraph', 'First words.')), { type: 'type', text: 'Mine.' }).page;
    page = stepped(page, { type: 'save' }).page;
    const current = { version: 2n, range: rangeOf(source, 'First words.'), text: 'Theirs.' };
    page = stepped(page, { type: 'reply', reply: { kind: 'conflict', current } }).page;
    expect(page.rendered).toBe(false);
    expect(stepped(page, { type: 'keepMine' }).page.rendered).toBe(false);
  });
});

describe('followed, once a version deleted the field’s block', () => {
  const version = (number: bigint, content: string) => ({ number, hash: '', recordedAt: new Date(0), content, placements: [] });
  const paragraphs = 'A.\n\nB.\n\nC.\n\nD.\n';
  const list = '- a\n- b\n- c\n- d\n';

  // The field opened on block, typed in, and then each version followed in turn.
  function field(opened: string, block: string, ...versions: string[]) {
    const open = { kind: 'paragraph' as const, range: rangeOf(opened, block), text: block };
    let page = stepped(editorPage(version(1n, opened)), { type: 'open', block: open, version: 1n, draft: 'Mine.' }).page;
    versions.forEach((content, i) => (page = followed(page, version(BigInt(i + 2), content))));
    return page.editor;
  }

  it.each<[string, string, string, string, string, string]>([
    ['the block after it is revised', paragraphs, 'B.', 'A.\n\nC.\n\nD.\n', 'A.\n\nC revised.\n\nD.\n', 'A.\n\n|'],
    ['the block before it is revised', paragraphs, 'B.', 'A.\n\nC.\n\nD.\n', 'A revised.\n\nC.\n\nD.\n', 'A revised.\n\n|'],
    ['another block is added there', paragraphs, 'B.', 'A.\n\nC.\n\nD.\n', 'A.\n\nNew.\n\nC.\n\nD.\n', 'A.\n\n|'],
    ['the list item after it is revised', list, '- b', '- a\n- c\n- d\n', '- a\n- c revised\n- d\n', '- a\n|'],
  ])('stays removed, at its point, when %s', (_, opened, block, without, later, at) => {
    expect(field(opened, block, without, later)).toMatchObject({ now: { version: 3n, range: rangeOf(later, at), text: '' }, removed: true });
  });

  it('is in the block again once a version puts it back, the next one revised with it', () => {
    const back = 'A.\n\nB.\n\nC revised.\n\nD.\n';
    const e = field(paragraphs, 'B.', 'A.\n\nC.\n\nD.\n', 'A.\n\nC revised.\n\nD.\n', back);
    expect(e).toMatchObject({ now: { version: 4n, range: rangeOf(back, 'B.'), text: 'B.' }, draft: 'Mine.' });
    expect(e).not.toHaveProperty('removed');
  });
});
