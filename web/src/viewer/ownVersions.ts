// The versions this device's own saves made, which aren't news to the owner on it, unlike the agent's.
// The version last shown is
// carried through the owner's own changes, and "Show changes" diffs the latest against that, so the
// agent's changes since it still show and the owner's own don't. Whether a version is the save's is known
// from the save's reply, which may come before or after the version: one that arrives while a save is
// under way counts as the owner's until the reply says otherwise.
import { alignDocs, mapEndForward, mapForward } from './diff';

interface Content {
  number: bigint;
  content: string;
}

export interface OwnVersions {
  // The version last shown on this device; unset until there is one.
  from?: bigint;
  // Its content as the owner has seen it since: with their own saves' changes in it.
  seen: string;
  // The own versions since it, carried into seen.
  own: bigint[];
  // The latest version taken.
  latest?: Content;
  // Saves under way.
  saving: number;
  // The versions that arrived while a save was under way, each with the content before it, until the
  // save's reply says which was its own.
  held: { version: Content; before: string }[];
  // The versions saves made that haven't arrived yet.
  expected: bigint[];
}

export function ownVersions(lastShown?: Content): OwnVersions {
  return { from: lastShown?.number, seen: lastShown?.content ?? '', own: [], saving: 0, held: [], expected: [] };
}

// seen with what changed from before to after in it, where seen has the same lines as before: a change
// to lines that differ between before and seen stays out, and shows as part of theirs.
export function carried(seen: string, before: string, after: string): string {
  if (seen === before) return after;
  const toSeen = alignDocs(before, seen);
  let out = seen;
  // The last first, so the offsets of those before it stay.
  for (const e of alignDocs(before, after).reverse()) {
    if (toSeen.some((s) => s.from < e.to && e.from < s.to)) continue;
    const start = mapForward(toSeen, e.from).at;
    const end = Math.max(start, mapEndForward(toSeen, e.to));
    out = out.slice(0, start) + after.slice(e.start, e.end) + out.slice(end);
  }
  return out;
}

function carry(o: OwnVersions, version: Content, before: string): OwnVersions {
  return { ...o, own: [...o.own, version.number], seen: carried(o.seen, before, version.content) };
}

// The version last shown changed: what the owner saw is that version.
export function shown(o: OwnVersions, lastShown: Content): OwnVersions {
  return {
    ...o,
    from: lastShown.number,
    seen: lastShown.content,
    own: [],
    held: o.held.filter((h) => h.version.number > lastShown.number),
  };
}

// A newer version became the latest. tookOther says whether a number is known to be a version of another
// file of the review.
export function arrived(o: OwnVersions, doc: Content, tookOther: (n: bigint) => boolean = () => false): OwnVersions {
  const before = o.latest;
  if (before && doc.number <= before.number) return o;
  const next = { ...o, latest: { number: doc.number, content: doc.content } };
  if (!before || o.from === undefined || doc.number <= o.from) return next;
  // A version with skipped ones folded in may hold the agent's changes too, so
  // it counts as the agent's, even when it is the save's.
  let previous = doc.number - 1n;
  while (previous > before.number && tookOther(previous)) previous--;
  if (previous !== before.number) return { ...next, expected: o.expected.filter((n) => n > doc.number) };
  if (o.expected.includes(doc.number)) return { ...carry(next, doc, before.content), expected: o.expected.filter((n) => n !== doc.number) };
  if (o.saving > 0) return { ...next, held: [...o.held, { version: next.latest, before: before.content }] };
  return next;
}

export function saveStarted(o: OwnVersions): OwnVersions {
  return { ...o, saving: o.saving + 1 };
}

// A save ended, as the version given when it saved one.
export function saveEnded(o: OwnVersions, version?: bigint): OwnVersions {
  let next = { ...o, saving: Math.max(o.saving - 1, 0) };
  const held = version === undefined ? undefined : o.held.find((h) => h.version.number === version);
  if (held) next = { ...carry(next, held.version, held.before), held: o.held.filter((h) => h !== held) };
  else if (version !== undefined && (!o.latest || version > o.latest.number)) next = { ...next, expected: [...o.expected, version] };
  return next.saving === 0 ? { ...next, held: [] } : next;
}

// What the latest is diffed against: the version last shown as the owner saw it, the versions held
// counted as their own for now.
export function seenNow(o: OwnVersions): string {
  return o.held.reduce((seen, h) => carried(seen, h.before, h.version.content), o.seen);
}

// The versions since the version last shown that are the owner's, those held included.
export function ownCount(o: OwnVersions): number {
  return o.own.length + o.held.length;
}

export function isOwn(o: OwnVersions, n: bigint): boolean {
  return o.own.includes(n) || o.held.some((h) => h.version.number === n);
}
