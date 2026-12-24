// The sentence a tap on a phone selects: from the start of the text or the end of the one before, up to
// a `.`, `!`, `?` or `…` followed by a space or the text's end, unless it's a common abbreviation's.

// A closing quote or bracket after the end mark belongs to the sentence it ends.
const END = /[.!?…]+["'”’)\]]*(?=\s|$)/g;
// Abbreviations whose full stop doesn't end a sentence, lowercase and without that stop.
const ABBREVIATIONS = new Set(['e.g', 'i.e', 'vs', 'cf', 'mr', 'mrs', 'ms', 'dr', 'prof', 'fig']);

function abbreviation(text: string, dot: number): boolean {
  const word = /[^\s([{"'“‘]*$/.exec(text.slice(0, dot))?.[0] ?? '';
  return ABBREVIATIONS.has(word.toLowerCase());
}

// The range of the sentence at offset in text, without the space around it; undefined where text is only
// space. An offset in the space between two sentences is in the one before it.
export function sentenceAt(text: string, offset: number): { start: number; end: number } | undefined {
  const ends: number[] = [];
  for (const m of text.matchAll(END)) {
    if (m[0] === '.' && abbreviation(text, m.index)) continue;
    ends.push(m.index + m[0].length);
  }
  ends.push(text.length);
  let from = 0;
  let previous: { start: number; end: number } | undefined;
  for (const to of ends) {
    const piece = text.slice(from, to);
    const start = from + piece.length - piece.trimStart().length;
    const end = from + piece.trimEnd().length;
    from = to;
    if (end <= start) continue;
    if (offset < start) return previous ?? { start, end };
    if (offset <= end) return { start, end };
    previous = { start, end };
  }
  return previous;
}
