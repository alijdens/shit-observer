// The review page on this browser's instance: its connection, the review followed through the cache, and
// the comments sent from this device, around the page itself (ReviewScreen.tsx).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Client, RequestError } from '../api/client';
import { keepConnected, offlineCause, type ConnectionStatus } from '../api/connection';
import { editDoc, tellAgent } from '../api/edits';
import { openFile, type AccessRequest } from '../api/files';
import { openLinkedDoc } from '../api/linkedDocs';
import { getDocVersion, getFileVersion, listDocVersions, listFileVersions, type DocVersion } from '../api/reviews';
import { getSettings, setSetting, type BrowserSettings } from '../api/settings';
import { createFileThread, createThread, reopenThread, reply, reportRenderProblem, resolveThread } from '../api/threads';
import { DraftKeeper } from '../cache/drafts';
import { ReviewFollower, type ReviewView } from '../cache/follow';
import { RenderReports } from '../cache/renderReports';
import { ReviewCache, type SeenComments, type UndeliveredComment } from '../cache/reviewCache';
import { SentComments, type AnsweredComment, type PendingComment } from '../cache/sentComments';
import { VersionMismatchError, type Transport } from '../channel/session';
import type { Unreachable } from '../ConnectionBanner';
import { LineMismatch } from '../LineMismatch';
import { moveToLine } from '../lineMove';
import { NewerStore } from '../NewerStore';
import { PairFirst } from '../PairFirst';
import { NotifyMe } from '../push/NotifyMe';
import { useNotifyMe } from '../push/notifications';
import { NewerStoreError } from '../storeVersion';
import { useConnectionNotice } from './connectionNotice';
import { recordStatus, useOfflineForADay } from './offlineSince';
import { useResetHint } from './resetHint';
import { useServedByDaemon } from './servedByDaemon';
import type { DocVersions } from './docHistory';
import type { DeviceComments, DeviceReports, DraftStore, ReviewCommands } from './reviewInputs';
import { ReviewScreen } from './ReviewScreen';

// The instance a review is opened on: its id, this browser's static key and the instance key it pinned.
export interface InstanceAccess {
  id: string;
  key: CryptoKeyPair;
  instanceKey: Uint8Array;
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
function useReview(client: Client | undefined, cache: ReviewCache | undefined, review: string, catchUpMs?: number) {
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
      { catchUpMs },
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
  }, [client, cache, review, catchUpMs]);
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
  const asked = useCallback((r: AccessRequest) => follower?.asked(r), [follower]);
  return { view, markShown, markFileShown, asked };
}

// The comments sent to the review from this device, those the instance refused, and the agent's
// comments the owner saw.
function useDeviceComments(sent: SentComments | undefined, cache: ReviewCache | undefined, review: string): DeviceComments | undefined {
  const [state, setState] = useState<{ pending: PendingComment[]; answered: AnsweredComment[]; undelivered: UndeliveredComment[] }>({
    pending: [],
    answered: [],
    undelivered: [],
  });
  const [bump, setBump] = useState(0);
  useEffect(() => {
    if (!sent || !cache) return;
    let cancelled = false;
    const load = () => {
      // At the moment pending takes its own: a comment answered while reading is then in neither, not
      // in both and shown twice.
      const answered = sent.answeredFor(review);
      void Promise.all([sent.pending(review), cache.undelivered(review)]).then(
        ([pending, undelivered]) => !cancelled && setState({ pending, answered, undelivered }),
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

export function ReviewPage({ review, access }: { review: string; access: InstanceAccess }) {
  const instance = useInstance(access);
  const { view, markShown, markFileShown, asked } = useReview(instance.client, instance.cache, review, access.catchUpMs);
  const device = useDeviceComments(instance.sent, instance.cache, review);
  const reports = useDeviceReports(instance.reports, review);
  const notice = useConnectionNotice(instance.status, instance.unreachable, instance.retrying, access.offlineAfterMs);
  const offline = notice !== undefined && notice !== 'connecting' && notice !== 'limited';
  const reset = useResetHint(access.id, offline, instance.failures);
  const offlineForADay = useOfflineForADay(access.id);
  const hint = reset ?? (notice === 'instance-offline' && offlineForADay ? 'maybe-reset' : undefined);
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
  const notify = useNotifyMe(client, !!online);
  // Commands wait in the client's outbox while offline.
  const commands = useMemo<ReviewCommands | undefined>(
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
      },
    [client, reported, review, markShown, markFileShown],
  );
  const versions = useMemo<DocVersions | undefined>(
    () => online && { list: () => listDocVersions(online, review), get: (n) => getDocVersion(online, review, n) },
    [online, review],
  );
  const fileVersions = useMemo(
    () =>
      online &&
      ((path: string): DocVersions => ({ list: () => listFileVersions(online, review, path), get: (n) => getFileVersion(online, review, path, n) })),
    [online, review],
  );
  const openLinked = useMemo(() => online && ((path: string) => openLinkedDoc(online, review, path)), [online, review]);
  const openFileFrom = useMemo(
    () =>
      online &&
      ((from: string, link: string, noRequest?: boolean) =>
        // The follower learns of the request in the reply's own task, before it takes a later answer.
        openFile(online, review, from, link, noRequest).then((outcome) => {
          if (outcome.kind === 'waiting') asked(outcome.request);
          return outcome;
        })),
    [online, review, asked],
  );
  const settings = useMemo<BrowserSettings | undefined>(
    () => online && { get: () => getSettings(online), set: (name, value) => setSetting(online, name, value) },
    [online],
  );

  if (instance.newerStore) return <NewerStore />;
  if (instance.status === 'outdated') return instance.moving ? null : <LineMismatch />;
  if (instance.status === 'unpaired') return <PairFirst instance={access.id} review={review} />;
  return (
    <ReviewScreen
      review={review}
      view={view}
      commands={commands}
      device={device}
      reports={reports}
      drafts={drafts}
      versions={versions}
      openFile={openFileFrom}
      fileVersions={fileVersions}
      openLinked={openLinked}
      settings={settings}
      connection={connection}
      hint={hint}
      onRetry={instance.retry}
      notify={<NotifyMe state={notify.state} turnOn={notify.turnOn} turnOff={notify.turnOff} />}
    />
  );
}
