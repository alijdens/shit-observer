import { useEffect, useState } from 'react';
import { Route, Routes, useLocation, useNavigate, useParams } from 'react-router';

import { Shell } from './AppHeader';
import { COMMENT_PARAM, SHOW_WHO_ASKS, THREAD_PARAM } from './appPages';
import { HomeDemo } from './HomeDemo';
import { browserKey, guestOf, isInstanceId, pinnedInstance } from './channel/keys';
import { channelURL, openWebSocket } from './channel/websocket';
import { InstallSuggestionAfterPairing } from './InstallSuggestion';
import { Join } from './Join';
import { NewerStore } from './NewerStore';
import { Pair } from './Pair';
import { PairFirst } from './PairFirst';
import { OPEN_PAGE, type OpenPage } from './push/payload';
import { NewerStoreError } from './storeVersion';
import { pushUnder } from './viewer/backCloses';
import { keptCameFrom } from './viewer/fileMove';
import { ReviewPage, type InstanceAccess } from './viewer/ReviewPage';
import type { ReplacedState } from './viewer/threadHistory';

export function App() {
  useOpenFromWorker();
  return (
    <Shell update>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/pair" element={<Pair />} />
        <Route path="/join" element={<Join />} />
        <Route path="/i/:instance/r/:review" element={<Review />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Shell>
  );
}

// Opens the page a tapped notification asks for (push/worker.ts) in this window. Only the app's own
// worker posts to the page, and it posts a path it built.
function useOpenFromWorker() {
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  useEffect(() => {
    const container = navigator.serviceWorker;
    if (!container) return;
    const onMessage = (e: MessageEvent) => {
      const m = e.data as Partial<OpenPage> | null;
      if (m?.type !== OPEN_PAGE || typeof m.page !== 'string' || !m.page.startsWith('/')) return;
      const page = m.page;
      // The open page, or a thread of it, takes its entry: whether the thread is the open one, which gets
      // no second entry, only the review's page can tell (viewer/threadHistory.ts).
      const to = new URL(page, window.location.origin);
      // The open review with nothing to open in it, as for who asks to join: its bar has them already, over the
      // thread or file the owner is at.
      if (to.pathname === pathname && !to.search && !to.hash) return void window.dispatchEvent(new Event(SHOW_WHO_ASKS));
      const same = page === pathname + search + hash || (to.pathname === pathname && (to.searchParams.has(THREAD_PARAM) || to.searchParams.has(COMMENT_PARAM)));
      if (!same) navigate(page);
      else pushUnder(() => void navigate(page, { replace: true, state: { from: search + hash, ...keptCameFrom() } satisfies ReplacedState }));
    };
    container.addEventListener('message', onMessage);
    return () => container.removeEventListener('message', onMessage);
  }, [navigate, pathname, search, hash]);
}

// Its heading is the header's logo, so its title is no heading.
function Home() {
  return (
    <>
      <p className="home-title">Ask your agent to share a doc</p>
      <p className="home-lead">
        When it writes a plan, spec or ADR, ask it to share it with shit. It replies with a link that opens the doc here, rendered,
        ready for your comments.
      </p>
      <HomeDemo />
      <p className="home-note">Open a review link your agent shared to see its doc here.</p>
    </>
  );
}

// The instance id names, reached on the app's origin, if this browser kept its key, as paired with it or as its
// guest; null when it kept none, a NewerStoreError when a newer app changed the keys' store, undefined until
// known.
function useAccess(id: string): InstanceAccess | NewerStoreError | null | undefined {
  const [access, setAccess] = useState<InstanceAccess | NewerStoreError | null>();
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let access;
      try {
        // A pairing that ended leaves its key behind, so one that is a guest too goes by that.
        const guest = await guestOf(id);
        const instance = guest ?? (await pinnedInstance(id));
        access = instance
          ? { id, key: await browserKey(), instanceKey: instance.key, guest: !!guest, open: () => openWebSocket(channelURL(id)) }
          : null;
      } catch (err) {
        if (!(err instanceof NewerStoreError)) throw err;
        access = err;
      }
      if (!cancelled) setAccess(access);
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);
  return access;
}

function Review() {
  const { instance, review } = useParams();
  if (!isInstanceId(instance!)) return <NotFound />;
  // Keyed, so another instance's review starts from nothing rather than from this one's connection.
  return (
    <>
      <InstanceReview key={instance} id={instance!} review={review!} />
      <InstallSuggestionAfterPairing />
    </>
  );
}

function InstanceReview({ id, review }: { id: string; review: string }) {
  const access = useAccess(id);
  if (access === undefined) return null;
  if (access === null) return <PairFirst instance={id} review={review} />;
  if (access instanceof NewerStoreError) return <NewerStore />;
  return <ReviewPage review={review} access={access} />;
}

function NotFound() {
  return (
    <>
      <h1>Not found</h1>
      <p>There's no page here.</p>
    </>
  );
}
