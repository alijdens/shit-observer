// Where a selection's end goes when its handle is dragged: whole words.

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

// The boundary of the word, space or punctuation run that holds offset in text nearest to it; the start
// when it's halfway.
export function nearestWordBoundary(text: string, offset: number): number {
  for (const s of segmenter.segment(text)) {
    const end = s.index + s.segment.length;
    if (offset < end) return offset - s.index <= end - offset ? s.index : end;
  }
  return text.length;
}
