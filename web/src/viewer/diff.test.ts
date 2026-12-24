// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { alignDocs, changeHolding, diffDocs, diffPassages, keptAfter, mapEndForward, mapForward, markChanges, type DocChange, type TextRun } from './diff';

// Each change as the newer text it holds and the older text it replaced.
function shown(newer: string, changes: DocChange[]) {
  return changes.map((c) => ({ added: newer.slice(c.start, c.end), removed: c.removed }));
}

describe('diffDocs', () => {
  it('finds nothing between equal docs', () => {
    expect(diffDocs('# Title\n\nText\n', '# Title\n\nText\n')).toEqual([]);
    expect(diffDocs('', '')).toEqual([]);
  });

  it('gives each changed passage with the lines it replaced', () => {
    const older = '# Title\n\nFirst para.\n\nSecond para.\n\nThird para.\n';
    const newer = '# Title\n\nFirst para, revised.\n\nSecond para.\n\nThird para.\nAn added line.\n';
    expect(shown(newer, diffDocs(older, newer))).toEqual([
      { added: 'First para, revised.\n', removed: 'First para.\n' },
      { added: 'An added line.\n', removed: '' },
    ]);
  });

  it('places removed lines where they were, with an empty range', () => {
    const newer = 'a\nc\n';
    expect(diffDocs('a\nb\nc\n', newer)).toEqual([{ start: 2, end: 2, removed: 'b\n' }]);
    expect(diffDocs('a\nb\n', 'a\n')).toEqual([{ start: 2, end: 2, removed: 'b\n' }]);
    expect(diffDocs('gone\nkept\n', 'kept\n')).toEqual([{ start: 0, end: 0, removed: 'gone\n' }]);
  });

  it('counts a last line without a line break', () => {
    const newer = 'a\nb2';
    expect(shown(newer, diffDocs('a\nb', newer))).toEqual([{ added: 'b2', removed: 'b' }]);
    expect(shown('x', diffDocs('', 'x'))).toEqual([{ added: 'x', removed: '' }]);
  });

  it('keeps the lines a shortest edit keeps, inside the changed middle too', () => {
    const older = ['keep', 'one', 'mid', 'two', 'keep'].join('\n') + '\n';
    const newer = ['keep', 'ONE', 'mid', 'new', 'two', 'keep'].join('\n') + '\n';
    expect(shown(newer, diffDocs(older, newer))).toEqual([
      { added: 'ONE\n', removed: 'one\n' },
      { added: 'new\n', removed: '' },
    ]);
  });

  it('leaves out changes to blank space alone', () => {
    const newer = 'a\n\n\nb\nc\n';
    expect(shown(newer, diffDocs('a\n\nb\n', newer))).toEqual([{ added: 'c\n', removed: '' }]);
  });

  it('counts offsets in UTF-16 code units', () => {
    const newer = '😀 one\nnew\n';
    expect(diffDocs('😀 one\nold\n', newer)).toEqual([{ start: 7, end: 11, removed: 'old\n' }]);
    expect(newer.slice(7, 11)).toBe('new\n');
  });

  it('makes the middle of a doc rewritten past the edit bound one change', () => {
    // Every other line changed: 1200 lines added and removed, past the bound.
    const doc = (word: string) =>
      ['top', ...Array.from({ length: 600 }, (_, i) => [`${word} ${i}`, `kept ${i}`]).flat(), 'bottom'].join('\n') + '\n';
    const older = doc('old');
    const newer = doc('new');
    const changes = diffDocs(older, newer);
    expect(changes).toHaveLength(1);
    // Between the lines both start and end with.
    const tail = 'kept 599\nbottom\n'.length;
    expect(changes[0].removed).toBe(older.slice('top\n'.length, older.length - tail));
    expect(newer.slice(changes[0].start, changes[0].end)).toBe(newer.slice('top\n'.length, newer.length - tail));
  });

  it('finds each change in a long doc with a few', () => {
    const base = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
    const next = [...base];
    next[100] = 'changed 100';
    next.splice(4000, 1);
    const older = base.join('\n') + '\n';
    const newer = next.join('\n') + '\n';
    expect(shown(newer, diffDocs(older, newer))).toEqual([
      { added: 'changed 100\n', removed: 'line 100\n' },
      { added: '', removed: 'line 4000\n' },
    ]);
  });
});

describe('alignDocs and mapForward', () => {
  // Where the text at at in older is in newer.
  const mapped = (older: string, newer: string, at: number) => mapForward(alignDocs(older, newer), at);

  it('give every change, blank space included, as where it was and where it is', () => {
    const older = 'a\n\nb\nc\n';
    const newer = 'a\n\n\nb\nC\n';
    expect(alignDocs(older, newer)).toEqual([
      { from: 3, to: 3, start: 3, end: 4 },
      { from: 5, to: 7, start: 6, end: 8 },
    ]);
    expect(alignDocs(older, older)).toEqual([]);
  });

  it('map kept text to where it is now, past lines added and removed before it', () => {
    const older = 'one\ntwo\nkept line\n';
    const at = older.indexOf('line');
    for (const newer of ['zero\none\ntwo\nkept line\n', 'two\nkept line\n', 'one\n\ntwo\nkept line\n', 'ONE\nTWO\nTHREE\nkept line\n']) {
      expect(newer.slice(mapped(older, newer, at).at)).toBe('line\n');
      expect(mapped(older, newer, at).changed).toBeUndefined();
    }
  });

  it('map text after lines added right before it to that text, not to the lines added', () => {
    const older = 'one\nkept\n';
    const newer = 'one\nadded\nkept\n';
    expect(mapped(older, newer, older.indexOf('kept'))).toEqual({ at: newer.indexOf('kept') });
  });

  it('map changed or removed text to the first text after it that was kept, with the change', () => {
    const older = 'one\ntwo words\nthree\n';
    const at = older.indexOf('words');
    const rewritten = 'one\nother words, longer\nthree\n';
    expect(mapped(older, rewritten, at)).toEqual({ at: rewritten.indexOf('three'), changed: { from: 4, to: 14, start: 4, end: 24 } });
    const removed = 'one\nthree\n';
    expect(mapped(older, removed, at)).toEqual({ at: removed.indexOf('three'), changed: { from: 4, to: 14, start: 4, end: 4 } });
    // Nothing kept after it: the doc's end.
    expect(mapped(older, 'one\n', older.indexOf('three'))).toMatchObject({ at: 4 });
  });

  it('find the first text kept after a change, past blank lines and the changes next to it', () => {
    const older = 'one\n\ntwo\n\nthree\n\nfour\n';
    const kept = (newer: string) => {
      const edits = alignDocs(older, newer);
      const next = keptAfter(edits, older, edits[0]);
      return next && [older.slice(next.from), newer.slice(next.at)];
    };
    expect(kept('one\n\nTWO\n\nthree\n\nfour\n')).toEqual(['three\n\nfour\n', 'three\n\nfour\n']);
    expect(kept('one\n\nthree\n\nfour\n')).toEqual(['three\n\nfour\n', 'three\n\nfour\n']);
    expect(kept('one\n\nTWO\n\nTHREE\n\nfour\n')).toEqual(['four\n', 'four\n']);
    expect(kept('one\n\ntwo\n\nthree\n\nFOUR\n')).toBeUndefined();
  });

  it('leave text before every change where it is', () => {
    expect(mapped('one\ntwo\n', 'one\nTWO\n', 2)).toEqual({ at: 2 });
  });

  it('map a range’s end where a change starts to before the change, and one inside it to its end', () => {
    const older = 'one\ntwo\nthree\n';
    const newer = 'one\nTWO, longer\nthree\n';
    const edits = alignDocs(older, newer);
    expect(mapEndForward(edits, older.indexOf('two'))).toBe(newer.indexOf('TWO'));
    expect(mapEndForward(edits, older.indexOf('wo'))).toBe(newer.indexOf('three'));
    expect(mapEndForward(edits, older.indexOf('three') + 2)).toBe(newer.indexOf('three') + 2);
  });
});

describe('changeHolding', () => {
  // The change of older to newer that holds text, a passage of newer.
  function holding(older: string, newer: string, text: string) {
    const start = newer.indexOf(text);
    return changeHolding(diffDocs(older, newer), newer, start, start + text.length);
  }

  it('is the one on a passage’s lines, in the middle of several changes', () => {
    const older = 'One.\n\nA long line, of which the old words are the passage.\n\nThree.\n\nFour.\n';
    const newer = 'One, new.\n\nA long line, of which the new words are the passage.\n\nThree.\n\nFour, new.\n';
    expect(diffDocs(older, newer)).toHaveLength(3);
    expect(holding(older, newer, 'the new words')).toBe(1);
  });

  it('is the one on any of the lines a passage spans, not one ending where it starts', () => {
    const older = 'One.\nTwo.\nThree.\nFour.\n';
    const newer = 'One, new.\nTwo.\nThree, new.\nFour.\n';
    expect(holding(older, newer, 'Two.\nThree, new.')).toBe(1);
  });

  it('is the one that only removed lines of a passage: inside it, its first or its last', () => {
    const older = 'One.\n\nA.\nB.\nC.\n\nLast.\n';
    expect(holding(older, 'One, new.\n\nA.\nC.\n\nLast, new.\n', 'A.\nC.')).toBe(1);
    expect(holding(older, 'One, new.\n\nB.\nC.\n\nLast, new.\n', 'B.\nC.')).toBe(1);
    expect(holding(older, 'One, new.\n\nA.\nB.\n\nLast, new.\n', 'A.\nB.')).toBe(1);
  });

  it('is the one on the line before, when a passage’s first words went with that line’s end', () => {
    const older = 'One.\n\nText before, and the passage starts\nand goes on here.\n\nLast.\n';
    const newer = 'One, new.\n\nText before.\nand goes on here.\n\nLast, new.\n';
    expect(holding(older, newer, 'and goes on here.')).toBe(1);
  });

  // The change of older to newer for the point at text, the first word left after a removed passage.
  function before(older: string, newer: string, text: string) {
    const at = text ? newer.indexOf(text) : newer.length;
    return changeHolding(diffDocs(older, newer), newer, at, at);
  }

  it('is, for the point where a passage was removed, the one on its line or the lines removed before it', () => {
    const older = 'One.\n\nRemoved words. Kept.\n\nGone line.\n\n- Next.\n\nLast.\n';
    const words = 'One, new.\n\nKept.\n\nGone line.\n\n- Next.\n\nLast, new.\n';
    expect(diffDocs(older, words)).toHaveLength(3);
    expect(before(older, words, 'Kept.')).toBe(1);

    // The lines went from before the line's start, and the point is past its list marker.
    const lines = 'One, new.\n\nRemoved words. Kept.\n\n- Next.\n\nLast, new.\n';
    expect(diffDocs(older, lines)).toHaveLength(3);
    expect(before(older, lines, 'Next.')).toBe(1);

    // With nothing left after them.
    const cut = 'One, new.\n\nRemoved words. Kept.\n';
    expect(diffDocs(older, cut)).toHaveLength(2);
    expect(before(older, cut, '')).toBe(1);
  });

  it('is none for a point before every change', () => {
    expect(before('One.\n\nTwo.\n', 'One.\n\nTwo, new.\n', 'One.')).toBe(-1);
  });

  it('is none when no change is on the passage’s lines or next to them', () => {
    const older = 'One.\n\nTwo.\n\nThree.\n';
    const newer = 'One, new.\n\nTwo.\n\nThree, new.\n';
    expect(diffDocs(older, newer)).toHaveLength(2);
    expect(holding(older, newer, 'Two')).toBe(-1);
    expect(changeHolding([], older, 0, 4)).toBe(-1);
  });

  it('is none for a passage that ends with its line’s break, when the change is past the next line', () => {
    const older = 'One.\nTwo.\nThree.\n';
    const newer = 'One.\nTwo.\nThree, new.\n';
    expect(holding(older, newer, 'One.\n')).toBe(-1);
  });
});

describe('diffPassages', () => {
  // Each text with its changed runs in brackets, checking first that the runs concatenate back to it.
  function marked(older: string, newer: string) {
    const d = diffPassages(older, newer);
    const show = (text: string, runs: TextRun[]) => {
      expect(runs.map((r) => r.text).join('')).toBe(text);
      return runs.map((r) => (r.changed ? `[${r.text}]` : r.text)).join('');
    };
    return { older: show(older, d.older), newer: show(newer, d.newer) };
  }

  it('marks a replaced word on both sides', () => {
    expect(marked('The quick fox jumps.', 'The slow fox jumps.')).toEqual({
      older: 'The [quick] fox jumps.',
      newer: 'The [slow] fox jumps.',
    });
  });

  it('marks inserted words alone, leaving the older text unmarked', () => {
    expect(marked('Keep it short.', 'Keep it very short and clear.')).toEqual({
      older: 'Keep it short.',
      newer: 'Keep it [very] short [and clear].',
    });
  });

  it('keeps punctuation marks apart from words', () => {
    expect(marked('Built for speed.', 'Built for speed and simplicity.')).toEqual({
      older: 'Built for speed.',
      newer: 'Built for speed [and simplicity].',
    });
    expect(marked('Hello, world!', 'Hello world!')).toEqual({
      older: 'Hello[,] world!',
      newer: 'Hello world!',
    });
  });

  it('marks a sentence replaced whole', () => {
    expect(marked('First one. Old words went away. Last one.', 'First one. A fresh line came in. Last one.')).toEqual({
      older: 'First one. [Old words went away]. Last one.',
      newer: 'First one. [A fresh line came in]. Last one.',
    });
    expect(marked('Gone entirely.', 'Something else!')).toEqual({
      older: '[Gone entirely.]',
      newer: '[Something else!]',
    });
  });

  it('finds no change in re-wrapped text', () => {
    expect(marked('one two\nthree four', 'one two three\n  four')).toEqual({
      older: 'one two\nthree four',
      newer: 'one two three\n  four',
    });
    expect(marked('one\r\ntwo', 'one two')).toEqual({ older: 'one\r\ntwo', newer: 'one two' });
  });

  it('marks a blank line added or removed', () => {
    expect(marked('One para. Two.', 'One para.\n\nTwo.')).toEqual({
      older: 'One para.[ ]Two.',
      newer: 'One para.[\n\n]Two.',
    });
  });

  it('gives identical text as one unchanged run', () => {
    expect(diffPassages('Same text.\n', 'Same text.\n')).toEqual({
      older: [{ text: 'Same text.\n', changed: false }],
      newer: [{ text: 'Same text.\n', changed: false }],
    });
    expect(diffPassages('', '')).toEqual({ older: [], newer: [] });
  });

  it('keeps an emoji sequence one token', () => {
    expect(marked('👩‍💻 rocks', '👩‍🔬 rocks')).toEqual({ older: '[👩‍💻] rocks', newer: '[👩‍🔬] rocks' });
  });

  it('gives each text as one changed run past the edit limit', () => {
    const removed = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
    expect(marked(`${removed(1000)} kept`, 'kept').newer).toBe('kept');
    expect(diffPassages(`${removed(1001)} kept`, 'kept')).toEqual({
      older: [{ text: `${removed(1001)} kept`, changed: true }],
      newer: [{ text: 'kept', changed: true }],
    });
  });
});

describe('markChanges', () => {
  // The runs as text, removed ones in [-…-] and added ones in {+…+}.
  const shownMarks = (older: string, newer: string) =>
    markChanges(older, newer)
      .map((r) => (r.mark === 'removed' ? `[-${r.text}-]` : r.mark === 'added' ? `{+${r.text}+}` : r.text))
      .join('');

  it.each([
    ['nothing changed', 'The relay keeps state.', 'The relay keeps state.', 'The relay keeps state.'],
    [
      'words replaced: the gone ones struck before the new ones',
      'The relay keeps little state between connections.',
      'The relay keeps a small budget per IP between connections.',
      'The relay keeps [-little state -]{+a small budget per IP+} between connections.',
    ],
    ['a word added', 'The relay keeps state.', 'The relay keeps no state.', 'The relay keeps {+no+} state.'],
    ['a word removed mid-sentence', 'The relay keeps no state.', 'The relay keeps state.', 'The relay keeps [-no -]state.'],
    ['a word removed at the end', 'Keeps state always', 'Keeps state', 'Keeps state[- always-]'],
    ['a word added at the start', 'state.', 'No state.', '{+No+} state.'],
    ['punctuation changed', 'It forwards frames.', 'It forwards frames!', 'It forwards frames[-.-]{+!+}'],
    ['re-wrapped lines', 'It forwards\nframes.', 'It forwards frames.', 'It forwards frames.'],
    ['markup changed around a word', 'keeps no state', 'keeps **no** state', 'keeps {+**+}no{+**+} state'],
    ['all of it rewritten', 'Old words.', 'New text', '[-Old words.-]{+New text+}'],
    ['from nothing', '', 'New.', '{+New.+}'],
    ['to nothing', 'Gone.', '', '[-Gone.-]'],
  ])('%s', (_, older, newer, want) => {
    expect(shownMarks(older, newer)).toBe(want);
  });

  it('keeps newer whole in the runs that aren’t removed', () => {
    const newer = 'The relay keeps a small budget per IP\nbetween connections.';
    const kept = markChanges('The relay keeps little state between connections.', newer).filter((r) => r.mark !== 'removed');
    expect(kept.map((r) => r.text).join('')).toBe(newer);
  });

  it('marks all of each text past the edit limit', () => {
    const removed = Array.from({ length: 1001 }, (_, i) => `w${i}`).join(' ');
    expect(markChanges(`${removed} kept`, 'kept')).toEqual([
      { text: `${removed} kept`, mark: 'removed' },
      { text: 'kept', mark: 'added' },
    ]);
  });
});
