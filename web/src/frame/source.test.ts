import { beforeEach, describe, expect, it } from 'vitest';

import { LINE_CLASS, renderSource, type SourceView } from './source';

const REMOVED = 'removed';

let root: HTMLElement;

function show(source: string, changes: Parameters<typeof renderSource>[1] = []): SourceView {
  const v = renderSource(source, changes, document, REMOVED);
  root.replaceChildren(v.fragment);
  return v;
}

const rows = () => [...root.children].map((e) => (e.classList.contains(LINE_CLASS) ? e.textContent : `${REMOVED}: ${e.textContent}`));

beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement('article');
  document.body.append(root);
});

describe('the source view', () => {
  it('shows a row per line, the final line break starting none', () => {
    const v = show('# Title\n\nText.\r\nLast.\n');
    expect(rows()).toEqual(['# Title', '', 'Text.', 'Last.']);
    expect(v.digits).toBe(1);
    expect(show('a\n'.repeat(120)).digits).toBe(3);
  });

  it('shows markup as text, never as elements', () => {
    const source = '<script>window.ran = 1</script>\n<img src="data:," onerror="window.ran = 2">\n**bold** &amp;\n';
    show(source);
    expect(root.querySelectorAll(`:scope > :not(.${LINE_CLASS})`)).toHaveLength(0);
    expect(root.querySelectorAll(`.${LINE_CLASS} *`)).toHaveLength(0);
    expect(rows()).toEqual(source.split('\n').slice(0, -1));
  });

  it('maps selections and source ranges one to one, across lines', () => {
    const source = 'First line.\r\nSecond line.\n\nThird.';
    const { map } = show(source);
    const lines = [...root.children].map((e) => e.firstChild as Text);
    const r = document.createRange();
    r.setStart(lines[0], 6);
    r.setEnd(lines[3], 3);
    const s = map.toSource(r)!;
    expect(source.slice(s.start, s.end)).toBe('line.\r\nSecond line.\n\nThi');

    const start = source.indexOf('line.\r');
    expect(map.toRange(start, source.indexOf('Second') + 6, document)!.range.toString()).toBe('line.Second');
  });

  it('shows removed passages before the line they were in front of, the last after the last line', () => {
    const source = 'One.\nTwo.\nThree.';
    const v = show(source, [
      { id: 'c0', start: source.indexOf('Two.'), end: source.indexOf('Three.'), removed: 'Old two.\nMore.\n' },
      { id: 'c1', start: source.length, end: source.length, removed: 'Gone.\n' },
      { id: 'c2', start: 0, end: 5, removed: '' },
    ]);
    expect(rows()).toEqual(['One.', `${REMOVED}: Old two.\nMore.`, 'Two.', 'Three.', `${REMOVED}: Gone.`]);
    expect([...v.removed.keys()]).toEqual(['c0', 'c1']);
  });
});
