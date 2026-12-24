// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { openPlace, placeIn, type Side } from './openPlace';

const doc = '# Spec\n\nFirst.\n\nSecond.\n\nThird.\n';
const list = 'Intro.\n\n1. One\n2. Two\n3. Three\n';

// What opening at word of older opens in newer, the edit open being of the passage edited: the block's text,
// or newer with | where new text goes and the marker it starts with.
function placed(older: string, edited: string, word: string, side: Side | undefined, newer: string) {
  const start = older.indexOf(edited);
  const at = placeIn(openPlace(older, word ? older.indexOf(word) : older.length, side, { start, end: start + edited.length }), newer);
  if (!at) return undefined;
  if ('kind' in at) return at.text;
  return newer.slice(0, at.insertAt) + '|' + (at.marker ?? '') + newer.slice(at.insertAt);
}

describe('where a block asked for is once the doc changed', () => {
  it.each<[string, string, string, string, Side | undefined, string, string | undefined]>([
    ['the same doc', doc, 'First.', 'Third.', undefined, doc, 'Third.'],
    ['a block the save moved', doc, 'First.', 'Third.', undefined, doc.replace('First.', 'First.\n\nMore.'), 'Third.'],
    ['a block the agent changed too', doc, 'First.', 'Third.', undefined, doc.replace('First.', 'Mine.').replace('Third.', 'The Third one.'), 'The Third one.'],
    ['a block the agent rewrote', doc, 'First.', 'Third.', undefined, doc.replace('Third.', 'Other words'), 'Other words'],
    ['a block gone, which opens nothing', doc, 'First.', 'Second.', undefined, doc.replace('Second.\n\n', ''), undefined],
    ['a list item the save of a new one renumbered', list, '1. One', '2. Two', undefined, 'Intro.\n\n1. One\n2. New\n3. Two\n4. Three\n', '3. Two'],
    ['after a list item renumbered', list, '1. One', '2. Two', 'after', 'Intro.\n\n1. One\n2. New\n3. Two\n4. Three\n', 'Intro.\n\n1. One\n2. New\n3. Two|4. \n4. Three\n'],
    ['after the block edited, now two', doc, 'First.', 'First.', 'after', doc.replace('First.', 'First.\n\nMore.'), '# Spec\n\nFirst.\n\nMore.|\n\nSecond.\n\nThird.\n'],
    ['before the block edited, now two', doc, 'Second.', 'Second.', 'before', doc.replace('Second.', 'More.\n\nSecond.'), '# Spec\n\nFirst.|\n\nMore.\n\nSecond.\n\nThird.\n'],
    ['after the block edited, now gone', doc, 'Second.', 'Second.', 'after', doc.replace('Second.\n\n', ''), '# Spec\n\nFirst.|\n\nThird.\n'],
    ['the doc’s end', doc, 'Third.', '', 'before', doc.replace('Third.', 'Third.\n\nMore.'), '# Spec\n\nFirst.\n\nSecond.\n\nThird.\n\nMore.|\n'],
  ])('%s', (_, older, edited, word, side, newer, is) => {
    expect(placed(older, edited, word, side, newer)).toBe(is);
  });
});
