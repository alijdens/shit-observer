import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation } from 'react-router';

import { offlineCause, type OfflineCause } from './api/connection';
import { BusyText } from './BusyText';
import { browserKey, instanceId, pinInstance } from './channel/keys';
import { initiatePairing, InvalidPairingLinkError, pairingOutcome, parsePairingFragment, type Pairing } from './channel/pairing';
import {
  InstanceOfflineError,
  RelayClosedError,
  relayClosedOr,
  RelayLimitedError,
  VersionMismatchError,
  type Transport,
} from './channel/session';
import { openWebSocket, pairingURL } from './channel/websocket';
import { deviceDescription } from './deviceDescription';
import { AFTER_PAIRING } from './install';
import { instanceHere } from './instanceHere';
import { InstallSuggestion } from './InstallSuggestion';
import { LINE_MISMATCH_TITLE, LineMismatchText } from './LineMismatch';
import { moveToLine } from './lineMove';
import { NewerStore } from './NewerStore';
import { OFFLINE } from './offlineWords';
import type { PairingRefused_Reason } from './protogen/shit/channel/v1/channel_pb';
import { pairingRefusal } from './refusals';
import { REVIEW_HANDLE, takeReview } from './reviewToOpen';
import { NewerStoreError } from './storeVersion';
import { useServedByDaemon } from './viewer/servedByDaemon';

type State =
  | { kind: 'connecting' }
  | { kind: 'broken' }
  | { kind: 'storage' }
  | { kind: 'newer-store' }
  | { kind: 'unanswered' }
  | { kind: 'unreachable'; cause: OfflineCause }
  | { kind: 'offline' }
  | { kind: 'limited' }
  | { kind: 'dropped' }
  | { kind: 'version' }
  | { kind: 'waiting'; instanceName: string; code: string }
  | { kind: 'approved'; instanceName: string; review?: string }
  | { kind: 'denied' }
  | { kind: 'refused'; reason: PairingRefused_Reason }
  | { kind: 'closed'; review?: string };

const openPairingSocket = (id: string) => openWebSocket(pairingURL(id));

// The page a `shit pair` link opens: it handshakes with the instance with the link's key and secret,
// which stay in the fragment, shows the code the owner confirms where the agent runs, and waits for the
// answer. Every text on it is the page's own; of what the instance sends, only its name is shown, as
// text. The link names no instance: open is given the id of
// the key in it. The link of a doc shared before any browser was paired also names the review, which
// the page opens once paired; a link that names none opens the review this browser was last asked to
// open, if it was of the same instance (PairFirst). Either way only a review of the instance it paired
// with, never another page.
export function Pair({
  open = openPairingSocket,
  here = instanceHere,
}: {
  open?: (id: string) => Promise<Transport>;
  here?: () => Promise<string | undefined>;
}) {
  // From the router, so that opening another link in this tab, which only changes the fragment, starts
  // over.
  const { hash: fragment, search } = useLocation();
  const review = new URLSearchParams(search).get('review');
  return (
    <PairLink
      key={search + fragment}
      fragment={fragment}
      review={review !== null && REVIEW_HANDLE.test(review) ? review : undefined}
      open={open}
      here={here}
    />
  );
}

function PairLink({
  fragment,
  review,
  open,
  here,
}: {
  fragment: string;
  review?: string;
  open: (id: string) => Promise<Transport>;
  here: () => Promise<string | undefined>;
}) {
  const [state, setState] = useState<State>({ kind: 'connecting' });
  const loopback = useServedByDaemon(here);
  const [attempt, setAttempt] = useState(0);
  const retry = () => {
    setState({ kind: 'connecting' });
    setAttempt((a) => a + 1);
  };

  useEffect(() => {
    let cancelled = false;
    let close = () => {};
    const update = (s: State) => {
      if (!cancelled) setState(s);
    };
    (async () => {
      let link;
      try {
        link = parsePairingFragment(fragment);
      } catch (err) {
        if (err instanceof InvalidPairingLinkError) return update({ kind: 'broken' });
        throw err;
      }
      let key;
      try {
        key = await browserKey();
      } catch (err) {
        return update({ kind: err instanceof NewerStoreError ? 'newer-store' : 'storage' });
      }
      if (cancelled) return;
      const id = await instanceId(link.instanceKey);
      let pairing: Pairing;
      let opened = false;
      try {
        // Closed on teardown even mid-handshake, which would otherwise hold one of the offer's requests.
        const t = await open(id);
        opened = true;
        close = () => t.close();
        if (cancelled) return close();
        pairing = await initiatePairing(t, key, link, deviceDescription(navigator.userAgent));
      } catch (e) {
        const err = relayClosedOr(e);
        // The instance answers before refusing another line, so the offer is as good on the instance's
        // line, which the page moves to unless it was moved here already.
        if (err instanceof VersionMismatchError) return moveToLine(err.instance) ? undefined : update({ kind: 'version' });
        if (err instanceof InstanceOfflineError) return update({ kind: 'offline' });
        if (err instanceof RelayLimitedError) return update({ kind: 'limited' });
        // The relay's other closes (idle, a protocol error) say nothing of the link either.
        if (err instanceof RelayClosedError) return update({ kind: 'dropped' });
        // The connection never opened, so nothing reached the instance and the link may be fine. A
        // WebSocket doesn't tell a server out of reach from one that refused before the upgrade.
        if (!opened) {
          // Unless the page's own daemon answers as another instance: it refuses the ids that aren't its own.
          // Bounded, as a server out of reach may not answer this either; a relay never names an id.
          const daemon = await Promise.race([here(), new Promise<undefined>((r) => setTimeout(r, 2000))]);
          if (daemon !== undefined && daemon !== id) return update({ kind: 'unanswered' });
          return update({ kind: 'unreachable', cause: offlineCause(err) });
        }
        // The instance doesn't answer a link it can't use, so nobody learns whether an offer exists.
        return update({ kind: 'unanswered' });
      }
      if (cancelled) return;
      // Kept before any answer: an approval stands even if PairingApproved never arrives, and the
      // channel handshake then tells whether this browser is paired.
      try {
        await pinInstance({ key: link.instanceKey, name: pairing.instanceName });
      } catch (err) {
        close();
        return update({ kind: err instanceof NewerStoreError ? 'newer-store' : 'storage' });
      }
      update({ kind: 'waiting', instanceName: pairing.instanceName, code: pairing.code });
      let outcome;
      try {
        outcome = await pairingOutcome(pairing.session);
      } catch {
        return update({ kind: 'closed', review: review && `/i/${id}/r/${review}` });
      }
      switch (outcome.kind) {
        case 'approved': {
          const remembered = takeReview(id);
          return update({
            kind: 'approved',
            instanceName: pairing.instanceName,
            review: review ? `/i/${id}/r/${review}` : remembered,
          });
        }
        case 'denied':
          return update({ kind: 'denied' });
        case 'refused':
          return update({ kind: 'refused', reason: outcome.reason });
      }
    })();
    return () => {
      cancelled = true;
      close();
    };
  }, [fragment, review, open, here, attempt]);

  const newLink = review === undefined ? 'pair' : 'share';
  switch (state.kind) {
    case 'connecting':
      return <PairCode review={review !== undefined} />;
    case 'broken':
      return (
        <Problem title="This link is broken">
          Copy the whole link <code>shit pair</code> printed.
        </Problem>
      );
    case 'storage':
      return (
        <Problem title="This browser can't keep its pairing">
          It doesn't let this page store its key, as in some private windows. Open the link in a regular window.
        </Problem>
      );
    case 'newer-store':
      return <NewerStore />;
    case 'unanswered':
      return (
        <Problem title="This link expired or isn't valid" newLink={newLink} />
      );
    case 'unreachable': {
      // On loopback the page's own daemon is the only server, so whatever failed short of this device's
      // network is the instance.
      if (loopback && state.cause === 'server-unreachable') return <InstanceOffline />;
      const { title, line, check } = OFFLINE[state.cause];
      return (
        <PairCard title={title} role="status">
          <p>
            {line} {check}
          </p>
          <p>
            <button type="button" className="primary" onClick={retry}>
              Try again
            </button>
          </p>
        </PairCard>
      );
    }
    case 'offline':
      return <InstanceOffline />;
    case 'limited':
      // Nothing reached the instance, so the link is as good as before.
      return (
        <PairCard title="Server busy" role="status">
          <p>
            The server is limiting connections from this browser or its network for now. Open this link again in a
            minute.
          </p>
        </PairCard>
      );
    case 'dropped':
      return (
        <PairCard title="The server closed the connection" role="status">
          <p>Open this link again.</p>
        </PairCard>
      );
    case 'version':
      return (
        <Problem title={LINE_MISMATCH_TITLE}>
          <LineMismatchText />
        </Problem>
      );
    case 'waiting':
      return <PairCode instanceName={state.instanceName} code={state.code} review={review !== undefined} />;
    case 'approved':
      // Replaced, so that going back doesn't open the used link.
      if (state.review) return <Navigate to={state.review} replace state={AFTER_PAIRING} />;
      return (
        <>
          <PairCard title="Paired" role="status" tone="done">
            <p>
              This browser is paired with <strong>{state.instanceName || 'unnamed'}</strong>: the review links your
              agent shares open here.
            </p>
            <p>
              <Link to="/" className="primary">
                What to do next
              </Link>
            </p>
          </PairCard>
          <InstallSuggestion />
        </>
      );
    case 'denied':
      return (
        <Problem title="Denied" newLink={newLink}>
          The request was denied where your agent runs, so this browser isn't paired.
        </Problem>
      );
    case 'refused':
      return (
        <Problem title="This link can't be used" newLink={newLink}>
          {pairingRefusal(state.reason)}
        </Problem>
      );
    case 'closed':
      return (
        <Problem title="The connection to shit closed before an answer" newLink={newLink}>
          {state.review ? (
            <>
              If the code was confirmed, this browser is paired anyway: <Link to={state.review}>open the doc</Link>. If
              not:
            </>
          ) : (
            'If the code was confirmed, this browser is paired anyway and review links open here. If not:'
          )}
        </Problem>
      );
  }
}

// A state of the instance, not a problem with the link.
function InstanceOffline() {
  return (
    <PairCard title="Instance offline" role="status">
      <p>
        <code>shit</code> isn't connected right now: its machine may be asleep, or its sandbox gone. Open this link
        again once it's back.
      </p>
    </PairCard>
  );
}

// newLink says how to get a new link: from `shit pair`, or, for a link that opens a shared review, by
// sharing the doc again.
function Problem({
  title,
  newLink,
  children,
}: {
  title: string;
  newLink?: 'pair' | 'share';
  children?: ReactNode;
}) {
  return (
    <PairCard title={title} role="alert" tone="problem">
      {children && <p>{children}</p>}
      {newLink && (
        <ol className="steps">
          {newLink === 'share' ? (
            <li>Ask your agent to share the doc again.</li>
          ) : (
            <li>
              Run <code>shit pair</code> again where your agent runs, or ask your agent to.
            </li>
          )}
          <li>Open the new link in this browser.</li>
        </ol>
      )}
    </PairCard>
  );
}

// The card every state of the pair page is drawn in, and the page that asks to pair first. Its closing
// lines say what S.H.I.T. is and what pairing allows, for someone who opens it knowing neither.
export function PairCard({
  title,
  role,
  tone,
  children,
}: {
  title: string;
  role?: 'alert' | 'status';
  tone?: 'problem' | 'done';
  children: ReactNode;
}) {
  return (
    <div className={tone ? `pair-card ${tone}` : 'pair-card'}>
      <section role={role}>
        <h1>{title}</h1>
        {children}
      </section>
      <div className="pair-about">
        <p>S.H.I.T. is for reviewing what your coding agent writes, in your browser.</p>
        <p>
          Pairing lets this browser read and comment on the reviews of the <code>shit</code> where your agent runs, and
          nothing else.
        </p>
      </div>
    </div>
  );
}

// The code, which copies itself when tapped, for the owner to type or tell where the agent runs. Where
// the clipboard refuses (no permission, an insecure origin) it selects the code to copy by hand instead.
function CopyCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const text = useRef<HTMLSpanElement>(null);
  const reset = useRef<number>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      getSelection()?.selectAllChildren(text.current!);
      return;
    }
    setCopied(true);
    clearTimeout(reset.current);
    reset.current = window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <>
      <button type="button" className="code" aria-label={`Copy code ${code}`} onClick={copy}>
        <span ref={text}>{code}</span>
        <svg className="copy-icon" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
          <path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H3.5A1.5 1.5 0 0 0 2 3v5.5A1.5 1.5 0 0 0 3.5 10H4" />
        </svg>
      </button>
      <p className="copied" role="status">
        {copied && 'Copied'}
      </p>
    </>
  );
}

// What the owner confirms where the agent runs, or, before the instance answers, where it will be. The
// instance supplied only instanceName and, through its key, the code, and both are text.
// With review, the page opens a shared review once paired.
export function PairCode({ instanceName, code, review }: { instanceName?: string; code?: string; review?: boolean }) {
  return (
    <PairCard title="Pair this browser">
      {instanceName !== undefined && (
        <p>
          With <strong>{instanceName || 'unnamed'}</strong>
        </p>
      )}
      <div className="pair-code">
        <p className="label">Your code</p>
        {code === undefined ? (
          <p className="connecting">
            <BusyText>Connecting to shit…</BusyText>
          </p>
        ) : (
          <CopyCode code={code} />
        )}
      </div>
      <ol className="steps">
        <li>Compare this code with the one shown where your agent runs.</li>
        <li>
          If they match, approve it there: type it into <code>shit pair</code>, or tell it to your agent.
        </li>
        {review && <li>Once it's approved, the doc your agent shared opens here.</li>}
      </ol>
      <p className="pair-warning">
        Approve only a code you see in your own browser: one someone else sends you would pair their browser, not
        yours.
      </p>
      {code !== undefined && (
        <p className="waiting">
          <BusyText>Waiting for the answer…</BusyText>
        </p>
      )}
    </PairCard>
  );
}
