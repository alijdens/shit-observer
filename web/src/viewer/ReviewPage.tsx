// The review page on this browser's instance: its connection, the review followed through the cache, and
// the comments sent from this device, around the page itself (ReviewScreen.tsx).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Client, RequestError } from '../api/client';
import { keepConnected, offlineCause, type ConnectionStatus } from '../api/connection';
import { editDoc, tellAgent } from '../api/edits';
import { openFile, type FileOutcome } from '../api/files';
import { openLinkedDoc } from '../api/linkedDocs';
import { getDocVersion, getFileVersion, listDocVersions, listFileVersions, type DocVersion } from '../api/reviews';
import { getSettings, setSetting, type BrowserSettings } from '../api/settings';
import { answerGuest, getDocImage, getShare, removeGuest, sendGuestComments, shareReview, stopSharing } from '../api/share';
import { createFileThread, createThread, reopenThread, reply, reportRenderProblem, resolveThread } from '../api/threads';
import { DraftKeeper } from '../cache/drafts';
import { ReviewFollower, type ReviewView } from '../cache/follow';
import { RenderReports } from '../cache/renderReports';
import { ReviewCache, type SeenComments, type UndeliveredComment } from '../cache/reviewCache';
import { SentComments, type AnsweredComment, type PendingComment } from '../cache/sentComments';
import { forgetGuestOf, keepGuestOf, pinnedInstance } from '../channel/keys';
import { VersionMismatchError, type Transport } from '../channel/session';
import type { Unreachable } from '../ConnectionBanner';
import { guestName, keepGuestName } from '../guestName';
import { LineMismatch } from '../LineMismatch';
import { moveToLine } from '../lineMove';
import { NewerStore } from '../NewerStore';
import { PairFirst } from '../PairFirst';
import { NotifyMe } from '../push/NotifyMe';
import { useNotifyMe } from '../push/notifications';
import { NewerStoreError } from '../storeVersion';
import { useConnectionNotice } from './connectionNotice';
import { GuestEnded } from './GuestEnded';
import { recordStatus, useOfflineForADay } from './offlineSince';
import { useResetHint } from './resetHint';
import { useServedByDaemon } from './servedByDaemon';
import type { DocVersions } from './docHistory';
import type { DocImages } from './docImages';
import { NoNameError, type DeviceComments, type DeviceReports, type DraftStore, type GuestNaming, type ReviewCommands, type ShareCommands } from './reviewInputs';
import { ReviewScreen } from './ReviewScreen';

// The instance a review is opened on: its id, this browser's static key and the instance key it pinned.
export interface InstanceAccess {
  id: string;
  key: CryptoKeyPair;
  instanceKey: Uint8Array;
  // Whether this browser joined through a share link, rather than paired, as far as it kept.
  guest?: boolean;
  // Opens a transport to the instance.
  open: () => Promise<Transport>;
  // The wait before connecting again, before the page says the instance can't be reached, and before
  // the review asks for the events a command's reply says it missed; tests change them.
  retryMs?: number;
  offlineAfterMs?: number;
  catchUpMs?: number;
}

interface Instance {
  client?: Client;
  cache?: ReviewCache;
  sent?: SentComments;
  reports?: RenderReports;
  drafts?: DraftKeeper;
  status: ConnectionStatus;
  error?: Error;
  // Unreachable since the last connection, attempts to connect again included, and why.
  unreachable?: Unreachable;
  // The attempts that failed, or channels that ended, since the page opened.
  failures: number;
  // Tries to connect at once.
  retry?: () => void;
  // The outbox or the cache couldn't open: a newer app changed it.
  newerStore?: boolean;
  // From a retry until its attempt settles.
  retrying?: boolean;
  // Outdated, and the page is moving to the instance's line.
  moving?: boolean;
}

// Connects to the instance through the connection loop (api/connection.ts) while mounted.
function useInstance(access: InstanceAccess): Instance {
  const [instance, setInstance] = useState<Instance>({ status: 'connecting', failures: 0 });
  useEffect(() => {
    let cancelled = false;
    let stop = () => {};
    let opened: [Client, ReviewCache, SentComments, RenderReports, DraftKeeper?] | undefined;
    const close = () => {
      opened?.[2].close();
      opened?.[3].close();
      // Before the cache, which its last writes go to.
      opened?.[4]?.close();
      opened?.[0].close();
      opened?.[1].close();
    };
    void (async () => {
      const [clientOpened, cacheOpened] = await Promise.allSettled([
        Client.open(access.instanceKey),
        ReviewCache.open(access.instanceKey),
      ]);
      if (clientOpened.status === 'rejected' || cacheOpened.status === 'rejected') {
        if (clientOpened.status === 'fulfilled') clientOpened.value.close();
        if (cacheOpened.status === 'fulfilled') cacheOpened.value.close();
        const err: unknown = clientOpened.status === 'rejected' ? clientOpened.reason : (cacheOpened as PromiseRejectedResult).reason;
        if (!(err instanceof NewerStoreError)) throw err;
        if (!cancelled) setInstance({ status: 'connecting', failures: 0, newerStore: true });
        return;
      }
      const [client, cache] = [clientOpened.value, cacheOpened.value];
      const sent = new SentComments(client, cache);
      const reports = new RenderReports(client, cache);
      opened = [client, cache, sent, reports];
      if (cancelled) return close();
      const drafts = new DraftKeeper(cache);
      opened[4] = drafts;
      setInstance({ client, cache, sent, reports, drafts, status: 'connecting', failures: 0 });
      const connection = keepConnected(client, {
        key: access.key,
        instanceKey: access.instanceKey,
        cache,
        open: access.open,
        retryMs: access.retryMs,
        onStatus: (status, error) => {
          recordStatus(access.id, status, error);
          // The instance speaks another line: the page moves to it, unless it was moved here already.
          const moving = error instanceof VersionMismatchError && moveToLine(error.instance);
          setInstance((i) => ({
            ...i,
            status,
            error,
            unreachable:
              status === 'connecting'
                ? i.unreachable
                : status === 'offline'
                  ? offlineCause(error)
                  : status === 'limited'
                    ? status
                    : undefined,
            failures: status === 'offline' || status === 'limited' ? i.failures + 1 : i.failures,
            retrying: status === 'connecting' && i.retrying,
            moving,
          }));
        },
      });
      stop = connection.stop;
      const retry = () => {
        setInstance((i) => ({ ...i, retrying: true }));
        connection.retry();
      };
      setInstance((i) => ({ ...i, retry }));
    })();
    return () => {
      cancelled = true;
      stop();
      close();
    };
  }, [access]);
  return instance;
}

// Follows the review through its follower (cache/follow.ts): the cached state at once, then the instance's.
// markShown and markFileShown record the version last shown on this browser of the doc and of another file.
function useReview(client: Client | undefined, cache: ReviewCache | undefined, review: string, { guest = false, catchUpMs }: InstanceAccess) {
  const [view, setView] = useState<ReviewView>();
  // Set once the follower is open, after its first view.
  const [follower, setFollower] = useState<ReviewFollower>();
  useEffect(() => {
    if (!client || !cache) return;
    let cancelled = false;
    let opened: ReviewFollower | undefined;
    void ReviewFollower.open(
      cache,
      client,
      review,
      (v) => {
        if (!cancelled) setView(v);
      },
      { catchUpMs, guest },
    ).then(
      (f) => {
        if (cancelled) void f.close();
        else setFollower((opened = f));
      },
      // Torn down while opening, the page closed the cache under the follower.
      (err: unknown) => !cancelled && console.error('opening the review failed', err),
    );
    return () => {
      cancelled = true;
      void opened?.close();
      setFollower(undefined);
    };
  }, [client, cache, review, catchUpMs, guest]);
  // Hidden while the page is: a background tab, a locked phone.
  useEffect(() => {
    if (!follower) return;
    const report = () => follower.setVisible(document.visibilityState !== 'hidden');
    report();
    document.addEventListener('visibilitychange', report);
    return () => document.removeEventListener('visibilitychange', report);
  }, [follower]);
  const markShown = useCallback((v: DocVersion) => follower?.markShown(v), [follower]);
  const markFileShown = useCallback((path: string, v: DocVersion) => follower?.markFileShown(path, v), [follower]);
  const opened = useCallback((o: FileOutcome) => follower?.opened(o), [follower]);
  const answered = useCallback(() => follower?.answered(), [follower]);
  return { view, markShown, markFileShown, opened, answered };
}

// The comments sent to the review from this device, those the instance refused, and the agent's
// comments the owner saw.
function useDeviceComments(sent: SentComments | undefined, cache: ReviewCache | undefined, review: string): DeviceComments | undefined {
  const [state, setState] = useState<{ pending: PendingComment[]; answered: AnsweredComment[]; undelivered: UndeliveredComment[]; guestsSent: ReadonlySet<bigint> }>({
    pending: [],
    answered: [],
    undelivered: [],
    guestsSent: new Set(),
  });
  const [bump, setBump] = useState(0);
  useEffect(() => {
    if (!sent || !cache) return;
    let cancelled = false;
    const load = () => {
      // At the moment pending takes its own: a comment answered while reading is then in neither, not
      // in both and shown twice.
      const answered = sent.answeredFor(review);
      const guestsSent = sent.guestsSent(review);
      void Promise.all([sent.pending(review), cache.undelivered(review)]).then(
        ([pending, undelivered]) => !cancelled && setState({ pending, answered, undelivered, guestsSent }),
        (err: unknown) => console.error('reading sent comments failed', err),
      );
    };
    load();
    const stop = sent.subscribe(load);
    return () => {
      cancelled = true;
      stop();
    };
  }, [sent, cache, review, bump]);

  const [seen, setSeen] = useState<SeenComments>({});
  const live = useRef(false);
  useEffect(() => {
    if (!cache) return;
    let cancelled = false;
    live.current = true;
    cache.seen(review).then((s) => !cancelled && setSeen(s), () => {});
    return () => {
      cancelled = true;
      live.current = false;
    };
  }, [cache, review]);

  return useMemo(
    () =>
      sent && cache
        ? {
            ...state,
            seen,
            markSeen: (thread, comment) =>
              cache.markSeen(review, thread, comment).then(
                (s) => live.current && setSeen(s),
                (err: unknown) => console.error('recording seen comments failed', err),
              ),
            dismissUndelivered: (u) => void cache.dismissUndelivered(review, u.delivery).then(() => setBump((b) => b + 1)),
          }
        : undefined,
    [sent, cache, review, state, seen],
  );
}

// The render problems this device sent to the review.
function useDeviceReports(reports: RenderReports | undefined, review: string): DeviceReports | undefined {
  const [state, setState] = useState<DeviceReports>();
  useEffect(() => {
    if (!reports) return;
    let cancelled = false;
    const load = () => {
      const pending = reports.pending(review);
      reports.reported(review).then(
        (threads) => !cancelled && setState({ pending, threads }),
        (err: unknown) => console.error('reading reported render problems failed', err),
      );
    };
    load();
    const stop = reports.subscribe(load);
    return () => {
      cancelled = true;
      stop();
    };
  }, [reports, review]);
  return state;
}

// Whether this browser is a guest of the instance: as it kept, until the instance says so with the review, which
// this keeps then. They differ when it paired without hearing of its approval, or joined after its pairing ended.
function useGuest({ guest: kept = false, id, instanceKey }: InstanceAccess, view: ReviewView | undefined): boolean {
  const [guest, setGuest] = useState(kept);
  const said = view?.status === 'live' && view.review ? !!view.review.sharing?.guest : guest;
  if (said !== guest) setGuest(said);
  useEffect(() => {
    if (guest === kept) return;
    const keep = async () => {
      if (guest) await keepGuestOf(instanceKey);
      // Only for a pairing it kept, or nothing would hold the instance's key.
      else if (await pinnedInstance(id)) await forgetGuestOf(id);
    };
    keep().catch((err: unknown) => console.error('keeping whether this browser is a guest failed', err));
  }, [guest, kept, id, instanceKey]);
  return guest;
}

// Whether keeper has read the review's drafts, which this does as the page opens: they go with the cache once a
// guest's access ends, which can be before any thread is drawn.
function useDraftsRead(keeper: DraftKeeper | undefined, review: string): boolean {
  const [read, setRead] = useState<string>();
  useEffect(() => {
    if (!keeper) return;
    let cancelled = false;
    void keeper
      .load(review)
      .catch((err: unknown) => console.error('reading drafts failed', err))
      .then(() => !cancelled && setRead(review));
    return () => {
      cancelled = true;
    };
  }, [keeper, review]);
  return read === review;
}

const NAMING: GuestNaming = { name: guestName, keep: keepGuestName };

// The name a guest's comment goes under, as it is when it's sent.
function nameNow(): string {
  const name = guestName();
  if (name === undefined) throw new NoNameError();
  return name;
}

export function ReviewPage({ review, access }: { review: string; access: InstanceAccess }) {
  const instance = useInstance(access);
  // Before useReview, whose follower deletes them with the review.
  const draftsRead = useDraftsRead(instance.drafts, review);
  const { view, markShown, markFileShown, opened, answered } = useReview(instance.client, instance.cache, review, access);
  const guest = useGuest(access, view);
  const device = useDeviceComments(instance.sent, instance.cache, review);
  const reports = useDeviceReports(instance.reports, review);
  const notice = useConnectionNotice(instance.status, instance.unreachable, instance.retrying, access.offlineAfterMs);
  const offline = notice !== undefined && notice !== 'connecting' && notice !== 'limited';
  const reset = useResetHint(access.id, offline, instance.failures);
  const offlineForADay = useOfflineForADay(access.id);
  // Its fix is pairing again, which a guest never did.
  const hint = guest ? undefined : (reset ?? (notice === 'instance-offline' && offlineForADay ? 'maybe-reset' : undefined));
  // On loopback the page's own daemon is the only server, so whatever failed short of this device's
  // network is the instance.
  const loopback = useServedByDaemon();
  const connection = loopback && notice === 'server-unreachable' ? 'instance-offline' : notice;
  const { client, reports: reported, drafts: keeper } = instance;
  const drafts = useMemo<DraftStore | undefined>(
    () => keeper && { load: () => keeper.load(review), save: (d) => keeper.save(review, d) },
    [keeper, review],
  );
  const online = instance.status === 'online' ? client : undefined;
  // What a guest's page gives the screen, and asks the instance for by itself, is what the instance answers a guest,
  // so the screen offers nothing else.
  const asOwner = guest ? undefined : online;
  // The switch is the browser's, for every instance, so this one is told of it only once it has said whose page this is.
  const notify = useNotifyMe(client, !!asOwner && view?.status === 'live');
  // Commands wait in the client's outbox while offline.
  const ownerCommands = useMemo<ReviewCommands | undefined>(
    () =>
      client && {
        createThread: async (anchor, text) => void (await createThread(client, review, anchor, text)),
        createFileThread: async (path, anchor, text) => void (await createFileThread(client, review, path, anchor, text)),
        reply: async (thread, text) => void (await reply(client, review, thread, text)),
        resolve: async (thread) => void (await resolveThread(client, review, thread)),
        reopen: async (thread) => void (await reopenThread(client, review, thread)),
        markShown,
        markFileShown,
        editDoc: async (edit) => (await editDoc(client, review, edit)).outcome,
        reportRenderProblem: async (anchor, block, error) => (await reportRenderProblem(client, review, anchor, block, error)).thread,
        // Disowned once answered, so a thread the owner reopens isn't resolved again; one refused
        // won't be accepted later either.
        resolveDrawn: async (thread) => {
          try {
            await resolveThread(client, review, thread, true);
          } catch (err) {
            if (!(err instanceof RequestError)) throw err;
            console.error('resolving a render problem as the device was refused', err);
          }
          await reported?.disown(review, thread);
        },
        disownReported: async (thread) => void (await reported?.disown(review, thread)),
        tellAgent: () => tellAgent(client, review),
        sendGuestComments: (comments) => sendGuestComments(client, review, comments),
      },
    [client, reported, review, markShown, markFileShown],
  );
  const guestCommands = useMemo<ReviewCommands | undefined>(
    () =>
      client && {
        createThread: async (anchor, text) => void (await createThread(client, review, anchor, text, nameNow())),
        reply: async (thread, text) => void (await reply(client, review, thread, text, nameNow())),
        markShown,
      },
    [client, review, markShown],
  );
  const versions = useMemo<DocVersions | undefined>(
    () => asOwner && { list: () => listDocVersions(asOwner, review), get: (n) => getDocVersion(asOwner, review, n) },
    [asOwner, review],
  );
  const fileVersions = useMemo(
    () =>
      asOwner &&
      ((path: string): DocVersions => ({ list: () => listFileVersions(asOwner, review, path), get: (n) => getFileVersion(asOwner, review, path, n) })),
    [asOwner, review],
  );
  const openLinked = useMemo(() => asOwner && ((path: string) => openLinkedDoc(asOwner, review, path)), [asOwner, review]);
  const openFileFrom = useMemo(
    () =>
      asOwner &&
      ((from: string, link: string, noRequest?: boolean) =>
        // The follower learns of the answer in the reply's own task, before it takes a later one.
        openFile(asOwner, review, from, link, noRequest).then((outcome) => {
          opened(outcome);
          return outcome;
        })),
    [asOwner, review, opened],
  );
  const openImage = useMemo<DocImages['open']>(
    () => (guest && online ? (_, link) => getDocImage(online, review, link) : undefined),
    [guest, online, review],
  );
  const settings = useMemo<BrowserSettings | undefined>(
    () => asOwner && { get: () => getSettings(asOwner), set: (name, value) => setSetting(asOwner, name, value).finally(answered) },
    [asOwner, answered],
  );

  const share = useMemo<ShareCommands | undefined>(
    () =>
      asOwner && {
        get: () => getShare(asOwner, review),
        create: () => shareReview(asOwner, review).finally(answered),
        stop: () => stopSharing(asOwner, review).finally(answered),
        remove: (guest) => removeGuest(asOwner, review, guest).finally(answered),
        answer: (asking, answer) => answerGuest(asOwner, review, asking, answer).finally(answered),
      },
    [asOwner, review, answered],
  );

  if (instance.newerStore) return <NewerStore />;
  if (instance.status === 'outdated') return instance.moving ? null : <LineMismatch />;
  // The instance answers a guest whose access ended as it does for a review that doesn't exist, or a browser it
  // never knew, so this browser goes by what it kept.
  if (guest && (instance.status === 'unpaired' || view?.status === 'deleted')) {
    if (!draftsRead) return null;
    return <GuestEnded drafts={keeper?.latest(review)} sent={[...(device?.undelivered ?? []), ...(device?.pending ?? [])].map((c) => c.comment)} />;
  }
  if (instance.status === 'unpaired') return <PairFirst instance={access.id} review={review} />;
  return (
    <ReviewScreen
      review={review}
      view={view}
      commands={guest ? guestCommands : ownerCommands}
      device={device}
      reports={reports}
      drafts={drafts}
      versions={versions}
      openFile={openFileFrom}
      openImage={openImage}
      naming={guest ? NAMING : undefined}
      fileVersions={fileVersions}
      openLinked={openLinked}
      settings={settings}
      share={share}
      connection={connection}
      hint={hint}
      onRetry={instance.retry}
      notify={!guest && <NotifyMe state={notify.state} turnOn={notify.turnOn} turnOff={notify.turnOff} />}
    />
  );
}
