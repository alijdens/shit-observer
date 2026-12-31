import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';

import { offlineCause, type OfflineCause } from './api/connection';
import { personName } from './api/threads';
import { BusyText } from './BusyText';
import { Card, CopyCode, ShareLinkAbout } from './Card';
import { join, type JoinResult } from './channel/join';
import { browserKey, guestOf, instanceId, keepGuestOf, pinnedInstance } from './channel/keys';
import { HandshakeError } from './channel/noise';
import { InvalidPairingLinkError, parsePairingFragment, type PairingLink } from './channel/pairing';
import {
  InstanceOfflineError,
  RelayClosedError,
  relayClosedOr,
  RelayLimitedError,
  TransportClosedError,
  VersionMismatchError,
  type Transport,
} from './channel/session';
import { joinURL, openWebSocket } from './channel/websocket';
import { guestName, keepGuestName, nameProblem } from './guestName';
import { instanceHere } from './instanceHere';
import { LINE_MISMATCH_TITLE } from './LineMismatch';
import { moveToLine } from './lineMove';
import { NewerStore } from './NewerStore';
import { OFFLINE } from './offlineWords';
import { CloseCode } from './protogen/shit/relay/v1/relay_pb';
import { REVIEW_HANDLE } from './reviewToOpen';
import { dropLink, keepLink, keptLink, type Waiting } from './shareLink';
import { NewerStoreError } from './storeVersion';
import { TheOwner, theOwner } from './viewer/reader';

// How often a page that waits asks again whether the owner answered.
const EVERY_MS = 15_000;
// The instance ends a join within 10 seconds, and the relay waits as long for it to take one. A connection still
// silent after both is one the network lost, such as while a phone slept.
const JOIN_TIMEOUT_MS = 25_000;

const CODE = /^[0-9]{4}$/;

// What a join said when it got no answer of the instance's.
type Failure =
  // The link names no review that is shared, whether it never did or no longer does.
  | { kind: 'dead' }
  | { kind: 'version'; line: number }
  | { kind: 'unreachable'; cause: OfflineCause }
  | { kind: 'limited' }
  | { kind: 'dropped' };

type State =
  | { kind: 'connecting' }
  // review: the page to open once named, for a browser that is in and kept no name.
  | { kind: 'name'; ownerName?: string; asksOwner: boolean; asking?: boolean; review?: string }
  | ({ kind: 'waiting' } & Waiting)
  | { kind: 'in'; review: string }
  | { kind: 'denied' | 'full' | 'too_many_waiting'; ownerName?: string }
  | { kind: 'busy' | 'newer' | 'storage' }
  | { kind: 'newer-store' }
  | Failure;

export interface JoinProps {
  // Opens a transport to the join endpoint of the instance with an id.
  open?: (id: string) => Promise<Transport>;
  here?: () => Promise<string | undefined>;
}

const openJoinSocket = (id: string) => openWebSocket(joinURL(id));

// The page a share link opens: it asks for a name, asks the owner to let this browser in, waits for the answer
// and opens the review.
// Every text on it is the page's own; of what the instance sends, only the owner's name and this browser's code
// are shown, as text.
export function Join({ open = openJoinSocket, here = instanceHere }: JoinProps) {
  // From the router, so that opening another link in this tab, which only changes the fragment, starts over.
  const { hash, key, pathname } = useLocation();
  const navigate = useNavigate();
  // Not a layout effect: the router, an ancestor, hears of a navigation only once its own has run.
  useEffect(() => {
    if (!hash) return;
    keepLink({ fragment: hash });
    void navigate(pathname, { replace: true });
  }, [hash, pathname, navigate]);
  return hash ? null : <JoinLink key={key} open={open} here={here} />;
}

function parsed(fragment: string | undefined): PairingLink | undefined {
  try {
    return parsePairingFragment(fragment ?? '');
  } catch (err) {
    if (err instanceof InvalidPairingLinkError) return undefined;
    throw err;
  }
}

const visible = () => document.visibilityState !== 'hidden';

// When a page that waits joins again: every EVERY_MS while it is on screen, and at once when it comes back to it,
// giving up the join it was in, which may have hung since before a phone slept.
class Turns {
  private wake?: () => void;
  private returned = false;

  constructor(signal: AbortSignal) {
    const onVisibility = () => {
      if (!visible()) return;
      this.returned = true;
      this.wake?.();
    };
    document.addEventListener('visibilitychange', onVisibility);
    signal.addEventListener('abort', () => {
      document.removeEventListener('visibilitychange', onVisibility);
      this.wake?.();
    });
  }

  // Ends the join it is made for when the page comes back on screen meanwhile.
  givenUp(): AbortSignal {
    const join = new AbortController();
    this.wake = () => join.abort();
    return join.signal;
  }

  // answered: the last join got its answer, so what it says is news enough for a page that came back meanwhile.
  async next(answered: boolean): Promise<void> {
    if (answered) this.returned = false;
    if (!this.returned) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => visible() && this.wake?.(), EVERY_MS);
        this.wake = () => {
          clearTimeout(timer);
          this.wake = undefined;
          resolve();
        };
      });
    }
    this.returned = false;
  }
}

// One join, under name when it asks, ended by signal.
async function joinOnce(
  { open = openJoinSocket, here = instanceHere }: JoinProps,
  id: string,
  key: CryptoKeyPair,
  link: PairingLink,
  name: string | undefined,
  signal: AbortSignal,
): Promise<JoinResult | Failure> {
  let opened = false;
  let end = () => {};
  const ended = new Promise<never>((_, reject) => {
    end = () => reject(new TransportClosedError('the join was given up'));
  });
  const timer = setTimeout(end, JOIN_TIMEOUT_MS);
  signal.addEventListener('abort', end);
  const opening = open(id);
  try {
    const t = await Promise.race([opening, ended]);
    opened = true;
    return await Promise.race([join(t, key, link, name), ended]);
  } catch (e) {
    const err = relayClosedOr(e);
    if (err instanceof VersionMismatchError) return { kind: 'version', line: err.instance };
    if (err instanceof InstanceOfflineError) return { kind: 'unreachable', cause: 'instance-offline' };
    if (err instanceof RelayLimitedError) return { kind: 'limited' };
    // The relay closes so when the instance turns the join away, and an instance that reads the link's secret
    // otherwise than the link has it can't answer the handshake.
    if (err instanceof HandshakeError || (err instanceof RelayClosedError && err.code === CloseCode.PROTOCOL_ERROR)) return { kind: 'dead' };
    if (opened || signal.aborted) return { kind: 'dropped' };
    // Only a relay carries joins, so at a daemon's own origin the link works for nobody. Bounded, as a server out
    // of reach may not answer this either.
    if ((await Promise.race([here(), new Promise<undefined>((r) => setTimeout(r, 2000))])) !== undefined) return { kind: 'dead' };
    return { kind: 'unreachable', cause: offlineCause(err) };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', end);
    // Also one that opens after it was given up.
    void opening.then(
      (t) => t.close(),
      () => {},
    );
  }
}

// What a browser that is in does next. A paired one needs no name, and its pairing stays what this browser goes
// by until the review itself says that it is a guest (viewer/ReviewPage.tsx).
async function letIn(id: string, instanceKey: Uint8Array, answer: JoinResult & { kind: 'in' }): Promise<State> {
  if (!REVIEW_HANDLE.test(answer.review)) return { kind: 'newer' };
  // The page's own path, from the id of the link's key and a handle, never an address the instance gives.
  const review = `/i/${id}/r/${answer.review}`;
  const paired = (await pinnedInstance(id)) !== undefined && (await guestOf(id)) === undefined;
  if (!paired) await keepGuestOf(instanceKey);
  if (!paired && guestName() === undefined) return { kind: 'name', ownerName: personName(answer.ownerName), asksOwner: false, review };
  dropLink();
  return { kind: 'in', review };
}

// fragment: the link's, which the page took out of the address.
function JoinLink({ open, here }: JoinProps) {
  const [{ fragment, waiting: wasWaiting }] = useState(() => keptLink() ?? { fragment: '' });
  const [state, setState] = useState<State>(wasWaiting ? { kind: 'waiting', ...wasWaiting } : { kind: 'connecting' });
  // The join the page runs: the first asks nothing, and one under a name asks. Another starts over.
  const [run, setRun] = useState<{ name?: string }>({});

  useEffect(() => {
    const life = new AbortController();
    const show = (s: State) => {
      if (!life.signal.aborted) setState(s);
    };
    void (async () => {
      const link = parsed(fragment);
      if (!link) return show({ kind: 'dead' });
      const turns = new Turns(life.signal);
      try {
        const key = await browserKey();
        const id = await instanceId(link.instanceKey);
        // From here on, only the instance's answer, or a link it turns away, ends the wait.
        let waits = keptLink()?.waiting !== undefined;
        for (let name = run.name; !life.signal.aborted; name = undefined) {
          // One that asks isn't given up, or its name would be lost.
          const answer = await joinOnce({ open, here }, id, key, link, name, waits ? turns.givenUp() : life.signal);
          if (life.signal.aborted) return;
          switch (answer.kind) {
            case 'waiting': {
              if (!CODE.test(answer.code)) return show({ kind: 'newer' });
              const waiting = {
                code: answer.code,
                ownerName: personName(answer.ownerName),
                name: name ?? keptLink()?.waiting?.name ?? guestName(),
              };
              keepLink({ fragment, waiting });
              waits = true;
              show({ kind: 'waiting', ...waiting });
              break;
            }
            case 'in':
              return show(await letIn(id, link.instanceKey, answer));
            case 'not_asked':
              keepLink({ fragment });
              return show({ kind: 'name', ownerName: personName(answer.ownerName), asksOwner: answer.asksOwner });
            case 'denied':
              dropLink();
              return show({ kind: 'denied', ownerName: personName(answer.ownerName) });
            case 'full':
            case 'too_many_waiting':
              return show({ kind: answer.kind, ownerName: personName(answer.ownerName) });
            case 'unknown':
              return show({ kind: 'newer' });
            case 'dead':
              dropLink();
              return show(answer);
            case 'version':
              // The page of the instance's line takes the secret from its address, as this one did.
              if (!moveToLine(answer.line, fragment)) return show(answer);
              dropLink();
              return;
            default:
              if (!waits) return show(answer);
          }
          await turns.next(answer.kind === 'waiting');
        }
      } catch (err) {
        show({ kind: err instanceof NewerStoreError ? 'newer-store' : 'storage' });
      }
    })();
    return () => life.abort();
  }, [open, here, fragment, run]);

  const retry = () => {
    setState({ kind: 'connecting' });
    setRun({});
  };
  const onName = (name: string) => {
    keepGuestName(name);
    if (state.kind !== 'name') return;
    if (state.review !== undefined) {
      dropLink();
      setState({ kind: 'in', review: state.review });
      return;
    }
    setState({ ...state, asking: true });
    setRun({ name });
  };

  if (state.kind === 'newer-store') return <NewerStore />;
  // Replaced, so that going back doesn't open the link's page, which no longer has the link.
  if (state.kind === 'in') return <Navigate to={state.review} replace />;
  return <JoinState state={state} onName={onName} onRetry={retry} />;
}

type Shown = Exclude<State, { kind: 'newer-store' | 'in' }>;

// The states that are a title and a line. tone: something is wrong with the link, rather than for now.
function words(state: Exclude<Shown, { kind: 'connecting' | 'name' | 'waiting' }>): { title: string; text: string; tone?: 'problem'; again?: 'Try again' | 'Reload' } {
  switch (state.kind) {
    case 'dead':
      return { title: "This link doesn't work any more", text: 'Ask whoever sent it for a new one.', tone: 'problem' };
    case 'denied':
      return { title: `${TheOwner(shownBy(state))} didn't let you in`, text: "This browser can't ask again with this link.", tone: 'problem' };
    case 'full':
      return { title: 'This review is full', text: `It has as many people as it can take. Tell ${theOwner(shownBy(state))}, who shared it.`, tone: 'problem' };
    case 'too_many_waiting':
      return { title: 'Too many people are waiting', text: `${TheOwner(shownBy(state))} has others to answer first. Try again later.`, again: 'Try again' };
    case 'busy':
      return { title: 'Too many people are joining right now', text: 'Try again in a moment.', again: 'Try again' };
    case 'limited':
      return { title: 'Server busy', text: 'The server is limiting connections from this browser or its network for now. Try again in a minute.', again: 'Try again' };
    case 'dropped':
      return { title: 'The connection closed before an answer', text: 'Nothing is wrong with the link.', again: 'Try again' };
    case 'unreachable': {
      if (state.cause === 'instance-offline') {
        return { title: "This review can't be reached", text: 'The computer it was shared from may be asleep or offline.', again: 'Try again' };
      }
      const { title, line, check } = OFFLINE[state.cause];
      return { title, text: `${line} ${check}`, again: 'Try again' };
    }
    case 'version':
      return {
        title: LINE_MISMATCH_TITLE,
        text: 'This page moved to the version shit speaks where the review was shared, and they still don’t match. Ask whoever sent the link to update shit, then open it again.',
        tone: 'problem',
      };
    case 'storage':
      return {
        title: "This browser can't join",
        text: "It doesn't let this page store its key, as in some private windows. Open the link in a regular window.",
        tone: 'problem',
      };
    case 'newer':
      return { title: 'This page is out of date', text: 'shit answered with something this version of the page doesn’t know. Reload it to get the newer one.', tone: 'problem', again: 'Reload' };
  }
}

const shownBy = ({ ownerName }: { ownerName?: string }) => ({ guest: true, ownerName });

// The digits apart, so that a screen reader says each.
const digits = (code: string) => [...code].join(' ');

function titleOf(state: Shown): string {
  switch (state.kind) {
    case 'connecting':
      return 'Joining a review';
    case 'name':
      return `${TheOwner(shownBy(state))} shared a review with you`;
    case 'waiting':
      return `Waiting for ${theOwner(shownBy(state))}`;
    default:
      return words(state).title;
  }
}

// What a screen reader hears once the page got to state by itself.
function saidOf(state: Shown): string {
  switch (state.kind) {
    case 'connecting':
    case 'name':
      return titleOf(state);
    case 'waiting':
      return `${titleOf(state)}. Your code is ${digits(state.code)}.`;
    default: {
      const { title, text } = words(state);
      return `${title}. ${text}`;
    }
  }
}

function JoinState({ state, onName, onRetry }: { state: Shown; onName: (name: string) => void; onRetry: () => void }) {
  // Each state is said once: by the focus, which goes to its title when what had it went with the last state, or
  // else by the live region, which stays in the page so that its changes are heard, and changes only with what
  // it says.
  const said = saidOf(state);
  const region = useRef<HTMLParagraphElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focused = useRef<Element>(null);
  const first = useRef(true);
  useLayoutEffect(() => {
    // The page as it opens is read as any other.
    if (first.current) {
      first.current = false;
      return;
    }
    const lost = focused.current !== null && !focused.current.isConnected;
    focused.current = null;
    if (lost) heading.current?.focus();
    region.current!.textContent = lost ? '' : said;
  }, [said]);

  const title = titleOf(state);
  let body: ReactNode;
  let tone: 'problem' | undefined;
  switch (state.kind) {
    case 'connecting':
      body = (
        <p className="waiting">
          <BusyText unsaid>Connecting…</BusyText>
        </p>
      );
      break;
    case 'name':
      body = <NameForm state={state} onName={onName} />;
      break;
    case 'waiting':
      body = <WaitingBody state={state} />;
      break;
    default: {
      const { text, again, tone: problem } = words(state);
      tone = problem;
      body = (
        <>
          <p>{text}</p>
          {again && (
            <p>
              <button type="button" className="primary" onClick={again === 'Reload' ? () => location.reload() : onRetry}>
                {again}
              </button>
            </p>
          )}
        </>
      );
    }
  }
  return (
    <div
      className="join"
      onFocus={(e) => {
        focused.current = e.target;
      }}
      onBlur={(e) => {
        // A window left for another keeps its focused element, and gives it the focus back.
        if (document.activeElement !== e.target) focused.current = null;
      }}
    >
      <p ref={region} role="status" className="visually-hidden" />
      <Card
        title={title}
        tone={tone}
        heading={heading}
        about={<ShareLinkAbout asks={state.kind !== 'name' || state.asksOwner} />}
      >
        {body}
      </Card>
    </div>
  );
}

function NameForm({ state, onName }: { state: State & { kind: 'name' }; onName: (name: string) => void }) {
  const [name, setName] = useState(() => guestName() ?? '');
  const [problem, setProblem] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (state.asking) return;
    const typed = name.trim();
    const wrong = nameProblem(typed);
    setProblem(wrong);
    if (wrong === undefined) onName(typed);
    else input.current!.focus();
  };
  const owner = theOwner(shownBy(state));
  return (
    <form className="join-form" noValidate onSubmit={submit}>
      <p>Read the doc and comment on any passage. Say who you are, and {state.asksOwner ? `${owner} lets you in` : 'the review opens'}.</p>
      <label htmlFor={`${id}name`}>Your name</label>
      <input
        ref={input}
        id={`${id}name`}
        type="text"
        autoComplete="name"
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          setProblem(undefined);
        }}
        aria-invalid={problem !== undefined}
        aria-describedby={problem === undefined ? `${id}hint` : `${id}problem ${id}hint`}
      />
      <p id={`${id}problem`} role="alert" className="join-problem">
        {problem}
      </p>
      <p id={`${id}hint`} className="join-hint">
        Everyone in this review sees it on your comments. This browser remembers it for next time.
      </p>
      {/* Not disabled while it asks, which would drop the focus. */}
      <button type="submit" className="comment" aria-disabled={state.asking}>
        {state.asksOwner ? 'Ask to join' : 'Open the review'}
      </button>
    </form>
  );
}

function WaitingBody({ state }: { state: State & { kind: 'waiting' } }) {
  const [owner, Owner] = [theOwner(shownBy(state)), TheOwner(shownBy(state))];
  return (
    <>
      <p>
        {Owner} sees that {state.name === undefined ? 'you want' : <><strong>{state.name}</strong> wants</>} to join.
      </p>
      <div className="pair-code">
        <p className="label">Your code</p>
        <CopyCode code={state.code} spoken={digits(state.code)} />
      </div>
      <ol className="steps">
        <li>{Owner} may ask you for this code, to check it’s you.</li>
        <li>Once {owner} lets you in, the review opens here. You can close this page and open the link again later.</li>
      </ol>
      <p className="pair-warning">Only give the code to the person who sent you the link.</p>
      <p className="waiting">
        <BusyText unsaid>{`Waiting for ${owner}’s answer…`}</BusyText>
      </p>
    </>
  );
}
