// Who asks to join the shared review, and the owner's answer: a
// bar of one line under the header, whose Details open over the page, and on a phone a sheet that holds it all. Nothing
// of it opens, takes the focus or moves the doc by itself. A guest typed
// the name, so it is text on one line, in a weight of its own, and in quotes where it is only heard. Details have it whole,
// in both.
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref, type RefObject } from 'react';

import { theAgent } from '../agentName';
import { NotConnectedError } from '../api/client';
import type { Sharing } from '../api/reviews';
import type { Asking, OwnersAnswer } from '../api/share';
import { HeaderAsks } from '../AppHeader';
import { onBreakpoints, under } from '../breakpoints';
import { useAgentName } from './agentNameContext';
import { ANSWERS_WAIT_MS, askToJoin, useDocStays } from './asks';
import { useDismiss } from './dismiss';
import { FOCUS_BACK } from './keyboard';
import { Modal } from './Modal';
import type { ShareCommands } from './reviewInputs';
import { Act } from './ShareDialog';

// The setting that has nobody asked about, which only a terminal of the owner's machine changes.
const TURN_OFF = 'shit config set sharing.approve_guests false';

// Why an answer didn't go through.
interface Note {
  asking: Asking;
  text: string;
  // The connection dropped before the instance answered, on these commands.
  lost?: ShareCommands;
  // They no longer wait, so there is only why to read. Unset until the page took in what came before the refusal.
  gone?: boolean;
}

interface Sending {
  asking: Asking;
  answer: OwnersAnswer;
}

const wasAnswered = ({ asking: { name }, answer }: Sending) =>
  answer === 'denied' ? `“${name}” was denied.` : `“${name}” is let in, to ${answer === 'always' ? 'any review you share' : 'this review'}.`;

function focusDoc() {
  const frame = document.querySelector<HTMLElement>('iframe.doc-frame');
  frame?.focus({ preventScroll: true });
  // The field a block is edited in.
  if (frame?.hasAttribute('data-editing')) frame.dispatchEvent(new Event(FOCUS_BACK));
}

export interface GuestAsksProps {
  // Unset where the page offers no sharing.
  sharing?: Sharing;
  // Whether sharing is as the instance has it now, rather than as last known.
  live: boolean;
  // Unset while the instance can't be reached.
  share?: ShareCommands;
}

export function GuestAsks({ sharing, live, share }: GuestAsksProps) {
  const phone = useSyncExternalStore(onBreakpoints, () => under(40));
  const [sending, setSending] = useState<Sending>();
  // The last one answered here, whom the instance may still have as waiting.
  const [answered, setAnswered] = useState<string>();
  const [note, setNote] = useState<Note>();
  const [open, setOpen] = useState(false);
  const [said, setSaid] = useState({ n: 0, text: '' });
  const say = (text: string) => setSaid(({ n }) => ({ n: n + 1, text }));

  const waiting = (sharing?.asking ?? []).filter((a) => a.id !== answered);
  if (note) {
    const waits = waiting.some((a) => a.id === note.asking.id);
    if (note.lost ? !waits || (share && share !== note.lost) : note.gone === false && !waits) setNote(undefined);
    else if (note.gone === undefined) setNote({ ...note, gone: !note.lost && !waits });
  }
  const gone = note?.gone ? note : undefined;
  const current = sending?.asking ?? gone?.asking ?? waiting.at(0);
  const more = waiting.filter((a) => a.id !== current?.id).length;
  if (open && !current) setOpen(false);

  // An answer is to what the owner saw, name included.
  const whom = current && `${current.id} ${current.typed}`;
  const [ready, setReady] = useState<string>();
  useEffect(() => {
    if (whom === undefined) return;
    const timer = setTimeout(() => setReady(whom), ANSWERS_WAIT_MS);
    return () => clearTimeout(timer);
  }, [whom]);
  const off = !share || !!sending || ready !== whom;

  const barName = useRef<HTMLElement>(null);
  const sheetName = useRef<HTMLElement>(null);
  // Set once a press of the owner's here is done with, or what had the focus goes with the bar or the sheet.
  const focusDue = useRef(false);
  const answer = async (given: OwnersAnswer) => {
    if (off || !current) return;
    const sent = { asking: current, answer: given };
    setNote(undefined);
    setSending(sent);
    try {
      await share.answer(current, given);
      setAnswered(current.id);
      say(wasAnswered(sent));
    } catch (err) {
      const lost = err instanceof NotConnectedError;
      const text = lost ? 'The connection dropped, so that may not have gone through. What shows here once it’s back is how it is.' : err instanceof Error ? err.message : String(err);
      setNote({ asking: current, text, ...(lost && { lost: share }) });
      say(text);
    }
    focusDue.current = true;
    setSending(undefined);
  };

  // The focus goes to whoever comes next, or back to the doc, unless the owner took it elsewhere.
  const shown = whom && `${whom} ${!!gone}`;
  const lastShown = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (sending) return;
    const at = document.activeElement;
    const nowhere = !at || at === document.body;
    const inside = [barName, sheetName].some((name) => name.current?.closest('.asks-bar, dialog')?.contains(at));
    if (shown !== lastShown.current && (inside || (nowhere && focusDue.current))) {
      const name = sheetName.current ?? barName.current;
      if (name) name.focus({ preventScroll: true });
      else focusDoc();
    }
    lastShown.current = shown;
    focusDue.current = false;
  });

  // Each asking is said once. What is under an open dialog isn't heard, so it waits for the dialog to close, which
  // moves the focus.
  const heard = useRef(new Set<string>());
  const announce = useEffectEvent(() => {
    const fresh = waiting.filter((a) => !heard.current.has(a.id));
    if (!live || fresh.length === 0) return;
    if ([...document.querySelectorAll('dialog[open]')].some((d) => !d.contains(sheetName.current))) return;
    for (const a of fresh) heard.current.add(a.id);
    say(fresh.length === 1 ? `Someone asks to join this review, under the name “${fresh[0].name}”.` : `${askToJoin(fresh.length)} this review.`);
  });
  const ids = waiting.map((a) => a.id).join(' ');
  useEffect(() => announce(), [ids, live]);
  useEffect(() => {
    const moved = () => announce();
    document.addEventListener('focusin', moved);
    return () => document.removeEventListener('focusin', moved);
  }, []);

  const { room, held } = useDocStays();

  const speaks = (
    <div role="status" className="visually-hidden">
      {said.text && <span key={said.n}>{said.text}</span>}
    </div>
  );
  const answers = current && <Answers name={current.name} off={off} onAnswer={(a) => void answer(a)} />;
  const ok = (
    <button
      type="button"
      className="small"
      onClick={() => {
        focusDue.current = true;
        setNote(undefined);
      }}
    >
      OK
    </button>
  );
  const about = current && (
    <About asking={current} asksOwner={!!sharing?.asksOwner} offline={!share} note={note?.text}>
      {phone && <div className="asks-answers">{answers}</div>}
    </About>
  );
  return (
    <>
      <div ref={room} aria-hidden="true" />
      <HeaderAsks>
        <Place onHeight={held}>
          {current && (
            <Bar focusDue={focusDue}>
              <Words ref={barName} asking={current} sending={sending} gone={gone} />
              {!phone && !gone && (
                <span className="asks-code">
                  <span className="asks-code-word">Code </span>
                  <b>{current.code}</b>
                </span>
              )}
              {more > 0 && <span className="asks-more">+{more} more</span>}
              {!phone && !gone && note && (
                <span className="asks-note" title={note.text}>
                  {note.text}
                </span>
              )}
              <span className="asks-actions">
                {phone ? (
                  <button type="button" className="small comment" aria-haspopup="dialog" aria-label={`${gone ? 'Details about' : 'Answer'} “${current.name}”`} onClick={() => setOpen(true)}>
                    {gone ? 'Details' : 'Answer'}
                  </button>
                ) : gone ? (
                  ok
                ) : (
                  <>
                    <Details open={open} onOpen={setOpen}>
                      {about}
                    </Details>
                    {answers}
                  </>
                )}
              </span>
            </Bar>
          )}
          {speaks}
        </Place>
      </HeaderAsks>
      {phone && open && current && (
        <Sheet title={<Words ref={sheetName} asking={current} sending={sending} gone={gone} title />} focusDue={focusDue} onClose={() => setOpen(false)}>
          {more > 0 && <p className="share-muted">+{more} more after this</p>}
          {gone ? (
            <>
              <p>{gone.text}</p>
              {ok}
            </>
          ) : (
            about
          )}
          {speaks}
        </Sheet>
      )}
    </>
  );
}

// What the header holds of this, which may take it only after the first render.
function Place({ onHeight, children }: { onHeight: (height: number) => void; children: ReactNode }) {
  const place = useRef<HTMLDivElement>(null);
  const tell = useEffectEvent(() => onHeight(place.current!.offsetHeight));
  useLayoutEffect(() => tell());
  // A notice under it, or the window, changes its height without a render of this.
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => tell());
    observer.observe(place.current!, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={place} className="asks-place">
      {children}
    </div>
  );
}

// Notes, as what el is in goes, that it had the focus.
function useTakesFocusAlong(el: RefObject<HTMLElement | null>, focusDue: RefObject<boolean>) {
  useLayoutEffect(() => {
    const node = el.current?.closest('.asks-bar, dialog');
    return () => {
      if (node?.contains(document.activeElement)) focusDue.current = true;
    };
  }, [el, focusDue]);
}

function Bar({ focusDue, children }: { focusDue: RefObject<boolean>; children: ReactNode }) {
  const bar = useRef<HTMLElement>(null);
  useTakesFocusAlong(bar, focusDue);
  return (
    <section ref={bar} className="asks-bar" aria-label="Asking to join">
      <div className="asks-line">{children}</div>
    </section>
  );
}

function Sheet({ title, focusDue, onClose, children }: { title: ReactNode; focusDue: RefObject<boolean>; onClose: () => void; children: ReactNode }) {
  const inside = useRef<HTMLDivElement>(null);
  useTakesFocusAlong(inside, focusDue);
  return (
    <Modal title={title} onClose={onClose}>
      <div ref={inside} className="asks-sheet">
        {children}
      </div>
    </Modal>
  );
}

// Who asks, and what becomes of it. The name takes the focus for what follows it. title: over the note that says why
// they are gone.
function Words({ ref, asking: { name }, sending, gone, title }: { ref: Ref<HTMLElement>; asking: Asking; sending?: Sending; gone?: Note; title?: boolean }) {
  const denied = sending?.answer === 'denied';
  return (
    <span className={gone && !title ? 'asks-words gone' : 'asks-words'}>
      {sending && <span>{denied ? 'Denying ' : 'Letting '}</span>}
      <bdi ref={ref} tabIndex={-1} className="asks-name" title={name}>
        {name}
      </bdi>
      {!(gone && title) && <span className="asks-rest">{sending ? (denied ? '…' : ' in…') : gone ? `: ${gone.text}` : ' wants to join'}</span>}
    </span>
  );
}

function Answers({ name, off, onAnswer }: { name: string; off: boolean; onAnswer: (a: OwnersAnswer) => void }) {
  return (
    <>
      <Act off={off} className="small comment" aria-label={`Always let in “${name}”`} onClick={() => onAnswer('always')}>
        Always let in
      </Act>
      <Act off={off} className="small" aria-label={`Just this once “${name}”`} onClick={() => onAnswer('once')}>
        Just this once
      </Act>
      <Act off={off} className="small asks-deny" aria-label={`Deny “${name}”`} onClick={() => onAnswer('denied')}>
        Deny
      </Act>
    </>
  );
}

// What the line leaves out, in a card over the page.
function Details({ open, onOpen, children }: { open: boolean; onOpen: (open: boolean) => void; children: ReactNode }) {
  const box = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const id = useId();
  useDismiss(box, open, (focus) => {
    onOpen(false);
    if (focus) button.current?.focus();
  });
  useLayoutEffect(() => {
    if (open) card.current!.focus({ preventScroll: true });
  }, [open]);
  return (
    <span ref={box}>
      <button ref={button} type="button" className="small asks-details" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => onOpen(!open)}>
        Details <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div ref={card} id={id} role="group" aria-label="Details" tabIndex={-1} className="asks-card">
          {children}
        </div>
      )}
    </span>
  );
}

// children: what goes after whom to check.
function About({ asking, asksOwner, offline, note, children }: { asking: Asking; asksOwner: boolean; offline: boolean; note?: string; children?: ReactNode }) {
  const agent = useAgentName();
  return (
    <>
      {offline && (
        <p className="share-note">
          <code>shit</code> can’t be reached. Until it’s back you can’t answer, and nothing you press here is sent later.
        </p>
      )}
      {note && <p className="share-failure">{note}</p>}
      <p className="asks-check">
        They typed the name “<bdi>{asking.name}</bdi>” themselves. To check who it is, ask them for the code they see: <b className="asks-code-shown">{asking.code}</b>
      </p>
      {children}
      <p className="asks-meaning">
        <b>Always</b>: this browser gets into any review you share, with its link, without asking. <b>Once</b>: only this review, until you stop sharing it.
      </p>
      {asksOwner && (
        <div className="guest-hint">
          <p>
            <b>Rather not be asked?</b> A setting lets in anyone with the link. Asking is on because links get forwarded. Turn it off where {theAgent(agent)} runs:
          </p>
          <code>{TURN_OFF}</code>
        </div>
      )}
    </>
  );
}
