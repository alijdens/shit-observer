// The doc's version in the review bar: which version it is, how long ago it was recorded, and a menu of
// the ways into its changes and its versions. A version the owner hasn't looked at marks it rather than
// opening anything.
import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';

import { TheAgent } from '../agentName';
import type { DocVersionInfo } from '../api/reviews';
import type { Thread } from '../api/threads';
import { BusyText } from '../BusyText';
import { onBreakpoints, under } from '../breakpoints';
import { useAgentName } from './agentNameContext';
import { askToJoin } from './asks';
import { useDismiss } from './dismiss';
import { failure, type ChipShows, type DocHistory } from './docHistory';
import { ago, lastOwnerComment, recorded, useNow, versionAt } from './docStatus';
import { PeopleIcon } from './StatusIcon';
import { Sheet } from './Threads';
import { VersionBy } from './VersionBy';

const v = (n: bigint) => `v${n.toString()}`;

// How many versions the menu lists.
const RECENT = 5;

// Whether "Changes since your last comment" is offered, and from which version when that's known
// without listing them. The version current then is older than the latest when the comment is.
function sinceComment(h: DocHistory, last: Date | undefined): { from?: bigint } | undefined {
  if (!last || last >= h.doc.recordedAt) return undefined;
  if (h.versions) return {};
  // Offline only the version last shown is at hand, and it's the one current then only when nothing
  // came between it and the latest.
  const shown = h.lastShown;
  return shown && shown.number + 1n === h.doc.number && shown.recordedAt <= last ? { from: shown.number } : undefined;
}

// Who changed the doc since the version last shown, as the news of doc's arrival starts: the owner's is
// from another device. Nobody is named for several versions, as others may have made those before doc, nor
// when they can't be counted.
function changedBy({ author }: DocVersionInfo, versions: number | undefined, agent?: string): string {
  if (versions === undefined || versions > 1) return 'The doc changed';
  if (author?.by === 'owner') return author.device?.description ? `You edited the doc (${author.device.description})` : 'You edited the doc';
  return author && author.by !== 'agent' ? 'The doc changed' : `${TheAgent(agent)} changed the doc`;
}

function updatedBy({ author }: DocVersionInfo, agent?: string): string {
  if (author?.by === 'owner') return 'You edited the doc';
  return author && author.by !== 'agent' ? 'The doc was updated' : `${TheAgent(agent)} updated the doc`;
}


// onShared: opens the Share dialog, set while the review is shared; a phone's chip then says that it is, and its
// sheet opens it. asking: how many wait for the owner to let them in.
export function VersionChip({ history: h, threads, shows, onShared, asking = 0 }: { history: DocHistory; threads: Thread[]; shows?: ChipShows; onShared?: () => void; asking?: number }) {
  const now = useNow(30_000);
  const agent = useAgentName();
  const phone = useSyncExternalStore(onBreakpoints, () => under(40));
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const fresh = h.unseenVersions;
  const { recordedAt } = h.doc;

  // A version that arrives while the page is open is said to a screen reader, as nothing else opens, once
  // the versions since the one last shown are counted.
  const [said, setSaid] = useState('');
  const [arrived, setArrived] = useState(h.doc.number);
  if (arrived !== h.doc.number && !h.counting) {
    setArrived(h.doc.number);
    if (h.docLive && h.lastShown && h.unseen?.length && !h.isOwn(h.doc.number)) {
      const n = h.unseen.length;
      const versions = h.unseenVersions === undefined ? undefined : h.unseenVersions + h.ownSince;
      setSaid(`${changedBy(h.doc, versions, agent)}: ${v(h.lastShown.number)} → ${v(h.doc.number)}, ${n === 1 ? '1 passage' : `${n} passages`} changed.`);
    }
  }

  const close = (focus: boolean) => {
    setOpen(false);
    if (focus) button.current?.focus();
  };
  useDismiss(box, open, close);

  let label = (
    <>
      <span className="chip-version">{v(h.doc.number)}</span>
      <span className="chip-age">
        {' · '}
        <time dateTime={recordedAt.toISOString()}>{ago(recordedAt, now)}</time>
      </span>
    </>
  );
  if (shows) label = <span className="chip-version">{shows.from === undefined ? v(shows.to) : `${v(shows.from)}→${v(shows.to)}`}</span>;
  else if (fresh !== 0)
    label = (
      <>
        <span className="chip-version">{v(h.doc.number)}</span> · {fresh === undefined ? 'new' : `${fresh} new`}
      </>
    );

  const menu = <ChipMenu history={h} threads={threads} now={now} onDone={() => close(true)} onShared={phone ? onShared : undefined} />;
  return (
    <span ref={box} className="version-chip-box">
      <button
        ref={button}
        type="button"
        className={shows || fresh !== 0 ? 'version-chip new' : 'version-chip'}
        title={`Updated ${recorded(recordedAt)}`}
        aria-haspopup={phone ? 'dialog' : 'menu'}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        {phone && onShared && <PeopleIcon shared />}
        {phone && onShared && asking > 0 && (
          <span className="asks-count" aria-hidden="true">
            {asking}
          </span>
        )}
        {label}
        <span aria-hidden="true"> ▾</span>
        {phone && onShared && <span className="visually-hidden">, shared{asking > 0 && `, ${askToJoin(asking)}`}</span>}
      </button>
      <span role="status" className="visually-hidden">
        {said}
      </span>
      {open &&
        (phone ? (
          <>
            <div className="sheet-backdrop" onClick={() => setOpen(false)} />
            <Sheet label="Version" onClose={() => close(true)}>
              <div id={id}>{menu}</div>
            </Sheet>
          </>
        ) : (
          <div id={id} className="chip-panel">
            {menu}
          </div>
        ))}
    </span>
  );
}

// The doc's age where the bar folds it, in ⋯.
export function VersionAge({ history: h }: { history: DocHistory }) {
  const now = useNow(30_000);
  const { recordedAt } = h.doc;
  return (
    <p className="overflow-item overflow-age">
      Updated{' '}
      <time dateTime={recordedAt.toISOString()} title={recorded(recordedAt)}>
        {ago(recordedAt, now)}
      </time>
    </p>
  );
}

// Moves the focus among the menu's items with the arrows, wrapping, and to its ends with Home and End.
function arrows(e: KeyboardEvent<HTMLElement>) {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)')];
  if (!items.length) return;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  items[(to + items.length) % items.length].focus();
}

// Who updated the doc and when, then the ways into its changes and versions. Mounted while open.
function ChipMenu({ history: h, threads, now, onDone, onShared }: { history: DocHistory; threads: Thread[]; now: number; onDone: () => void; onShared?: () => void }) {
  const agent = useAgentName();
  const { versions: source, doc, lastShown, mode } = h;
  const changes = h.unseen?.length ?? 0;
  const last = lastOwnerComment(threads);
  const since = sinceComment(h, last);
  const [listed, setListed] = useState<DocVersionInfo[] | Error>();
  const [listing, setListing] = useState(false);
  const [error, setError] = useState<Error>();
  const list = useRef<HTMLDivElement>(null);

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

  // The first item takes the focus as the menu opens.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[role=menuitem]:not(:disabled)')?.focus();
  }, []);

  // The latest version while the menu shows, unset once it's gone: a listing answered after the owner
  // moved on is dropped, and one answered after a version came compares up to that one.
  const latest = useRef<bigint>(undefined);
  useEffect(() => {
    latest.current = doc.number;
    return () => {
      latest.current = undefined;
    };
  }, [doc.number]);

  const compareSinceComment = async () => {
    let from = since?.from;
    if (from === undefined && source && last) {
      setListing(true);
      setError(undefined);
      try {
        const versions = await source.list();
        from = (versionAt(versions, last) ?? versions[0])?.number;
      } catch (err) {
        setError(failure(err));
        return;
      } finally {
        setListing(false);
      }
    }
    const to = latest.current;
    if (from !== undefined && to !== undefined && from !== to) {
      h.setMode({ kind: 'compare', from, to });
      onDone();
    }
  };

  const pick = (fn: () => void) => () => {
    fn();
    onDone();
  };
  const showing = mode.kind === 'version' ? mode.number : mode.kind === 'compare' ? mode.to : doc.number;
  // Offline, the versions at hand: the latest and the one last shown.
  const atHand = lastShown && lastShown.number !== doc.number ? [doc, lastShown] : [doc];
  const recent: DocVersionInfo[] = !source ? atHand : Array.isArray(listed) ? listed.slice(-RECENT).reverse() : [];

  return (
    <div className="chip-menu">
      <p className="chip-who">
        {updatedBy(doc, agent)}{' '}
        <time dateTime={doc.recordedAt.toISOString()} title={recorded(doc.recordedAt)}>
          {ago(doc.recordedAt, now)}
        </time>
      </p>
      <div ref={list} role="menu" aria-label="Version" onKeyDown={arrows}>
        {onShared && (
          <button
            type="button"
            role="menuitem"
            className="chip-item"
            // The chip takes the focus first, for the dialog to give it back there.
            onClick={() => {
              onDone();
              onShared();
            }}
          >
            <PeopleIcon shared />
            Shared: its link, and who is in
          </button>
        )}
        {changes > 0 && (
          <button type="button" role="menuitem" className="chip-item unseen" onClick={pick(() => h.setMode({ kind: 'changes' }))}>
            Show the {changes === 1 ? '1 change' : `${changes} changes`} since you last looked
          </button>
        )}
        {since && (
          <button type="button" role="menuitem" className="chip-item" disabled={listing} onClick={() => void compareSinceComment()}>
            Changes since your last comment
          </button>
        )}
        {recent.map((info) => (
          <button
            key={info.number.toString()}
            type="button"
            role="menuitem"
            className="chip-item chip-version-item"
            onClick={pick(() => h.setMode(info.number === doc.number ? { kind: 'latest' } : { kind: 'version', number: info.number }))}
          >
            <span className="version-number">{v(info.number)}</span>
            <VersionBy info={info} />
            <span className="version-time">{ago(info.recordedAt, now)}</span>
            {info.number === showing && <span className="tag">Showing</span>}
          </button>
        ))}
        <button type="button" role="menuitem" className="chip-item" onClick={pick(() => h.setListOpen(true))}>
          All versions
        </button>
      </div>
      {source && listed instanceof Error && <p role="alert">The versions can't be listed: {listed.message}</p>}
      {source && !listed && (
        <p className="chip-listing">
          <BusyText>Listing the versions…</BusyText>
        </p>
      )}
      {error && (
        <p role="alert" className="status-error">
          The versions can't be listed: {error.message}
        </p>
      )}
    </div>
  );
}
