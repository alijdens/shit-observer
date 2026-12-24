// What changed in the shared doc since this browser last showed it, and the doc's other versions.
// Changes are diffed here, against the version last shown, which
// the cache keeps, so none of the versions in between is fetched; other versions are fetched only when
// the owner opens the list, opens one or compares two, and aren't kept.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { DocVersion, DocVersionInfo, ReviewFile } from '../api/reviews';
import type { DocChange } from './diff';
import { docChanges } from './docChanges';
import { arrived, isOwn, ownCount, ownVersions, saveEnded, saveStarted, seenNow, shown, type OwnVersions } from './ownVersions';

// latest: the latest version. changes: the latest, with what changed since the version last shown.
// version: an older version, read-only. compare: to, with what changed since from; with at, a passage of
// to's source (or a point of it, start and end equal), it starts at the change that holds it.
export type HistoryMode =
  | { kind: 'latest' }
  | { kind: 'changes' }
  | { kind: 'version'; number: bigint }
  | { kind: 'compare'; from: bigint; to: bigint; at?: { start: number; end: number } };

export type Fetched = DocVersion | Error;

// The doc's versions as the instance keeps them.
export interface DocVersions {
  list(): Promise<DocVersionInfo[]>;
  get(n: bigint): Promise<DocVersion>;
}

export interface DocHistory {
  review: string;
  doc: DocVersion;
  // doc arrived while following the review, rather than with the state it opened with or a replay.
  docLive: boolean;
  lastShown?: DocVersion;
  // What changed since the version last shown, when the latest isn't that one, but for what this device's
  // own saves changed (ownVersions.ts).
  unseen?: DocChange[];
  // How many of the versions since the version last shown this device's saves made.
  ownSince: number;
  // How many versions the owner hasn't looked at on this device: none until the latest changed something
  // since the one last shown, as "Show changes" has nothing to show before, and those this device saved
  // are seen. Undefined while counting them waits for their list.
  unseenVersions?: number;
  // Counting the unseen versions waits for their list; unseenVersions stays undefined if it fails.
  counting: boolean;
  // Whether this device's save made version n, as far as it knows.
  isOwn: (n: bigint) => boolean;
  // A save of the owner's edit started, and ended, with the version it made when it saved one.
  saveStarted: () => void;
  saveEnded: (version?: bigint) => void;
  mode: HistoryMode;
  setMode: (mode: HistoryMode) => void;
  // The highlighting of changes is hidden.
  hidden: boolean;
  setHidden: (hidden: boolean) => void;
  // The change stepped to, from 0; none until the owner steps, while the one the mode starts at shows.
  current?: number;
  setCurrent: (i: number) => void;
  listOpen: boolean;
  setListOpen: (open: boolean) => void;
  // Marks the latest version as the one last shown, and shows it.
  done: () => void;
  // The version, from what is at hand or fetched for the mode; undefined while it's fetched.
  version: (n: bigint) => Fetched | undefined;
  // Set while they can be fetched. Listed once per latest version, as the list grows only with one.
  versions?: DocVersions;
}

// What the bar's chip reads instead of the latest version: a range of versions compared, or another
// version, while the owner goes through them.
export interface ChipShows {
  from?: bigint;
  to: bigint;
}

// What the chip reads while the owner goes through versions, which below 60rem stays in the bar while the
// navigator takes the bottom bar's place: what the doc shows, as the navigator says it.
export function chipShows({ mode, lastShown, doc }: DocHistory): ChipShows | undefined {
  switch (mode.kind) {
    case 'latest':
      return undefined;
    case 'changes':
      return { from: lastShown?.number ?? doc.number, to: doc.number };
    case 'version':
      return { to: mode.number };
    case 'compare':
      return { from: mode.from, to: mode.to };
  }
}

const NONE: never[] = [];

export function failure(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// versions, with one listing shared by whoever asks (the chip's menu, the versions, "Changes since
// your last comment") until it fails.
function listedOnce(versions: DocVersions): DocVersions {
  let listing: Promise<DocVersionInfo[]> | undefined;
  return {
    get: (n) => versions.get(n),
    list: () => {
      if (listing) return listing;
      const asked = versions.list();
      listing = asked;
      asked.catch(() => {
        if (listing === asked) listing = undefined;
      });
      return asked;
    },
  };
}

// Whose version a number of the review's sequence is, as far as the page knows: this file's, or another's.
export type NumberTaken = 'this' | 'other' | 'unknown';

// Whose each number is for the shared doc: files are the review's others, which name only their latest
// version, and filesReplaced and docReplaced hold the numbers of the files' and the doc's versions that later
// ones replaced while the page followed them.
export function sharedDocNumbers(
  files: ReviewFile[] = [],
  filesReplaced?: ReadonlySet<bigint>,
  docReplaced?: ReadonlySet<bigint>,
): (n: bigint) => NumberTaken {
  const latest = files.flatMap((f) => (f.version ? [f.version.number] : []));
  return (n) => {
    if (docReplaced?.has(n)) return 'this';
    if (filesReplaced?.has(n) || latest.includes(n)) return 'other';
    return latest.some((l) => l > n) ? 'unknown' : 'this';
  };
}

// How many versions of the file there are after since, up to its version latest; undefined when the numbers
// between can't tell.
function countByNumber(since: bigint, latest: bigint, taken: (n: bigint) => NumberTaken): number | undefined {
  let count = 1;
  for (let n = since + 1n; n < latest; n++) {
    const by = taken(n);
    if (by === 'unknown') return undefined;
    if (by === 'this') count++;
  }
  return count;
}

const ALL_THIS = (): NumberTaken => 'this';

// Follows the history of a file of the review while the page shows it, from when there is a doc: the
// shared doc's, or another file's. markShown records the version
// shown; versions are fetched from versions, set while they can be. The doc's numbers skip those of the
// review's other files, which taken tells apart: where it can't, the versions since the one last shown are
// counted from their list.
export function useDocHistory(
  review: string,
  doc: DocVersion | undefined,
  docLive: boolean,
  lastShown: DocVersion | undefined,
  markShown: (v: DocVersion) => void,
  versions: DocVersions | undefined,
  taken: (n: bigint) => NumberTaken = ALL_THIS,
): DocHistory | undefined {
  const [mode, setMode] = useState<HistoryMode>({ kind: 'latest' });
  const latestNumber = doc?.number;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- listed again for each latest version
  const shared = useMemo(() => versions && listedOnce(versions), [versions, latestNumber]);
  const [hidden, setHidden] = useState(false);
  const [current, setCurrent] = useState<number>();
  const [listOpen, setListOpen] = useState(false);
  const [fetched, setFetched] = useState<Map<bigint, Fetched>>(new Map());

  // A browser that never showed the doc (a new one, or one whose storage was cleared) has nothing to
  // diff against, so the version it shows first is where its changes start.
  useEffect(() => {
    if (doc && !lastShown) markShown(doc);
  }, [lastShown, doc, markShown]);

  const [ownState, setOwn] = useState<OwnVersions>(() => ownVersions(lastShown));
  let own = ownState;
  if (lastShown && lastShown.number !== own.from) own = shown(own, lastShown);
  if (doc) own = arrived(own, doc, (n) => taken(n) === 'other');
  if (own !== ownState) setOwn(own);
  const seen = useMemo(() => seenNow(own), [own]);
  const saveStart = useCallback(() => setOwn(saveStarted), []);
  const saveEnd = useCallback((version?: bigint) => setOwn((o) => saveEnded(o, version)), []);

  const unseen = useMemo(
    () => (doc && lastShown && lastShown.number !== doc.number ? docChanges(seen, doc.content) : undefined),
    [lastShown, doc, seen],
  );
  // Once the owner's own saves are all that changed since the version last shown, the latest is seen, and
  // stays so after a reload.
  const caughtUp = !!doc && !!lastShown && lastShown.number !== doc.number && own.own.length > 0 && own.held.length === 0 && seen === doc.content;
  useEffect(() => {
    if (caughtUp && doc) markShown(doc);
  }, [caughtUp, doc, markShown]);

  const since = unseen?.length && lastShown ? lastShown.number : undefined;
  const numbered = since !== undefined && latestNumber !== undefined ? countByNumber(since, latestNumber, taken) : undefined;
  const countListed = since !== undefined && numbered === undefined;
  const [listedSince, setListedSince] = useState<{ from: bigint; to: bigint; count?: number }>();
  useEffect(() => {
    if (!countListed || !shared || since === undefined || latestNumber === undefined) return;
    let cancelled = false;
    shared.list().then(
      (vs) => !cancelled && setListedSince({ from: since, to: latestNumber, count: vs.filter((v) => v.number > since && v.number <= latestNumber).length }),
      // The chip shows there are some, uncounted.
      () => !cancelled && setListedSince({ from: since, to: latestNumber }),
    );
    return () => {
      cancelled = true;
    };
  }, [countListed, shared, since, latestNumber]);
  let unseenVersions: number | undefined = 0;
  let counting = false;
  if (since !== undefined && latestNumber !== undefined) {
    if (numbered !== undefined) unseenVersions = numbered - ownCount(own);
    else {
      counting = listedSince?.from !== since || listedSince.to !== latestNumber;
      unseenVersions = !counting && listedSince?.count !== undefined ? listedSince.count - ownCount(own) : undefined;
    }
  }

  // The copy of the version last shown holds its threads as they were placed when it was shown, so a
  // version opened on its own is fetched while connected, to show them where the instance places them
  // now. Diffs need only its content.
  const placed = mode.kind === 'version' && !!versions;
  const version = useCallback(
    (n: bigint): Fetched | undefined => {
      if (n === doc?.number) return doc;
      if (n === lastShown?.number && !placed) return lastShown;
      return fetched.get(n);
    },
    [doc, lastShown, fetched, placed],
  );

  // The versions asked for, each with its request's token: an answer is kept only while its request
  // is the one awaited, and each version is asked for once. A version stays asked for once answered:
  // until its answer is rendered, an effect of an earlier render still finds it missing.
  const asked = useRef(new Map<bigint, object>());
  // Answers to requests made on an earlier connection are dropped, and asked for again on the next.
  useEffect(() => {
    const pending = asked.current;
    return () => pending.clear();
  }, [versions]);
  const wanted = mode.kind === 'version' ? [mode.number] : mode.kind === 'compare' ? [mode.from, mode.to] : NONE;
  const missing = wanted.filter((n) => version(n) === undefined).join(',');
  useEffect(() => {
    if (!versions || !missing) return;
    for (const n of missing.split(',').map(BigInt)) {
      if (asked.current.has(n)) continue;
      const token = {};
      asked.current.set(n, token);
      const keep = (got: Fetched) => {
        if (asked.current.get(n) === token) setFetched((f) => new Map(f).set(n, got));
      };
      versions.get(n).then(keep, (err: unknown) => keep(failure(err)));
    }
  }, [versions, missing]);

  const changeMode = useCallback((m: HistoryMode) => {
    setMode(m);
    setHidden(false);
    setCurrent(undefined);
    // Fetched versions aren't kept once no longer shown.
    if (m.kind === 'latest' || m.kind === 'changes') {
      setFetched(new Map());
      asked.current.clear();
    }
  }, []);

  if (!doc) return undefined;
  return {
    review,
    doc,
    docLive,
    lastShown,
    unseen,
    ownSince: ownCount(own),
    unseenVersions,
    counting,
    isOwn: (n) => isOwn(own, n),
    saveStarted: saveStart,
    saveEnded: saveEnd,
    mode,
    setMode: changeMode,
    hidden,
    setHidden,
    current,
    setCurrent,
    listOpen,
    setListOpen,
    done: () => {
      markShown(doc);
      changeMode({ kind: 'latest' });
    },
    version,
    versions: shared,
  };
}
