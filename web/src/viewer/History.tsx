// The history of a file of the review on the review page (docHistory.ts): what changed since this browser
// last showed it, older versions read-only, and any two compared. The doc is rendered and highlighted in the
// sandboxed frame only.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';

import type { DocVersion, DocVersionInfo } from '../api/reviews';
import { PlacementState } from '../api/threads';
import { BusyText } from '../BusyText';
import type { DocView, FrameChange, HighlightPosition, SourceHighlight } from '../frame/messages';
import type { ChangedAt } from './agentNotices';
import { changeHolding, type DocChange } from './diff';
import { docChanges } from './docChanges';
import { liveChanges } from './liveChanges';
import type { Anchor, Flash, Reveal } from './DocFrame';
import { failure, type DocHistory } from './docHistory';
import { recorded } from './docStatus';
import { scrollToPassage } from './scroll';
import { ThreadsView, type ThreadsViewProps } from './ThreadsView';
import { VersionBy } from './VersionBy';

const v = (n: bigint) => `v${n.toString()}`;

function threadHighlights(version: DocVersion): SourceHighlight[] {
  return version.placements
    .filter((p) => p.state !== PlacementState.DETACHED)
    .map((p) => ({ id: `thread-${p.thread}`, seed: String(p.thread), kind: 'thread', start: p.start, end: p.end }));
}

function frameChanges(changes: DocChange[]): FrameChange[] {
  return changes.map((c, i) => ({ id: `change-${i}`, ...c }));
}

interface Shown {
  source: string;
  changes?: FrameChange[];
  highlights?: SourceHighlight[];
  // The change the bar starts at; the first without one.
  start?: number;
  // An older version shown read-only.
  version?: DocVersion;
  // Drawn on the latest version's content, which the threads are placed in.
  latest?: boolean;
}

// What HistoryDoc shows, for ThreadsView, which renders the frame: it reports the frame's positions to
// onPositions and puts the frame at the top of area, which those positions are relative to.
export interface ShownFrame {
  source: string;
  view: DocView;
  highlights?: SourceHighlight[];
  changes?: FrameChange[];
  flash?: Flash;
  // Where a version that arrived live, not the owner's own, changed the doc: each new object asks once.
  changed?: ChangedAt;
  reveal?: Reveal;
  // The latest version, which threads are drawn and made on; any other is shown read-only.
  latest: boolean;
  // What the source is a version of (DocFrameProps.versionOf).
  versionOf?: object;
  // Where the doc opens, as a link named it.
  anchor?: Anchor;
  onPositions: (ps: HighlightPosition[], revealed?: string) => void;
  area: (el: HTMLDivElement | null) => void;
}

// What the mode shows, why it can't, or undefined while a version is fetched.
function useShown(h: DocHistory): Shown | Error | undefined {
  const { mode, doc, unseen } = h;
  const a = mode.kind === 'version' ? h.version(mode.number) : mode.kind === 'compare' ? h.version(mode.from) : undefined;
  const b = mode.kind === 'compare' ? h.version(mode.to) : undefined;
  return useMemo(() => {
    switch (mode.kind) {
      case 'latest':
        return { source: doc.content, latest: true };
      case 'changes':
        return { source: doc.content, changes: frameChanges(unseen ?? []), latest: true };
      case 'version':
        // An older version shows its threads where the instance placed them in it.
        return a instanceof Error || !a ? a : { source: a.content, highlights: threadHighlights(a), version: a };
      case 'compare': {
        if (a instanceof Error) return a;
        if (b instanceof Error) return b;
        if (!a || !b) return undefined;
        const changes = docChanges(a.content, b.content);
        const held = mode.at ? changeHolding(changes, b.content, mode.at.start, mode.at.end) : -1;
        // One that ends at the latest version is drawn on its content, as "Show changes" is.
        return { source: b.content, changes: frameChanges(changes), start: Math.max(held, 0), latest: b.number === doc.number };
      }
    }
  }, [mode, doc, unseen, a, b]);
}

function onVisibility(changed: () => void): () => void {
  document.addEventListener('visibilitychange', changed);
  return () => document.removeEventListener('visibilitychange', changed);
}

// The words a version that arrives live changed glow briefly while the latest version is shown:
// what changed since the version on screen, not since the one
// last seen. Outside "Show changes", which shows removed text already, the text it removed shows struck
// through a moment, then goes. While the tab is hidden, the version on screen stays the one it showed,
// until it's shown again. With the glow, where the version changed the doc, for the toast to ask whether
// any of it is in view.
function useFlash(h: DocHistory): { flash?: Flash; changed?: ChangedAt } {
  const tabShown = useSyncExternalStore(onVisibility, () => document.visibilityState !== 'hidden');
  const { doc, docLive, mode } = h;
  const [onScreen, setOnScreen] = useState<DocVersion>();
  const [flash, setFlash] = useState<{ flash?: Flash; changed?: ChangedAt }>({});
  const arrived = !!onScreen && onScreen.number !== doc.number && docLive;
  // On an older version or a comparison, coming back to the latest isn't something arriving.
  const next = mode.kind !== 'latest' && mode.kind !== 'changes' ? undefined : arrived && !tabShown ? onScreen : doc;
  if (next?.number !== onScreen?.number) {
    // The owner's own save isn't something the agent did.
    if (arrived && next === doc && !h.isOwn(doc.number)) {
      const { glows, removals } = liveChanges(onScreen.content, doc.content);
      const blocks = removals.filter((r) => !r.inline).map((r) => ({ start: r.at, end: r.at, removed: r.text, ...(r.property && { properties: [r.property] }) }));
      const removed = mode.kind === 'latest' ? frameChanges(blocks) : [];
      const struck = mode.kind === 'latest' ? removals.flatMap((r) => r.struck ?? []) : [];
      const ranges = [...glows, ...removals.map((r) => r.near).filter((n) => n.end > n.start)];
      const points = removals.flatMap(({ near }) => (near.end > near.start ? [] : [near.start]));
      if (ranges.length || points.length) {
        const shows = glows.length || removed.length || struck.length;
        setFlash({ flash: shows ? { ranges: [], words: glows, removed, struck } : flash.flash, changed: { ranges, points, source: doc.content } });
      }
    }
    setOnScreen(next);
  }
  return flash;
}

// What HistoryDoc passes on to ThreadsView as it is.
export type HistoryThreads = Omit<ThreadsViewProps, 'frame' | 'versions' | 'navigator' | 'onShowInDoc' | 'getVersion'>;

// A file of the review as the history's mode shows it, with a navigator saying what it is, which
// ThreadsView places. One frame, with the threads, shows every mode, so it isn't reloaded between them.
// anchor: where the file opens, as a link named it. latestOnly: nothing leads to its other versions or its changes.
export function HistoryDoc({ history: h, view, anchor, latestOnly, threads }: { history: DocHistory; view: DocView; anchor?: Anchor; latestOnly?: boolean; threads: HistoryThreads }) {
  const shown = useShown(h);
  const { flash, changed } = useFlash(h);
  // Until a version is fetched, or when it can't be, the frame keeps what it showed before.
  const [previous, setPrevious] = useState<Shown>();
  if (shown && !(shown instanceof Error) && shown !== previous) setPrevious(shown);
  const ok = shown instanceof Error ? undefined : shown;
  const framed = ok ?? previous;
  const count = ok?.changes?.length ?? 0;
  // Known in the render the changes first show in, so the frame is never asked for the first one on the way.
  const current = Math.min(h.current ?? ok?.start ?? 0, Math.max(count - 1, 0));

  // Brings the change stepped to into view, once the frame says where it is.
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const positions = useRef(new Map<string, HighlightPosition['rects']>());
  const revealed = useRef<string>(undefined);
  const scrolled = useRef<string>(undefined);
  const target = ok?.changes && !h.hidden && count > 0 ? `change-${current}` : undefined;
  // Asked again in another mode, where the same id names another change. Not whenever the changes are
  // built again, which every event of the review does.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reveal = useMemo(() => (target === undefined ? undefined : { id: target }), [target, h.mode]);
  const scroll = useCallback(() => {
    const rects = target ? positions.current.get(target) : undefined;
    // Once the frame scrolled it into view in its table's or diagram's box, if it's in one.
    if (!rects?.length || revealed.current !== target || !container || scrolled.current === target) return;
    scrolled.current = target;
    scrollToPassage(container, rects);
  }, [target, container]);
  useEffect(() => {
    scrolled.current = undefined;
  }, [h.mode]);
  useEffect(() => {
    if (!target) scrolled.current = undefined;
    scroll();
  }, [target, h.mode, scroll]);
  const onPositions = useCallback(
    (ps: HighlightPosition[], r?: string) => {
      positions.current = new Map(ps.map((p) => [p.id, p.rects]));
      revealed.current = r;
      scroll();
    },
    [scroll],
  );

  const { mode, doc, lastShown } = h;
  let bar = null;
  if (ok?.version) bar = <VersionBar history={h} version={ok.version} />;
  else if (ok?.changes) {
    const label =
      mode.kind === 'compare'
        ? `Changes from ${v(mode.from)} to ${v(mode.to)}`
        : `Changes since ${v(lastShown?.number ?? doc.number)}, the version you last saw on this device, up to ${v(doc.number)}`;
    bar = <ChangesBar history={h} label={label} count={count} current={current} />;
  }

  return (
    <>
      {shown instanceof Error && (
        <section role="alert" className="notice">
          <p>This version can't be opened: {shown.message}</p>
          <button type="button" className="primary" onClick={() => h.setMode({ kind: 'latest' })}>
            Back to the latest version
          </button>
        </section>
      )}
      {!shown &&
        (h.versions ? (
          <p className="notice">
            <BusyText>Opening the version…</BusyText>
          </p>
        ) : (
          <section role="status" className="notice">
            <p>Older versions open while shit is reachable.</p>
            <button type="button" className="primary" onClick={() => h.setMode({ kind: 'latest' })}>
              Back to the latest version
            </button>
          </section>
        ))}
      {framed && (
        <ThreadsView
          {...threads}
          frame={{
            source: framed.source,
            view,
            highlights: framed.highlights,
            changes: h.hidden ? undefined : framed.changes,
            flash,
            changed,
            reveal,
            // Not what the frame keeps of a comparison whose newer side a new version made an older one.
            latest: !!framed.latest && framed.source === doc.content,
            // The latest, alone or with its changes, follows each version that arrives, live, replayed or
            // while the tab is hidden; switching modes is the owner's.
            versionOf: mode.kind === 'latest' || mode.kind === 'changes' ? mode : undefined,
            anchor,
            onPositions,
            area: setContainer,
          }}
          navigator={bar}
          getVersion={h.versions?.get}
          onShowInDoc={latestOnly ? undefined : (from, at) => h.setMode({ kind: 'compare', from, to: doc.number, at })}
          versions={
            h.listOpen ? { list: (sidebar) => <VersionList history={h} sidebar={sidebar} />, close: () => h.setListOpen(false) } : undefined
          }
        />
      )}
    </>
  );
}

// Steps through the changes shown, hides their highlighting, and closes them.
function ChangesBar({ history: h, label, count, current: i }: { history: DocHistory; label: string; count: number; current: number }) {
  const compare = h.mode.kind === 'compare';
  const stepless = count === 0 || h.hidden;
  return (
    <section aria-label="Changes" className="changes-bar" tabIndex={-1}>
      <p className="changes-span">{label}</p>
      <div className="changes-controls">
        <span className="changes-count">{count ? `${i + 1} of ${count}` : 'No changes'}</span>
        <button type="button" className="small" aria-label="Previous change" disabled={stepless} onClick={() => h.setCurrent((i - 1 + count) % count)}>
          ↑
        </button>
        <button type="button" className="small" aria-label="Next change" disabled={stepless} onClick={() => h.setCurrent((i + 1) % count)}>
          ↓
        </button>
        <button type="button" className="small" aria-pressed={h.hidden} onClick={() => h.setHidden(!h.hidden)}>
          {h.hidden ? 'Show highlights' : 'Hide highlights'}
        </button>
        <button type="button" className="primary small" onClick={compare ? () => h.setMode({ kind: 'latest' }) : h.done}>
          {compare ? 'Close' : 'Done'}
        </button>
      </div>
    </section>
  );
}

function VersionBar({ history: h, version }: { history: DocHistory; version: DocVersion }) {
  return (
    <section aria-label="Version" className="changes-bar" tabIndex={-1}>
      <p className="changes-span">
        {v(version.number)}, recorded {recorded(version.recordedAt)}, read-only
      </p>
      <div className="changes-controls">
        <button type="button" className="small" onClick={() => h.setMode({ kind: 'compare', from: version.number, to: h.doc.number })}>
          Compare with latest
        </button>
        <button type="button" className="primary small" onClick={() => h.setMode({ kind: 'latest' })}>
          Back to latest
        </button>
      </div>
    </section>
  );
}

// The file's versions, listed by the instance when opened and again when a version comes. In the
// threads column's place on a desktop, where it stays open while the owner steps through them; a sheet
// on a phone, which a pick closes. Mounted while open.
export function VersionList({ history: h, sidebar }: { history: DocHistory; sidebar: boolean }) {
  const [listed, setListed] = useState<DocVersionInfo[] | Error>();
  const { versions: source, mode, doc, lastShown, setListOpen } = h;
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    source.list().then(
      (vs) => !cancelled && setListed(vs),
      (err: unknown) => !cancelled && setListed(failure(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [source, doc.number]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Taken, so it doesn't also close the card the versions cover.
      e.preventDefault();
      setListOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setListOpen]);

  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const showing = mode.kind === 'version' ? mode.number : mode.kind === 'compare' ? mode.to : doc.number;
  const close = () => setListOpen(false);
  const picked = () => !sidebar && close();
  const open = (n: bigint) => {
    h.setMode(n === doc.number ? { kind: 'latest' } : { kind: 'version', number: n });
    picked();
  };
  // Offline, the versions at hand: the latest and the one last shown.
  const atHand = lastShown && lastShown.number !== doc.number ? [doc, lastShown] : [doc];
  const versions: DocVersionInfo[] = !source ? atHand : Array.isArray(listed) ? [...listed].reverse() : [];
  const fromValue = from || (lastShown && lastShown.number !== doc.number ? lastShown.number : (versions[1]?.number ?? doc.number)).toString();
  const toValue = to || doc.number.toString();
  const compare = (e: FormEvent) => {
    e.preventDefault();
    h.setMode({ kind: 'compare', from: BigInt(fromValue), to: BigInt(toValue) });
    picked();
  };
  const options = versions.map((info) => (
    <option key={info.number.toString()} value={info.number.toString()}>
      {v(info.number)}
    </option>
  ));

  let body;
  if (source && listed instanceof Error) body = <p role="alert">The versions can't be listed: {listed.message}</p>;
  else if (source && !listed)
    body = (
      <p>
        <BusyText>Listing the versions…</BusyText>
      </p>
    );
  else {
    body = (
      <>
        {!source && <p>Only these versions open while shit is unreachable.</p>}
        <ol className="version-list">
          {versions.map((info) => (
            <li key={info.number.toString()}>
              <button type="button" onClick={() => open(info.number)}>
                <span className="version-number">{v(info.number)}</span>
                <VersionBy info={info} />
                <span className="version-time">{recorded(info.recordedAt)}</span>
                {info.number === showing && <span className="tag">Showing</span>}
                {info.number === lastShown?.number && <span className="tag">Last seen on this device</span>}
              </button>
            </li>
          ))}
        </ol>
        {versions.length > 1 && (
          <form className="compare" onSubmit={compare}>
            <label>
              Compare{' '}
              <select value={fromValue} onChange={(e) => setFrom(e.target.value)}>
                {options}
              </select>
            </label>{' '}
            <label>
              with{' '}
              <select value={toValue} onChange={(e) => setTo(e.target.value)}>
                {options}
              </select>
            </label>{' '}
            <button type="submit" className="primary small">
              Compare
            </button>
          </form>
        )}
      </>
    );
  }

  const header = (
    <header>
      <h2>Versions</h2>
      {sidebar ? (
        <button type="button" className="small" onClick={close}>
          Close
        </button>
      ) : (
        <button type="button" className="sheet-icon sheet-close" aria-label="Close" onClick={close}>
          <span aria-hidden="true">×</span>
        </button>
      )}
    </header>
  );
  if (sidebar) {
    return (
      <aside className="threads-column versions-column" aria-label="Versions">
        <div className="versions">
          {header}
          {body}
        </div>
      </aside>
    );
  }
  return (
    <>
      <div className="sheet-backdrop" onClick={close} />
      <section role="dialog" aria-label="Versions" className="versions versions-sheet">
        {header}
        {body}
      </section>
    </>
  );
}
