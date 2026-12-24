// What changed in a doc between two of its versions, as the viewer shows it:
// a diff of the markdown sources by lines, made on the device. It needn't agree with the instance's word
// diff that places threads. A thread's passage, then and now, is compared by words as that diff does.
import type { PropertyChange, SourceEdit } from '../frame/messages';

// A passage that changed: the lines it holds in the newer source, and the lines of the older one they
// replaced. Offsets are UTF-16 code units, as JavaScript strings count.
export interface DocChange {
  // Equal where lines were only removed: where they were.
  start: number;
  end: number;
  // Empty where lines were only added.
  removed: string;
  // Of lines of the frontmatter: what they changed of its properties (docChanges.ts).
  properties?: PropertyChange[];
}

// Past this many lines (or, in a passage, words) added and removed, what lies between the unchanged
// start and end counts as one change, which keeps the diff's memory bounded on a text rewritten whole.
const MAX_EDITS = 1000;

interface Lines {
  lines: string[];
  // Where each line starts, and the source's length last.
  starts: number[];
}

// Each line keeps its line break.
function lines(source: string): Lines {
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const starts = [0];
  for (const l of lines) starts.push(starts[starts.length - 1] + l.length);
  return { lines, starts };
}

// The pairs of equal items (lines, words, blocks) a shortest edit script keeps, ascending, by Myers'
// algorithm; undefined past MAX_EDITS.
export function matches(a: string[], b: string[]): [number, number][] | undefined {
  const n = a.length;
  const m = b.length;
  const limit = Math.min(n + m, MAX_EDITS);
  const off = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, off, n, m);
    }
  }
  return undefined;
}

function backtrack(trace: Int32Array[], off: number, n: number, m: number): [number, number][] {
  const out: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const v = trace[d];
    const k = x - y;
    const prev = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? k + 1 : k - 1;
    const px = v[off + prev];
    const py = px - prev;
    while (x > px && y > py) out.push([--x, --y]);
    x = px;
    y = py;
  }
  while (x > 0 && y > 0) out.push([--x, --y]);
  return out.reverse();
}

// The passages that differ between older and newer, in order. Changes to blank space alone, which
// show nothing, aren't among them.
export function diffDocs(older: string, newer: string): DocChange[] {
  return alignDocs(older, newer).flatMap(({ from, to, start, end }) => {
    const removed = older.slice(from, to);
    return removed.trim() || newer.slice(start, end).trim() ? [{ start, end, removed }] : [];
  });
}

// Every passage that differs between older and newer, blank space included, in order, so an offset maps
// from one to the other through them (mapForward).
export function alignDocs(older: string, newer: string): SourceEdit[] {
  const a = lines(older);
  const b = lines(newer);
  let head = 0;
  while (head < a.lines.length && head < b.lines.length && a.lines[head] === b.lines[head]) head++;
  let tail = 0;
  while (
    tail < a.lines.length - head &&
    tail < b.lines.length - head &&
    a.lines[a.lines.length - 1 - tail] === b.lines[b.lines.length - 1 - tail]
  ) {
    tail++;
  }
  const am = a.lines.slice(head, a.lines.length - tail);
  const bm = b.lines.slice(head, b.lines.length - tail);
  const kept = (matches(am, bm) ?? []).map(([i, j]): [number, number] => [i + head, j + head]);
  kept.push([am.length + head, bm.length + head]);

  const out: SourceEdit[] = [];
  let i = head;
  let j = head;
  for (const [ki, kj] of kept) {
    if (ki > i || kj > j) out.push({ from: a.starts[i], to: a.starts[ki], start: b.starts[j], end: b.starts[kj] });
    i = ki + 1;
    j = kj + 1;
  }
  return out;
}

// Where offset of the older source is in the newer, given alignDocs(older, newer): the same text when the
// newer kept it, else the first text after it that it kept, as a range's start sticks to the text after it,
// with the edit that changed it.
export function mapForward(edits: SourceEdit[], offset: number): { at: number; changed?: SourceEdit } {
  let by = 0;
  for (const e of edits) {
    if (offset < e.from) break;
    if (offset < e.to) return { at: e.end, changed: e };
    by = e.end - e.to;
  }
  return { at: offset + by };
}

// The first text after the change of alignDocs(older, newer) that the newer source kept, as where it was in
// the older one and where it is in the newer, past any change with only blank lines between; undefined when
// it kept none.
export function keptAfter(edits: SourceEdit[], older: string, change: SourceEdit): { from: number; at: number } | undefined {
  for (let i = edits.indexOf(change); i < edits.length; i++) {
    const text = older.slice(edits[i].to, edits[i + 1]?.from).search(/\S/);
    if (text >= 0) return { from: edits[i].to + text, at: edits[i].end + text };
  }
  return undefined;
}

// Where a range's end of the older source is in the newer: as mapForward, but an end where a change
// starts stays before it, as the range doesn't hold it.
export function mapEndForward(edits: SourceEdit[], offset: number): number {
  let by = 0;
  for (const e of edits) {
    if (offset <= e.from) break;
    if (offset < e.to) return e.end;
    by = e.end - e.to;
  }
  return offset + by;
}

// The change of diffDocs(older, newer) that holds a passage of newer, from start to end, or the point where
// one was removed (start and end equal); -1 when none does. The diff is by lines, so a passage goes by the
// lines it is on: the first change in them, or else the first that ends or starts at them, as one does that
// removed the passage's first or last words with the lines they were on. A point is at the first word that
// survives after the removed passage (internal/placement), so its change is the last that starts by then:
// the one on its line, or the lines removed before it, which end at that line's start or earlier.
export function changeHolding(changes: DocChange[], newer: string, start: number, end: number): number {
  if (start === end) return changes.findLastIndex((c) => c.start <= start);
  const from = newer.slice(0, start).lastIndexOf('\n') + 1;
  const br = newer.indexOf('\n', Math.max(start, end - 1));
  const to = br < 0 ? newer.length : br + 1;
  const within = changes.findIndex((c) => c.start < to && c.end > from);
  return within >= 0 ? within : changes.findIndex((c) => c.start <= to && c.end >= from);
}

// A stretch of a passage's text, marked changed where the other text lacks it: gone, in the older
// text, or new, in the newer.
export interface TextRun {
  text: string;
  changed: boolean;
}

// Each text's runs concatenate back to it.
export interface PassageDiff {
  older: TextRun[];
  newer: TextRun[];
}

// For display only: the instance places threads, and the device never re-places them from this diff.
export function diffPassages(older: string, newer: string): PassageDiff {
  const m = matchTokens(older, newer);
  if (!m) return { older: whole(older), newer: whole(newer) };
  const { a, b, am, bm } = m;
  return { older: runs(a, am, b.length), newer: runs(b, bm, a.length) };
}

// A stretch of the newer text, or of the older one where it is gone, as Show changes marks it.
export interface MarkedRun {
  text: string;
  mark?: 'removed' | 'added';
}

// newer as Show changes shows it against older: the words gone struck where they were, before the new
// ones that took their place, and the new ones tinted. Its runs but the removed ones concatenate back to
// newer. Whitespace alone that changed is no change, as in Show changes. A removed run takes the space
// after it in older, so it doesn't run into the next word; the space around a change is newer's.
export function markChanges(older: string, newer: string): MarkedRun[] {
  const m = matchTokens(older, newer);
  if (!m) return marked([{ text: older, mark: 'removed' }, { text: newer, mark: 'added' }]);
  const { a, b, am, bm } = m;
  const out: MarkedRun[] = [];
  const text = (ts: Token[]) => ts.map((t) => t.text).join('');
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const ga: Token[] = [];
    const gb: Token[] = [];
    while (i < a.length && am[i] < 0) ga.push(a[i++]);
    while (j < b.length && bm[j] < 0) gb.push(b[j++]);
    if (gb.length === 0) {
      if (ga.some((t) => t.kind !== 'space')) out.push({ text: text(ga), mark: 'removed' });
    } else {
      const core = (ts: Token[]) => {
        let s = 0;
        let e = ts.length;
        while (s < e && ts[s].kind === 'space') s++;
        while (e > s && ts[e - 1].kind === 'space') e--;
        return { s, e };
      };
      const ca = core(ga);
      const cb = core(gb);
      // A gap of newer's that is all whitespace leads, with nothing after it.
      const lead = cb.s === cb.e ? gb.length : cb.s;
      out.push({ text: text(gb.slice(0, lead)) });
      if (ca.s < ca.e) out.push({ text: text(ga.slice(ca.s)), mark: 'removed' });
      if (cb.s < cb.e) out.push({ text: text(gb.slice(cb.s, cb.e)), mark: 'added' });
      out.push({ text: text(gb.slice(Math.max(lead, cb.e))) });
    }
    if (i < a.length && j < b.length) {
      out.push({ text: b[j].text });
      i++;
      j++;
    }
  }
  return marked(out);
}

// Runs with text, those next to each other with the same mark joined.
function marked(rs: MarkedRun[]): MarkedRun[] {
  const out: MarkedRun[] = [];
  for (const r of rs) {
    if (!r.text) continue;
    const last = out.at(-1);
    if (last && last.mark === r.mark) last.text += r.text;
    else out.push(r.mark ? { text: r.text, mark: r.mark } : { text: r.text });
  }
  return out;
}

// The tokens of each text and each one's match in the other, or -1; undefined past MAX_EDITS.
function matchTokens(older: string, newer: string): { a: Token[]; b: Token[]; am: number[]; bm: number[] } | undefined {
  const a = tokenize(older);
  const b = tokenize(newer);
  const ai = nonSpace(a);
  const bi = nonSpace(b);
  const kept = matches(
    ai.map((i) => a[i].key),
    bi.map((j) => b[j].key),
  );
  if (!kept) return undefined;
  const am = new Array<number>(a.length).fill(-1);
  const bm = new Array<number>(b.length).fill(-1);
  for (const [i, j] of kept) {
    am[ai[i]] = bi[j];
    bm[bi[j]] = ai[i];
  }
  // As the instance does, a whitespace run matches only between two tokens matched next to each other:
  // left in the diff, matching spaces would outweigh matching a word. The texts' edges count as matched
  // to each other.
  a.forEach((t, i) => {
    if (t.kind !== 'space') return;
    const before = i > 0 ? am[i - 1] : -1;
    const after = i + 1 < a.length ? am[i + 1] : b.length;
    if ((i > 0 && before < 0) || (i + 1 < a.length && after < 0)) return;
    if (after === before + 2 && b[before + 1].key === t.key) {
      am[i] = before + 1;
      bm[before + 1] = i;
    }
  });
  return { a, b, am, bm };
}

type TokenKind = 'space' | 'word' | 'punct';

interface Token {
  text: string;
  kind: TokenKind;
  // What tokens compare by.
  key: string;
}

const SPACE = /\p{White_Space}/u;
const WORD = /[\p{L}\p{Nd}_]/u;
const JOINS = /[\p{M}‍]/u;
const ZWJ = '‍';

// Words, punctuation marks and whitespace runs, split as the instance's placement diff splits them
// (internal/placement/tokens.go).
export function tokenize(text: string): Token[] {
  const chars = Array.from(text);
  const toks: Token[] = [];
  for (let i = 0; i < chars.length; ) {
    const start = i;
    let kind: TokenKind = 'punct';
    if (SPACE.test(chars[i])) {
      kind = 'space';
      for (i++; i < chars.length && SPACE.test(chars[i]); i++);
    } else if (WORD.test(chars[i])) {
      kind = 'word';
      for (i++; i < chars.length && (WORD.test(chars[i]) || JOINS.test(chars[i])); i++);
    } else {
      // An emoji's modifiers and joined emoji stay one token.
      for (i++; i < chars.length && (JOINS.test(chars[i]) || chars[i - 1] === ZWJ); i++);
    }
    const text = chars.slice(start, i).join('');
    toks.push({ text, kind, key: kind === 'space' ? whitespaceKey(text) : text });
  }
  return toks;
}

// Re-wrapping, re-indenting or CRLF line endings leave a run's key as it was, while a blank line, which
// ends a markdown block, stays a difference.
function whitespaceKey(run: string): string {
  return (run.match(/\r\n|\r|\n/g)?.length ?? 0) >= 2 ? '\n\n' : ' ';
}

function nonSpace(toks: Token[]): number[] {
  const idx: number[] = [];
  toks.forEach((t, i) => {
    if (t.kind !== 'space') idx.push(i);
  });
  return idx;
}

function whole(text: string): TextRun[] {
  return text ? [{ text, changed: true }] : [];
}

// The tokens as runs, given each one's match in the other text (of otherLength tokens) or -1.
function runs(toks: Token[], match: number[], otherLength: number): TextRun[] {
  const changed = toks.map((t, i) => {
    if (match[i] >= 0) return false;
    if (t.kind !== 'space') return true;
    const prev = i > 0 ? match[i - 1] : -1;
    const next = i + 1 < toks.length ? match[i + 1] : otherLength;
    const prevChanged = i > 0 && prev < 0;
    const nextChanged = i + 1 < toks.length && next < 0;
    // Whitespace inside a change is part of it, but at its edge it isn't marked, so the marks cover
    // words and punctuation. Between unchanged tokens it is marked only when the change is the
    // whitespace itself (a blank line added or removed), not when the other text inserted words there.
    if (prevChanged || nextChanged) return prevChanged && nextChanged;
    return next - prev <= 2;
  });
  const out: TextRun[] = [];
  toks.forEach((t, i) => {
    const last = out[out.length - 1];
    if (last && last.changed === changed[i]) last.text += t.text;
    else out.push({ text: t.text, changed: changed[i] });
  });
  return out;
}
