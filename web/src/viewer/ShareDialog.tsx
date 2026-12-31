// Sharing the review: the ways into it from the review bar, and the
// dialog where the owner makes the link, sees who is in and puts them out, and stops. The link is in the dialog's state
// alone: it lets whoever has it ask in, so nothing keeps or logs it.
import { useEffect, useEffectEvent, useId, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode, type Ref } from 'react';

import { TheAgent } from '../agentName';
import { NotConnectedError } from '../api/client';
import type { Sharing } from '../api/reviews';
import { OWNER_NAME, type BrowserSettings } from '../api/settings';
import type { CannotShare, Guest, Share } from '../api/share';
import { onBreakpoints, under } from '../breakpoints';
import { BusyText } from '../BusyText';
import { useAgentName } from './agentNameContext';
import { askToJoin } from './asks';
import { Modal } from './Modal';
import type { ShareCommands } from './reviewInputs';
import { PeopleIcon, ShareSheetIcon } from './StatusIcon';

// Share in the bar on a desktop, which folds to its icon (styles.css, "Folding").
// asking: how many wait for the owner to let them in, which stays in sight as it folds.
export function ShareButton({ shared, asking = 0, onOpen }: { shared: boolean; asking?: number; onOpen: () => void }) {
  const name = shared ? 'Shared' : 'Share';
  return (
    <button
      type="button"
      className="share-button"
      aria-label={asking > 0 ? `${name}, ${askToJoin(asking)}` : name}
      aria-haspopup="dialog"
      title={shared ? 'Shared: its link, and who is in' : 'Share this review'}
      onClick={(e) => {
        // Safari focuses no button on a press, and the dialog gives the focus back to what had it.
        e.currentTarget.focus();
        onOpen();
      }}
    >
      <PeopleIcon shared={shared} />
      <span className="share-words">{name}</span> {asking > 0 && <span className="asks-count">{asking}</span>}
    </button>
  );
}

// The same in a phone's ⋯.
export function ShareItem({ shared, onOpen }: { shared: boolean; onOpen: () => void }) {
  const why = useId();
  return (
    <button type="button" className="overflow-item menu-item" aria-haspopup="dialog" aria-describedby={why} aria-label="Share this review" onClick={onOpen}>
      <PeopleIcon shared={shared} />
      <span>
        <strong>Share this review</strong>
        <span id={why} className="share-muted">
          {shared ? 'It’s shared: see its link, and who is in' : 'Send a link to someone who should read it'}
        </span>
      </span>
      <span aria-hidden="true">›</span>
    </button>
  );
}

const CANNOT: Record<CannotShare, string> = {
  no_relay: 'This review opens only on this machine, because S.H.I.T. runs without a relay. Ask your agent to set up the hosted relay to share it.',
  relay_without_joins: 'The relay you use has to be updated before you can share.',
  unknown: 'This review can’t be shared now, for a reason this version of the app doesn’t know. Reload the page to get the newer app.',
};

// The time of a day that is today, and the day of another.
function when(at: Date): string {
  const now = new Date();
  if (at.toDateString() === now.toDateString()) return at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(at.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

// Whether the browser opens the system's share sheet with link.
const sharesLinks = (link: string) => typeof navigator.share === 'function' && (typeof navigator.canShare !== 'function' || navigator.canShare({ url: link }));

// A button that keeps the focus while it is off, so a press that turns it off doesn't lose the owner's place.
export function Act({ off, onClick, ...props }: ComponentProps<'button'> & { off: boolean }) {
  return <button type="button" {...props} aria-disabled={off || undefined} onClick={off ? (e) => e.preventDefault() : onClick} />;
}

interface Failure {
  text: string;
  // The connection dropped before the instance answered: what it answers next says what became of it.
  lost?: boolean;
}

export interface ShareDialogProps {
  // Both unset while the instance can't be reached.
  share?: ShareCommands;
  settings?: BrowserSettings;
  sharing: Sharing;
  // ReviewView's shareNews.
  news?: number;
  onClose: () => void;
}

export function ShareDialog({ share, settings, sharing, news, onClose }: ShareDialogProps) {
  const agent = useAgentName();
  const online = !!share && !!settings;
  const [known, setKnown] = useState<Share>();
  const [unread, setUnread] = useState<string>();
  const [again, askAgain] = useReducer((n: number) => n + 1, 0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  // Sharing stopped while the dialog was open, by a press in it or elsewhere.
  const [stopped, setStopped] = useState<'here' | 'elsewhere'>();
  const [name, setName] = useState('');
  const [said, setSaid] = useState({ n: 0, text: '' });
  const say = (text: string) => setSaid(({ n }) => ({ n: n + 1, text }));

  // Where the focus goes once what was pressed has changed what is shown.
  const focusNext = useRef<() => HTMLElement | null | undefined>(undefined);
  const main = useRef<HTMLButtonElement>(null);
  const people = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const next = focusNext.current?.();
    if (!next) return;
    focusNext.current = undefined;
    next.focus();
  });

  const wasShared = useRef(false);
  const take = (next: Share) => {
    const shared = next.state.kind === 'shared';
    if (shared) setStopped(undefined);
    else if (wasShared.current) {
      setStopped('elsewhere');
      say('Sharing stopped.');
    }
    wasShared.current = shared;
    setKnown(next);
    setUnread(undefined);
    setFailure((f) => (f?.lost ? undefined : f));
  };

  const answered = useEffectEvent(take);
  // Asked again whenever it may have changed, on any device, and on each connection.
  useEffect(() => {
    if (!share) return;
    let current = true;
    share.get().then(
      (next) => current && answered(next),
      (err: unknown) => current && !(err instanceof NotConnectedError) && setUnread(reason(err)),
    );
    return () => {
      current = false;
    };
  }, [share, news, again]);

  // Runs what the owner pressed, one at a time. what names it where it fails.
  const act = async (what: string, run: (s: ShareCommands, settings: BrowserSettings) => Promise<void>) => {
    if (!share || !settings || busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      await run(share, settings);
    } catch (err) {
      if (err instanceof NotConnectedError) setFailure({ text: 'The connection dropped, so that may not have gone through. What shows here once it’s back is how it is.', lost: true });
      else {
        setFailure({ text: `Couldn’t ${what}: ${reason(err)}` });
        // Why may be what the dialog doesn't show yet, such as a relay gone since.
        askAgain();
      }
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    const mine = name.trim();
    if (!sharing.ownerName) {
      if (!mine) return;
      let saved = false;
      await act('save your name', async (_, settings) => {
        await settings.set(OWNER_NAME, mine);
        saved = true;
      });
      if (!saved) return;
    }
    await act('create the link', async (s) => {
      await s.create();
      take(await s.get());
      focusNext.current = () => main.current;
      say('The link is ready.');
    });
  };

  const stop = () =>
    act('stop sharing', async (s) => {
      await s.stop();
      wasShared.current = false;
      setKnown((k) => k && { ...k, state: { kind: 'not_shared' } });
      setStopped('here');
      focusNext.current = () => main.current;
      say('You stopped sharing. Nobody but you can open this review.');
      askAgain();
    });

  const saveName = async (next: string) => {
    let saved = false;
    await act('save your name', async (_, settings) => {
      await settings.set(OWNER_NAME, next);
      saved = true;
      say(`Guests see you as ${next}.`);
    });
    return saved;
  };

  const remove = (g: Guest, at: number) =>
    act(`remove ${g.name}`, async (s) => {
      await s.remove(g.id);
      const others = (gs: Guest[]) => gs.filter(({ id }) => id !== g.id);
      setKnown((k) => k && { state: k.state.kind === 'shared' ? { ...k.state, guests: others(k.state.guests) } : k.state, always: others(k.always) });
      // The one after them is where they were.
      focusNext.current = () => people.current?.querySelectorAll<HTMLElement>('li button')[at] ?? people.current?.querySelector('h3') ?? document.querySelector<HTMLElement>('.modal h2');
      say(`${g.name} is out.`);
    });

  // One about a dropped connection stays until the instance answers.
  const clearFailure = () => setFailure((f) => (f?.lost ? f : undefined));

  const state = known?.state;
  const link = state?.kind === 'shared' ? state.link : undefined;
  // Until the instance answers, what the review's own state says.
  const shared = state ? state.kind === 'shared' : sharing.shared;
  const cannot = state?.kind === 'cannot_share' ? state.reason : state?.kind === 'unknown' ? 'unknown' : undefined;
  const always = known?.always ?? [];
  const guests = state?.kind === 'shared' ? [...always, ...state.guests.filter((g) => !always.some((a) => a.id === g.id))] : always;
  const off = !online || busy;

  const asks = sharing.asksOwner ? (
    <strong>You’re asked before anyone new gets in.</strong>
  ) : (
    <strong className="share-warning">
      Anyone with the link gets in without asking you, because <code>sharing.approve_guests</code> is off.
    </strong>
  );
  const agentGets = sharing.sendsOnArrival ? `${TheAgent(agent)} gets their comments right away.` : `${TheAgent(agent)} gets their comments only when you send them.`;
  const list = guests.length > 0 && (
    <People ref={people} title={shared ? 'People you let in' : 'Always let in'} guests={guests} asksOwner={sharing.asksOwner} off={off} onRemove={(g, at) => void remove(g, at)} />
  );

  let body: ReactNode;
  let footer: ReactNode;
  if (online && unread !== undefined) {
    body = (
      <div role="alert">
        <p>Couldn’t read how this review is shared: {unread}</p>
        <button type="button" className="small" onClick={askAgain}>
          Try again
        </button>
      </div>
    );
  } else if (online && !known) {
    body = (
      <p>
        <BusyText>Looking up how it’s shared…</BusyText>
      </p>
    );
  } else if (shared) {
    body = (
      <>
        {state?.kind === 'shared' && link !== undefined ? (
          <Link link={link} since={state.since} main={main} say={say} onPress={clearFailure} onFailure={(text) => setFailure({ text })} />
        ) : (
          <p>This review is shared. Its link and who is in show here once <code>shit</code> can be reached.</p>
        )}
        <OwnerName name={sharing.ownerName} off={off} onSave={saveName} />
        <p>
          Send the link to whoever should read this. {asks}
        </p>
        {list}
        <p className="share-muted">Guests read and comment on this review alone. {agentGets}</p>
      </>
    );
    footer = (
      <div className="share-stop">
        <span className="share-muted" id="share-stop-why">
          Ends the link and guests’ access. Comments stay.
        </span>
        <Act off={off} className="small share-stop-button" aria-describedby="share-stop-why" onClick={() => void stop()}>
          Stop sharing
        </Act>
      </div>
    );
  } else {
    const nameless = !sharing.ownerName;
    const form = 'share-create';
    if (cannot) body = <p className="share-note">{CANNOT[cannot]}</p>;
    if (stopped)
      body = (
        <>
          <p className="share-note">
            <strong>{stopped === 'here' ? 'You stopped sharing.' : 'Sharing stopped.'}</strong> The link doesn’t work any more, and nobody but you can open this review. Guests’ comments stay.
          </p>
          {body}
          {!cannot && nameless && <FirstName name={name} off={!online} onChange={setName} form={form} onSubmit={() => void create()} />}
          {list}
          {!cannot && (
            <p className="share-muted">
              To share this review again, make a new link. {asks} {agentGets}
            </p>
          )}
        </>
      );
    else if (cannot)
      body = (
        <>
          {body}
          {list}
        </>
      );
    else
      body = (
        <>
          {nameless ? (
            <FirstName name={name} off={!online} onChange={setName} form={form} onSubmit={() => void create()} />
          ) : (
            <OwnerName name={sharing.ownerName} off={off} onSave={saveName} />
          )}
          <p>
            Send the link to whoever should read this. {asks}
          </p>
          <div>
            <h3>Guests can</h3>
            <ul className="share-can">
              <li>read this doc, its images and all its comments, earlier ones too, and see it change as you work on it</li>
              <li>comment and reply, under a name they type</li>
            </ul>
            <p className="share-muted">They can’t edit it, or see its history, your other files or your other reviews. {agentGets}</p>
          </div>
          {list}
        </>
      );
    if (!cannot)
      footer = (
        <div className="share-actions">
          <button type="button" className="small share-dismiss" onClick={onClose}>
            {stopped ? 'Done' : 'Cancel'}
          </button>
          <Act ref={main} off={off || (nameless && !name.trim())} className="small comment" onClick={() => void create()}>
            {stopped ? 'Create new link' : 'Create link'}
          </Act>
        </div>
      );
  }

  return (
    <Modal title="Share this review" onClose={onClose} footer={footer}>
      {/* The regions stay while empty, so what is put in them is announced. */}
      <div role="status" className="share-region">
        {!online && (
          <p className="share-note">
            <code>shit</code> can’t be reached. Until it’s back you can’t create a link, stop sharing, remove anyone or change your name, and nothing you press here is sent later.
          </p>
        )}
      </div>
      {body}
      <div role="alert" className="share-region">
        {failure && <p className="share-failure">{failure.text}</p>}
      </div>
      <div role="status" className="visually-hidden">
        {said.text && <span key={said.n}>{said.text}</span>}
      </div>
    </Modal>
  );
}

// The link, and the ways to give it to someone.
function Link({ link, since, main, say, onPress, onFailure }: { link: string; since: Date; main: Ref<HTMLButtonElement>; say: (text: string) => void; onPress: () => void; onFailure: (text: string) => void }) {
  const phone = useSyncExternalStore(onBreakpoints, () => under(40));
  const field = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const reset = useRef<number>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);

  const copy = async () => {
    onPress();
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // Which selects it.
      field.current?.focus();
      onFailure('Couldn’t copy the link: it’s selected, to copy by hand.');
      return;
    }
    say('Link copied.');
    setCopied(true);
    clearTimeout(reset.current);
    reset.current = window.setTimeout(() => setCopied(false), 2000);
  };
  // Called from the press itself, without which the browser refuses.
  const open = () => {
    onPress();
    navigator.share({ url: link }).catch((err: unknown) => {
      // Closed without sharing, or pressed again with the sheet open.
      if (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'InvalidStateError')) return;
      onFailure('Couldn’t open the share sheet. Copy the link instead.');
    });
  };

  const sheet = sharesLinks(link);
  // Its name stays, as the dialog says that it copied.
  const copyButton = (
    <button key="copy" ref={phone && sheet ? undefined : main} type="button" aria-label="Copy link" className={phone && sheet ? 'share-copy' : 'share-copy small comment'} onClick={() => void copy()}>
      {copied ? 'Copied' : phone && sheet ? 'Copy' : 'Copy link'}
    </button>
  );
  const shareButton = sheet && (
    <button key="sheet" ref={phone ? main : undefined} type="button" aria-label="Share link" className={phone ? 'share-sheet small comment' : 'share-sheet small'} onClick={open}>
      <ShareSheetIcon />
      {phone ? 'Share link' : 'Share'}
    </button>
  );
  return (
    <div>
      <div className={sheet ? 'share-link with-sheet' : 'share-link'}>
        {/* autoComplete: the browser keeps no copy of it to fill the field with again. */}
        <input ref={field} readOnly value={link} aria-label="Share link" autoComplete="off" spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
        {phone ? [copyButton, shareButton] : [shareButton, copyButton]}
      </div>
      <p className="share-muted">
        Shared since <time dateTime={since.toISOString()}>{when(since)}</time>.
      </p>
    </div>
  );
}

// The owner's name asked for before the first link, which creating saves.
function FirstName({ name, off, onChange, form, onSubmit }: { name: string; off: boolean; onChange: (name: string) => void; form: string; onSubmit: () => void }) {
  const id = useId();
  return (
    <form
      id={form}
      className="share-first-name"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <p id={`${id}-ask`}>
        <strong>Add your name first.</strong> Guests see it on your comments.
      </p>
      <input aria-label="Your name" aria-describedby={`${id}-ask ${id}-why`} placeholder="Your name" autoComplete="name" readOnly={off} value={name} onChange={(e) => onChange(e.target.value)} />
      <p id={`${id}-why`} className="share-muted">
        It’s only used in the reviews you share.
      </p>
    </form>
  );
}

// Who guests see the owner as, and the way to change it there. onSave says whether it was saved.
function OwnerName({ name, off, onSave }: { name?: string; off: boolean; onSave: (name: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string>();
  const field = useRef<HTMLInputElement>(null);
  const change = useRef<HTMLButtonElement>(null);
  const editing = draft !== undefined;
  const wasEditing = useRef(false);
  useLayoutEffect(() => {
    if (editing) {
      field.current!.focus();
      field.current!.select();
    } else if (wasEditing.current) change.current!.focus();
    wasEditing.current = editing;
  }, [editing]);
  const next = draft?.trim();
  const cantSave = off || !next;
  if (!editing)
    return (
      <p>
        Guests see you as <strong>{name ?? 'Owner'}</strong>.{' '}
        <Act ref={change} off={off} className="share-as-link" onClick={() => setDraft(name ?? '')}>
          {name ? 'Change your name' : 'Add your name'}
        </Act>
      </p>
    );
  return (
    <form
      className="share-name"
      onSubmit={(e) => {
        e.preventDefault();
        if (cantSave) return;
        void onSave(next).then((saved) => saved && setDraft(undefined));
      }}
    >
      <label>
        Your name <input ref={field} autoComplete="name" value={draft} onChange={(e) => setDraft(e.target.value)} />
      </label>
      <Act type="submit" off={cantSave} className="small">
        Save
      </Act>
      <button type="button" className="small quiet" aria-label="Cancel changing your name" onClick={() => setDraft(undefined)}>
        Cancel
      </button>
    </form>
  );
}

// Whom the owner let in, each under the name they typed, which proves nothing and is shown as text.
function People({ ref, title, guests, asksOwner, off, onRemove }: { ref: Ref<HTMLElement>; title: string; guests: Guest[]; asksOwner: boolean; off: boolean; onRemove: (g: Guest, at: number) => void }) {
  const id = useId();
  return (
    <section ref={ref} aria-labelledby={id}>
      <h3 id={id} tabIndex={-1}>
        {title}
      </h3>
      <ul className="share-people">
        {guests.map((g, i) => (
          <li key={g.id}>
            <div>
              <strong>{g.name}</strong>
              <span id={`${id}-${i}`} className="share-muted">
                {g.always ? 'Always: any review you share' : 'Only this review'} · since <time dateTime={g.since.toISOString()}>{when(g.since)}</time>
                {g.commentedAs !== undefined && ` · last commented as ${g.commentedAs}`}
              </span>
            </div>
            <Act off={off} className="small share-remove" aria-label={`Remove ${g.name}`} aria-describedby={`${id}-${i}`} onClick={() => onRemove(g, i)}>
              Remove
            </Act>
          </li>
        ))}
      </ul>
      <p className="share-muted">{asksOwner ? 'Someone you remove is out at once, and has to ask again.' : 'Someone you remove can come back with the link. Stop sharing to keep them out.'}</p>
    </section>
  );
}
