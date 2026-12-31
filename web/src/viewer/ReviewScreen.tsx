// A review, as opened from its link: the shared doc rendered in the sandboxed frame and kept live, with
// its threads, its state, and the markdown docs it links to, read-only. Everything the instance sends other than the
// doc's content (paths, reasons) is shown as text. The review's
// state and what the owner does to it come from outside: the instance's in the app (ReviewPage.tsx), a
// script's in the landing page's demo.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Link, parsePath, useLocation, useNavigate } from 'react-router';

import type { AccessRequest, FileOutcome } from '../api/files';
import type { LinkedDocOutcome } from '../api/linkedDocs';
import { readOnly, type AccessAnswer } from '../api/reviews';
import type { BrowserSettings } from '../api/settings';
import { CHANGES_PARAM, DOC_PARAM, FILE_PARAM, FROM_PARAM, LINK_PARAM, SHOW_WHO_ASKS } from '../appPages';
import type { AccessView, ReviewView } from '../cache/follow';
import type { CachedReview } from '../cache/reviewCache';
import type { DocView } from '../frame/messages';
import { HeaderActions, HeaderMore, HeaderNotices, HeaderShare, HeaderSlots, HeaderThreads, ReviewBar } from '../AppHeader';
import { onBreakpoints, under } from '../breakpoints';
import { BusyText } from '../BusyText';
import { views } from '../commentEditor/views';
import { ConnectionBanner, type ConnectionNotice, type OfflineHint } from '../ConnectionBanner';
import { NeedsNewerShit } from '../NeedsNewerShit';
import { NewerApp } from '../NewerApp';
import { Notice } from '../Notice';
import { accessReason, fileRefusal, linkedDocRefusal } from '../refusals';
import { fileParams, placeOf, withPathsInFragment } from '../reviewAddress';
import { Switch } from '../Switch';
import { agentLabel, TheAgent } from '../agentName';
import { AgentNameContext, useAgentName } from './agentNameContext';
import { ours, pushUnder } from './backCloses';
import { ContentBoundsContext } from './contentBounds';
import { DocFrame, type Anchor, type BoundsAsked, type DocFrameProps, type Select } from './DocFrame';
import type { EditAt } from './docEditor';
import { chipShows, sharedDocNumbers, useDocHistory, type DocVersions } from './docHistory';
import { historyIndex, keepScrolls, move, useFileMoves, type CameFrom } from './fileMove';
import { GuestAsks } from './GuestAsks';
import { HistoryDoc } from './History';
import { ShareButton, ShareDialog, ShareItem } from './ShareDialog';
import type { DocImages } from './docImages';
import { NameDialog, NameItem } from './GuestName';
import { isSharedDoc, linkedDocPath, linkTarget, namesSharedDoc, parseFileLink, reopening } from './links';
import { MergeSetting } from './MergeSetting';
import { answerPath, useOpenFile, type FileAsked } from './openFile';
import { PageTitle } from './PageTitle';
import { PlaceholderDoc } from './PlaceholderDoc';
import { OWNER, ReaderContext, theOwner, useReader, type Reader } from './reader';
import { NoNameError, type DeviceComments, type DeviceReports, type DraftStore, type GuestNaming, type ReviewCommands, type ShareCommands } from './reviewInputs';
import { FileThreads, type FileThreadsProps } from './FileThreads';
import { refNamed, useThreadHistory } from './threadHistory';
import type { ThreadsViewProps } from './ThreadsView';
import { missingRef, targetPlace, type PassageRef, type PassageTarget, type Ref, type RefTarget } from './threadRefs';
import { VersionAge, VersionChip } from './VersionChip';
import { useWide } from './wide';

export interface ReviewScreenProps {
  review: string;
  // The review as the follower makes it from the review's events (cache/follow.ts), with what came live
  // marked; unset until anything is known.
  view?: ReviewView;
  // Without them the review is read-only. What a guest can't do is left out of them, and of the rest here.
  commands?: ReviewCommands;
  // Set for a guest: the name they comment under, changed from ⋯. Until the review is known, it says that this is a
  // guest's page.
  naming?: GuestNaming;
  device?: DeviceComments;
  reports?: DeviceReports;
  // Without it, drafts last as long as the page.
  drafts?: DraftStore;
  // The doc's versions, set while they can be fetched.
  versions?: DocVersions;
  // Open the file a link names, written in the file at from, and with a shit that lacks it (lacksMethod),
  // a markdown doc by its path from the shared doc's folder; set while the instance is reachable. noRequest
  // makes no access request for a file that asks.
  openFile?: (from: string, link: string, noRequest?: boolean) => Promise<FileOutcome>;
  // What a guest's page opens the doc's images with, in place of openFile.
  openImage?: DocImages['open'];
  // The versions of the review's file at path, other than the shared doc; set while they can be fetched.
  fileVersions?: (path: string) => DocVersions;
  openLinked?: (path: string) => Promise<LinkedDocOutcome>;
  // What the page says of its connection to the instance while it can't reach it (connectionNotice.ts).
  connection?: ConnectionNotice;
  // What the offline notice adds on why the instance may be gone.
  hint?: OfflineHint;
  // Tries to connect at once: the offline notice's Try again.
  onRetry?: () => void;
  // Asks the doc frame to select a passage of the latest version, as a person would.
  select?: Select;
  // Asks the doc frame where a passage of the version it shows is drawn.
  bounds?: BoundsAsked;
  onBounds?: DocFrameProps['onBounds'];
  // Asks the page to open a block of the latest version for editing, as a person would.
  editAt?: EditAt;
  // Threads beside the doc whatever the viewport.
  wide?: boolean;
  // The "Notify me" switch, in the shared doc's ⋯.
  notify?: ReactNode;
  // The settings a browser may change, set while the instance can be reached: the one in ⋯ is shown with them.
  settings?: BrowserSettings;
  // Shares the review, set while the instance can be reached.
  share?: ShareCommands;
}

const NOT_SHOWN = () => {};

// The review's sharing, where the page offers it: to the owner, by a shit that shares.
const ownersSharing = (r: CachedReview) => (r.takesShares && !r.sharing?.guest ? r.sharing : undefined);

// Everything below says who the agent is by its name, when the review has one, tells whether the owner or a
// guest reads, and bounds what they write by the review's bounds.
export function ReviewScreen(props: ReviewScreenProps) {
  const r = props.view?.review;
  return (
    <AgentNameContext value={props.view?.review?.agentName}>
      <ReaderContext value={props.view?.review?.sharing ?? OWNER}>
        <ContentBoundsContext value={props.view?.review?.bounds}>
          {/* Over every file of the review, as whoever asks waits whatever the owner reads. */}
          {r && <GuestAsks key={props.review} sharing={ownersSharing(r)} live={props.view?.status === 'live'} share={props.share} />}
          <Review {...props} />
        </ContentBoundsContext>
      </ReaderContext>
    </AgentNameContext>
  );
}

function Review({
  review,
  view,
  commands: given,
  naming,
  device,
  reports,
  drafts,
  versions,
  openFile,
  openImage,
  fileVersions,
  openLinked,
  connection,
  hint,
  onRetry,
  select,
  bounds,
  onBounds,
  editAt,
  wide,
  notify,
  settings,
  share,
}: ReviewScreenProps) {
  const r = view?.review;
  const reader = useReader();
  const guest = !!naming || reader.guest;
  const [nameOpen, setNameOpen] = useState(false);
  const [keptName, setKeptName] = useState<string>();
  // A new comment sent without a name left no focus to give back: its composer went as it was sent, and came back under
  // the dialog, which kept the focus from it.
  const closeName = () => {
    flushSync(() => setNameOpen(false));
    const box = document.querySelector('.composer [role="textbox"]');
    if (box && document.activeElement === document.body) views.get(box)?.focus();
  };
  // One sent without a name stays where it was written, and asks for it.
  const commands = useMemo<ReviewCommands | undefined>(() => {
    if (!given || !naming) return given;
    const asksName = (err: unknown) => {
      if (err instanceof NoNameError) setNameOpen(true);
      throw err;
    };
    return {
      ...given,
      createThread: (anchor, text) => given.createThread(anchor, text).catch(asksName),
      reply: (thread, text) => given.reply(thread, text).catch(asksName),
    };
  }, [given, naming]);
  const taken = sharedDocNumbers(view?.review?.files, view?.filesReplaced, view?.docReplaced);
  const history = useDocHistory(review, view?.review?.doc, !!view?.docLive, view?.lastShown, commands?.markShown ?? NOT_SHOWN, versions, taken);
  // The history learns which versions this device's saves made, which aren't news to it.
  const editDoc = commands?.editDoc;
  const saveStarted = history?.saveStarted;
  const saveEnded = history?.saveEnded;
  const editing = useMemo<ReviewCommands | undefined>(
    () =>
      commands &&
      editDoc &&
      saveStarted &&
      saveEnded && {
        ...commands,
        editDoc: async (edit) => {
          saveStarted();
          let version: bigint | undefined;
          try {
            const outcome = await editDoc(edit);
            if (outcome.kind === 'saved') version = outcome.version;
            return outcome;
          } finally {
            saveEnded(version);
          }
        },
      },
    [commands, editDoc, saveStarted, saveEnded],
  );
  const location = useLocation();
  const navigate = useNavigate();
  const go = (place: string, state: unknown, replace = false) => void navigate(parsePath(place), { state, replace });
  const fileAsked = fileParams(location.hash);
  // A guest gets no file but the shared doc, which is what an address naming another shows them, saying so.
  const unshared = guest && [DOC_PARAM, LINK_PARAM, FILE_PARAM].some((p) => fileAsked.has(p));
  const params = unshared ? new URLSearchParams() : fileAsked;
  const linked = params.get(DOC_PARAM);
  const askedLink = params.get(LINK_PARAM);
  const askedFile = params.get(FILE_PARAM);
  const asked: FileAsked | undefined =
    askedLink !== null ? { from: params.get(FROM_PARAM) ?? '', link: askedLink } : askedFile !== null ? { ...reopening(askedFile), path: askedFile } : undefined;

  // What the link asks to open, a thread, the thread holding a comment, a passage or the doc's changes, done once
  // the instance's state is in, so the reply or the version a notification is about is there. A thread or a
  // passage stays in the URL (threadHistory.ts); the changes don't, so a reload doesn't show them again.
  const live = view?.status === 'live' && !!history;
  // The threads of the file shown: another file's are its own, and a file not opened yet has none.
  const shownThreads = !r
    ? undefined
    : askedLink === null && askedFile !== null
      ? (r.files?.find((f) => f.path === askedFile)?.threads ?? [])
      : asked || linked !== null
        ? []
        : r.threads;
  const { request, done, record, dropChanges } = useThreadHistory(shownThreads, live);
  const changesParam = new URLSearchParams(location.search).has(CHANGES_PARAM);
  const historyMode = history?.mode.kind;
  const setHistoryMode = history?.setMode;
  const unseen = !!history?.unseen?.length;
  const asksPlace = !!request?.target || request?.passage !== undefined;
  useEffect(() => {
    if (!setHistoryMode) return;
    if (live && changesParam) {
      if (unseen && !guest) setHistoryMode({ kind: 'changes' });
      dropChanges();
    }
    // Threads and passages open on the latest version.
    else if (asksPlace && (historyMode === 'version' || historyMode === 'compare')) setHistoryMode({ kind: 'latest' });
  }, [live, changesParam, guest, asksPlace, unseen, historyMode, setHistoryMode, dropChanges]);
  // The link last clicked that the page doesn't follow: one going elsewhere, a reference to something not in this
  // review, or for a guest a link to another file.
  const [notFollowed, setNotFollowed] = useState<{ href: string } | { ref: Ref | PassageRef } | 'file'>();
  // Where a guest's link to the shared doc by its name goes in it.
  const [place, setPlace] = useState<Anchor>();
  // The agent's warning the owner dismissed, gone for as long as the page is open unless another comes.
  const [dismissedWarning, setDismissedWarning] = useState<string>();
  // Kept across versions and linked docs until switched back.
  const [docView, setDocView] = useState<DocView>('rendered');
  const viewSwitch = <ViewSwitch view={docView} onChange={setDocView} />;
  // The review it was opened for: the page may move to another, such as one a tapped notification is about.
  const [shareOpen, setShareOpen] = useState<string>();
  if (shareOpen !== undefined && shareOpen !== review) setShareOpen(undefined);
  const closeShare = useCallback(() => setShareOpen(undefined), []);
  // Left open while the owner sent the link from another app, it would cover the bar with the answers.
  useEffect(() => {
    window.addEventListener(SHOW_WHO_ASKS, closeShare);
    return () => window.removeEventListener(SHOW_WHO_ASKS, closeShare);
  }, [closeShare]);

  useFileMoves();
  // An answer naming the file shown takes the address's place, keeping the file the owner came from.
  const replaceFile = (file: Record<string, string>) => go(placeOf(file), location.state, true);
  // from: the file the link is in, from the review's root.
  const follow = (href: string, from: string) => {
    if (!r) return;
    const target = linkTarget(href);
    if (target.kind === 'file' && guest) {
      const link = parseFileLink(target.link);
      if (!link || !namesSharedDoc(link.path, from, r.docPath)) return setNotFollowed('file');
      setNotFollowed(undefined);
      if (link.fragment) setPlace({ fragment: link.fragment });
      else if (link.line) setPlace({ line: link.line });
    } else if (target.kind === 'file') {
      // A released shit's ended review: its shit has no OpenFile, and serves no linked doc. Any other file
      // asks nothing either, and OpenedFile says it needs a newer shit.
      const doc = readOnly(r) ? linkedDocPath(target.link, from, r.docPath) : undefined;
      keepScrolls();
      const state: CameFrom = { cameFrom: { path: from, search: location.search + location.hash, index: historyIndex() } };
      move('in', () => {
        setNotFollowed(undefined);
        go(placeOf(doc !== undefined ? { [DOC_PARAM]: doc } : { [FROM_PARAM]: from, [LINK_PARAM]: target.link }), state);
      });
    } else if (target.kind === 'web') {
      setNotFollowed(undefined);
      window.open(target.url, '_blank', 'noopener,noreferrer');
    } else setNotFollowed({ href: target.href });
  };
  // Opens the review's file other than the one at from, the shared doc for none, at the thread or passage to when given,
  // moving there as a link to it does, under a phone's list of threads, which closes with it.
  const moveTo = (from: string, file: string | undefined, to?: RefTarget | PassageTarget) =>
    pushUnder(() => {
      keepScrolls();
      const state: CameFrom = { cameFrom: { path: from, search: location.search + location.hash, index: historyIndex() } };
      move('in', () => {
        setNotFollowed(undefined);
        go(to ? targetPlace({ ...to, file }) : placeOf(file !== undefined ? { [FILE_PARAM]: file } : {}), state);
      });
    });
  const unreachable = connection !== undefined && connection !== 'connecting';
  const cantReach = !unreachable ? undefined : connection === 'limited' ? 'limited' : 'offline';
  // With no review to show yet, the placeholder already says the page is waiting.
  const banner = connection && (unreachable || r) && (
    <HeaderNotices urgent>
      <ConnectionBanner notice={connection} cached={!!r} hint={hint} guest={guest} onRetry={onRetry} />
    </HeaderNotices>
  );
  const linkNotice =
    unshared || notFollowed === 'file' ? (
      <Notice
        label="Not shared"
        onDismiss={() => {
          setNotFollowed(undefined);
          if (unshared) replaceFile({});
        }}
      >
        That file isn't shared with you, only this doc is.
      </Notice>
    ) : notFollowed === undefined ? undefined : 'ref' in notFollowed ? (
      <Notice label={guest ? 'Not shared' : 'Not in this review'} onDismiss={() => setNotFollowed(undefined)}>
        {missingRef(notFollowed.ref, reader)}
      </Notice>
    ) : (
      <Notice
        label="Link not opened"
        details={
          <p>
            Only web links{guest ? '' : ' and links to files'} open here. This one goes to <code>{notFollowed.href}</code>.{' '}
            <button type="button" className="small" onClick={() => setNotFollowed(undefined)}>
              Dismiss
            </button>
          </p>
        }
      >
        This link doesn't open here.
      </Notice>
    );

  // The threads of the file at path as the shared doc's and every other file's show them.
  const threadsOn = (r: CachedReview, path: string): Omit<ThreadsViewProps, 'frame' | 'file'> => ({
    state: r,
    threadsLive: !!view?.threadsLive,
    threadsLatest: view?.status === 'live',
    commands,
    device,
    reports,
    drafts,
    select,
    bounds,
    onBounds,
    wide,
    onLink: (href) => follow(href, path),
    images: { from: path, open: guest ? openImage : readOnly(r) ? undefined : openFile, access: view?.access },
    onRefMissing: (ref) => setNotFollowed({ ref }),
    request,
    onRequestDone: (opened) => {
      const ref = guest && !opened ? refNamed(location.search) : undefined;
      if (ref) setNotFollowed({ ref });
      done(opened);
    },
    onThread: record,
    onOtherFile: (file, to) => moveTo(path, file, to),
  });

  if (view?.status === 'deleted') {
    return (
      <section role="alert">
        <h1>This review no longer exists</h1>
        <p>Its agent finished it, or nobody opened it for 30 days.</p>
      </section>
    );
  }

  const fileNotices = (
    <>
      {banner}
      <HeaderNotices>{linkNotice}</HeaderNotices>
    </>
  );
  if (linked !== null) {
    return (
      <LinkedDoc
        path={linked}
        open={openLinked}
        sharedDocPath={r?.docPath}
        ended={!!r && readOnly(r)}
        view={docView}
        viewSwitch={viewSwitch}
        notices={fileNotices}
        onLink={follow}
        onSharedDoc={() => replaceFile({})}
      />
    );
  }
  if (asked) {
    return (
      <OpenedFile
        asked={asked}
        open={openFile}
        access={view?.access}
        listed={!!view?.access || view?.status === 'failed' || view?.status === 'newer'}
        sharedDocPath={r?.docPath}
        ended={!!r && readOnly(r)}
        view={docView}
        viewSwitch={viewSwitch}
        notices={fileNotices}
        onLink={follow}
        onOpened={(path) => replaceFile({ [FILE_PARAM]: path })}
        onSharedDoc={() => replaceFile({})}
        onLinkedDoc={(path) => replaceFile({ [DOC_PARAM]: path })}
        threads={
          r &&
          ((path) => ({
            props: threadsOn(r, path),
            history: {
              review,
              live: view?.fileDocs?.[path],
              docLive: !!view?.filesLive?.[path],
              latest: r.files?.find((f) => f.path === path)?.version?.number,
              fileVersions,
              lastShown: view?.filesShown?.[path],
              markShown: commands?.markFileShown,
            },
            unavailable: r.files?.find((f) => f.path === path)?.unavailable,
          }))
        }
      />
    );
  }

  const sharing = r && ownersSharing(r);
  const openShare = () => setShareOpen(review);

  return (
    <div className="review">
      {r?.doc && view?.status !== 'failed' && view?.status !== 'newer' && <PageTitle path={r.docPath} markdown={r.doc.content} />}
      {banner}
      <HeaderNotices>
        {r && !r.ended && r.agentWarning && r.agentWarning !== dismissedWarning && (
          <AgentWarning warning={r.agentWarning} onDismiss={() => setDismissedWarning(r.agentWarning)} />
        )}
        {r && readOnly(r) && (
          <Notice label="Session ended" details={<p>To keep going, ask a new agent session to share the doc.</p>}>
            The agent session ended, so this review is read-only.
          </Notice>
        )}
        {r?.unavailable !== undefined && (
          <Notice
            label="Doc unavailable"
            details={
              <>
                <p>{r.doc ? `This is the last version shit could read (v${r.doc.number}).` : 'It went before shit could read it.'}</p>
                <p className="notice-detail">{r.unavailable}</p>
              </>
            }
          >
            This doc was deleted or moved.
          </Notice>
        )}
        {linkNotice}
      </HeaderNotices>
      {r && (
        <ReviewHeader
          path={r.docPath}
          state={readOnly(r) ? 'ended' : r.ended ? 'disconnected' : r.listening ? 'listening' : 'busy'}
          unreachable={cantReach}
          sharedBy={guest ? reader : undefined}
          chip={!guest && history && <VersionChip history={history} threads={r.threads} shows={chipShows(history)} onShared={sharing?.shared ? openShare : undefined} asking={sharing?.asking?.length} />}
          age={!guest && history && <VersionAge history={history} />}
          viewSwitch={viewSwitch}
          share={sharing && { shared: sharing.shared, asking: sharing.asking?.length, onOpen: openShare }}
          notify={notify}
          name={
            naming &&
            ((close) => (
              <NameItem
                naming={naming}
                onOpen={() => {
                  close();
                  setKeptName(undefined);
                  setNameOpen(true);
                }}
              />
            ))
          }
          merge={r.takesEdits && settings && <MergeSetting settings={settings} />}
        />
      )}
      {sharing && shareOpen === review && <ShareDialog share={share} settings={settings} sharing={sharing} news={view?.shareNews} onClose={closeShare} />}
      {/* The owner's version chip says it, with the versions a guest doesn't get. */}
      {guest && (
        <span role="status" className="visually-hidden">
          {history?.docLive && <span key={history.doc.number.toString()}>The doc changed.</span>}
        </span>
      )}
      {naming && nameOpen && <NameDialog naming={naming} onKept={setKeptName} onClose={closeName} />}
      {naming && (
        <span role="status" className="visually-hidden">
          {keptName !== undefined && `You comment as ${keptName} now.`}
        </span>
      )}
      {!r && !unreachable && view?.status !== 'failed' && view?.status !== 'newer' && <Opening wide={wide} guest={guest} />}
      {view?.status === 'newer' && <NewerApp title="This review needs a newer app" />}
      {view?.status === 'failed' && (
        <section role="alert">
          <h1>This review can't be opened</h1>
          <p>{view.error?.message}</p>
        </section>
      )}
      {r && history && (
        <HistoryDoc
          history={history}
          view={docView}
          anchor={place}
          latestOnly={guest}
          threads={{ ...threadsOn(r, r.docPath), commands: editing ?? commands, editAt, closeThread: live && changesParam }}
        />
      )}
    </div>
  );
}

// A faint placeholder of the review page while it opens. Its header has the size of the review's, and its
// body the same layout, so the header doesn't move when the review takes its place.
function Opening({ wide: forceWide, guest }: { wide?: boolean; guest: boolean }) {
  const wide = useWide() || !!forceWide;
  return (
    <>
      <ReviewBar />
      <HeaderSlots>
        <span className="placeholder-header" aria-hidden="true">
          <span className="placeholder-bar placeholder-path" />
          <span className="placeholder-state">
            <span className="placeholder-dot" />
            {'\u00a0'}
            <span className="placeholder-bar placeholder-words" />
          </span>
          {!guest && <span className="placeholder-bar placeholder-chip" />}
        </span>
      </HeaderSlots>
      <HeaderActions>
        <span className="placeholder-bar placeholder-switch" aria-hidden="true" />
      </HeaderActions>
      {wide && (
        <HeaderThreads>
          <span className="placeholder-bar placeholder-threads-button" aria-hidden="true" />
        </HeaderThreads>
      )}
      <div className={`review-body review-opening ${wide ? 'wide' : 'narrow'}`}>
        <PlaceholderDoc>Opening the review…</PlaceholderDoc>
        {wide && (
          <div className="placeholder-threads" aria-hidden="true">
            <span className="placeholder-card" />
            <span className="placeholder-card" />
          </div>
        )}
      </div>
    </>
  );
}

// Shows the doc rendered or as its markdown source.
function ViewSwitch({ view, onChange }: { view: DocView; onChange: (view: DocView) => void }) {
  return (
    <Switch
      label="Show the doc"
      value={view}
      onChange={onChange}
      // The focus stays in the field a block is edited in, which the other view shows too.
      onMouseDown={(e) => e.preventDefault()}
      options={[
        { value: 'rendered', content: 'Rendered' },
        { value: 'source', content: 'Source' },
      ]}
    />
  );
}

// ended: no agent is connected, and the review is read-only (a released shit's). disconnected: no agent
// is connected, and the review stays open.
type AgentState = 'listening' | 'busy' | 'disconnected' | 'ended';

interface ReviewHeaderProps {
  path: string;
  state?: AgentState;
  // While shit can't be reached, offline or limited by the relay (Server busy), the state's dot is hollow
  // and says so, and the agent's state is unknown.
  unreachable?: 'offline' | 'limited';
  // Another file's: the way back to the file it came from, at the bar's start.
  back?: ReactNode;
  // Whether the doc is shown, read-only, rather than loading or failed.
  readOnly?: boolean;
  // A guest's: whose review it is, after the agent's state on a desktop, and first in ⋯ where the bar has no room for it.
  sharedBy?: Reader;
  // The shared doc's version chip, after the agent's state, and its age for ⋯.
  chip?: ReactNode;
  age?: ReactNode;
  viewSwitch?: ReactNode;
  // Opens the Share dialog: before ⋯ on a desktop, first in ⋯ on a phone.
  share?: { shared: boolean; asking?: number; onOpen: () => void };
  // In ⋯, after what folds into it. name is given what closes ⋯.
  name?: (close: () => void) => ReactNode;
  notify?: ReactNode;
  merge?: ReactNode;
}

// The doc's part of the review bar. The page's heading is the doc's path, unless the doc isn't shown and
// the page has a heading of its own saying why. What the bar folds as it narrows, the path's folder, the
// state's words, the chip's age and the view switch, is in ⋯ too, and CSS shows one of the two
// (styles.css, "Folding").
function ReviewHeader({ path, state, unreachable, back, readOnly, sharedBy, chip, age, viewSwitch, share, name, notify, merge }: ReviewHeaderProps) {
  const phone = useSyncExternalStore(onBreakpoints, () => under(40));
  const slash = path.lastIndexOf('/');
  const agent = agentLabel(useAgentName());
  const Path = state || readOnly ? 'h1' : 'span';
  // An ended session stays ended, so it's known while shit can't be reached.
  const known = !unreachable || state === 'ended';
  const words = readOnly
    ? 'Read-only'
    : state && !known
      ? `${agent}: unknown${unreachable === 'offline' ? ' while offline' : ''}`
      : state === 'listening'
        ? `${agent} listening`
        : state === 'busy'
          ? `${agent} busy`
          : state === 'disconnected'
            ? 'Agent disconnected'
            : state === 'ended'
              ? 'Agent session ended · read-only'
              : undefined;
  const shared = sharedBy && `Shared by ${theOwner(sharedBy)}`;
  // A guest's comments wait for the owner, whatever the agent does.
  const waits = known && !readOnly && !sharedBy;
  const status = (
    <span className={`review-state ${readOnly ? 'read-only' : state}`} title={words}>
      {!readOnly &&
        state &&
        (unreachable ? (
          <span className="state-dot unreachable" role="img" aria-label="shit can't be reached" title="shit can't be reached" />
        ) : (
          <span className="state-dot" aria-hidden="true" />
        ))}
      <span className="state-words">
        {words}
        {state === 'busy' && waits && <span className="state-detail"> · comments wait until it checks again</span>}
        {state === 'disconnected' && waits && <span className="state-detail"> · comments wait until an agent picks the review up</span>}
      </span>
    </span>
  );
  return (
    <>
      <ReviewBar />
      <HeaderSlots>
        <div className="review-header">
          {back}
          <Path className="doc-path" title={path}>
            {slash >= 0 && <span className="doc-dir">{path.slice(0, slash + 1)}</span>}
            <span className="doc-name">{path.slice(slash + 1)}</span>
          </Path>
          {words && status}
          {shared && (
            <span className="shared-by" title={shared}>
              {shared}
            </span>
          )}
          {chip}
          {viewSwitch && (
            <HeaderActions>
              <span className="bar-switch">{viewSwitch}</span>
            </HeaderActions>
          )}
          {share && !phone && (
            <HeaderShare>
              <ShareButton {...share} />
            </HeaderShare>
          )}
        </div>
      </HeaderSlots>
      <HeaderMore>
        {(close) => (
          <>
            {share && phone && (
              <ShareItem
                shared={share.shared}
                onOpen={() => {
                  close();
                  share.onOpen();
                }}
              />
            )}
            {shared && <p className="overflow-item overflow-shared">{shared}</p>}
            <p className="overflow-item overflow-path">{path}</p>
            {words && <p className="overflow-item overflow-state">{status}</p>}
            {age}
            {viewSwitch && (
              // The field a block is edited in, which the other view shows too, gets the focus back.
              <div className="overflow-item overflow-view" data-returns-focus="">
                <span className="overflow-label" aria-hidden="true">
                  Show as
                </span>
                {viewSwitch}
              </div>
            )}
            {name?.(close)}
            {notify && <div className="overflow-item">{notify}</div>}
            {merge && <div className="overflow-item">{merge}</div>}
          </>
        )}
      </HeaderMore>
    </>
  );
}

// The instance's warning about the agent's integration, written for the agent: the page says its own
// sentence, and keeps the warning under Details.
function AgentWarning({ warning, onDismiss }: { warning: string; onDismiss: () => void }) {
  return (
    <Notice label="Agent warning" warning details={<p>{warning}</p>} onDismiss={onDismiss}>
      Restart your agent session to finish updating S.H.I.T.
    </Notice>
  );
}

// The way back to the file the owner came from, which goes Back as the browser's does, past any entry pushed
// on the file since, such as a thread opened. On a file opened from its address, with no file before it, the
// way back is to the shared doc.
function BackControl({ sharedDocPath }: { sharedDocPath?: string }) {
  const { pathname, state } = useLocation();
  const navigate = useNavigate();
  const cameFrom = (state as Partial<CameFrom> | null)?.cameFrom;
  const path = cameFrom?.path ?? sharedDocPath;
  const name = path === undefined ? 'the shared doc' : path.slice(path.lastIndexOf('/') + 1);
  const to = pathname + withPathsInFragment(cameFrom?.search ?? '');
  return (
    <Link
      to={to}
      className="back"
      aria-label={`Back to ${name}`}
      title={path === undefined ? undefined : `Back to ${path}`}
      onClick={(e) => {
        // Kept: a new tab or window opens the file it came from.
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        // An open sheet's entry (backCloses.ts) is one more step back than its index says.
        if (cameFrom) void navigate(Math.min(-1, cameFrom.index - historyIndex() - (ours() ? 1 : 0)));
        else move('out', () => void navigate(to));
      }}
    >
      <span className="back-arrow" aria-hidden="true">
        ←
      </span>
      {path !== undefined && <span className="back-name">{name}</span>}
    </Link>
  );
}

interface OpenedFileProps {
  asked: FileAsked;
  // Set while the instance is reachable.
  open?: (from: string, link: string, noRequest?: boolean) => Promise<FileOutcome>;
  // The review's access requests, and whether the instance said which wait (OpenFileOptions).
  access?: AccessView;
  listed: boolean;
  sharedDocPath?: string;
  // The review ended read-only (readOnly in api/reviews.ts): its shit has no OpenFile.
  ended: boolean;
  view: DocView;
  viewSwitch: ReactNode;
  // Rendered into the bar's notice slot.
  notices: ReactNode;
  onLink: (href: string, from: string) => void;
  // The answer is about the file at path, which the address names from then on.
  onOpened: (path: string) => void;
  onSharedDoc: () => void;
  // A shit without OpenFile opens a markdown doc by its path from the shared doc's folder.
  onLinkedDoc: (path: string) => void;
  // The threads of the file at path, and its versions, once the review is known.
  threads?: (path: string) => FileShown;
}

interface FileShown {
  props: Omit<ThreadsViewProps, 'frame' | 'file'>;
  history: Pick<FileThreadsProps, 'review' | 'live' | 'docLive' | 'latest' | 'fileVersions' | 'lastShown' | 'markShown'>;
  unavailable?: string;
}

// A file a link names, read-only, as OpenFile answered. A markdown or text file that joined the review takes
// comments and shows its threads, as the shared doc does; one from a shit older than files of a review shows
// without. Code and other text show as plain text with line numbers, an image is drawn, and a file that
// waits for the owner says so until answered.
function OpenedFile({ asked, open, access, listed, sharedDocPath, ended, view, viewSwitch, notices, onLink, onOpened, onSharedDoc, onLinkedDoc, threads }: OpenedFileProps) {
  const { from, link, path } = asked;
  const { result, answer, askAgain } = useOpenFile(asked, { open, access, listed, ended });

  const lacks = ended || result === 'lacks';
  const linkedDoc = lacks && sharedDocPath !== undefined ? linkedDocPath(link, from, sharedDocPath) : undefined;
  const outcome = typeof result === 'object' && !(result instanceof Error) ? result : undefined;
  const toSharedDoc = outcome?.kind === 'markdown' && outcome.sharedDoc;
  const answered = outcome && !toSharedDoc ? answerPath(outcome) : undefined;
  // Reopened from its path, the link resolved elsewhere: the page shows no other file under its address.
  const elsewhere = path !== undefined && answered !== undefined && answered !== path;
  useEffect(() => {
    if (toSharedDoc) onSharedDoc();
  }, [toSharedDoc, onSharedDoc]);
  useEffect(() => {
    if (linkedDoc !== undefined) onLinkedDoc(linkedDoc);
  }, [linkedDoc, onLinkedDoc]);
  useEffect(() => {
    if (path === undefined && answered !== undefined) onOpened(answered);
  }, [path, answered, onOpened]);

  const markdown = outcome?.kind === 'markdown' && !elsewhere ? outcome : undefined;
  const text = outcome?.kind === 'text' && !elsewhere ? outcome : undefined;
  const image = outcome?.kind === 'image' && !elsewhere ? outcome : undefined;
  const anchor = useMemo<Anchor | undefined>(
    () => (markdown?.fragment ? { fragment: markdown.fragment } : text?.line ? { line: text.line } : undefined),
    [markdown, text],
  );
  const named = path ?? link;
  const file = markdown ?? text ?? image;
  const joined = (markdown ?? text)?.joined;
  const shown = joined && threads?.((markdown ?? text)!.path);
  const header = (chip?: ReactNode, age?: ReactNode) => (
    <ReviewHeader
      path={(!elsewhere && answered) || named}
      back={<BackControl sharedDocPath={sharedDocPath} />}
      readOnly={!!markdown || !!text || !!image}
      chip={chip}
      age={age}
      viewSwitch={markdown && viewSwitch}
    />
  );
  const cantOpen = (what: ReactNode, why: ReactNode) => (
    <section role="alert">
      <h1>
        <code>{what}</code> can't be opened
      </h1>
      {why}
    </section>
  );
  let body: ReactNode = null;
  if (lacks) {
    body = linkedDoc === undefined && sharedDocPath !== undefined && cantOpen(link, <NeedsNewerShit feature="Opening this file" />);
  } else if (result instanceof Error) {
    body = cantOpen(named, <p>{result.message}</p>);
  } else if (outcome?.kind === 'newer') {
    body = (
      <NewerApp
        title={
          <>
            <code>{named}</code> needs a newer app
          </>
        }
      />
    );
  } else if (elsewhere) {
    body = cantOpen(path, <p>Its address no longer leads to it: open it again from its link.</p>);
  } else if (outcome?.kind === 'refused') {
    body = cantOpen(outcome.path, <p>shit won't open it: {fileRefusal(outcome)}.</p>);
  } else if (outcome?.kind === 'waiting') {
    body = <Waiting request={outcome.request} answer={answer} askAgain={askAgain} />;
  } else if (image) {
    // Drawn in the frame, as an image in a doc is: the page loads nothing a file holds.
    const { from, link } = reopening(image.path);
    const name = image.path.slice(image.path.lastIndexOf('/') + 1).replace(/[\\[\]]/g, '\\$&');
    body = <DocFrame source={`![${name}](<${link}>)\n`} images={{ from, open: ended ? undefined : open, access }} />;
  } else if (shown && joined) {
    const opened = markdown ?? text!;
    body = (
      <FileThreads
        key={opened.path}
        {...shown.history}
        path={opened.path}
        content={opened.content}
        markdown={!!markdown}
        joined={joined}
        // Plain text with line numbers, as a doc's source shows: no colouring, editing or search.
        view={markdown ? view : 'source'}
        anchor={anchor}
        threads={shown.props}
        header={header}
      />
    );
  } else if (markdown) {
    body = (
      <DocFrame
        source={markdown.content}
        view={view}
        anchor={anchor}
        onLink={(href) => onLink(href, markdown.path)}
        images={{ from: markdown.path, open: ended ? undefined : open, access }}
      />
    );
  } else if (text) {
    // Plain text with line numbers, as a doc's source shows: no colouring, editing or search.
    body = <DocFrame source={text.content} view="source" anchor={anchor} />;
  } else if (!open) {
    body = <p>Files open while shit is reachable.</p>;
  } else if (!toSharedDoc) {
    body = <BusyText>{`Opening ${named}…`}</BusyText>;
  }
  return (
    <div className="review linked">
      {!(shown && joined) && header()}
      {!(shown && joined) && file && <PageTitle path={file.path} markdown={markdown?.content} />}
      {notices}
      {shown?.unavailable !== undefined && (
        <HeaderNotices>
          <Notice label="File unavailable" details={<p className="notice-detail">{shown.unavailable}</p>}>
            This file was deleted or moved.
          </Notice>
        </HeaderNotices>
      )}
      {body}
    </div>
  );
}

// The approval page's address as the instance sent it, linked only when it's a web page.
function approvalLink(url: string): string | undefined {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

// A file that waits for the owner's approval, then how it was answered. The page offers no way to approve
// it: it links to the approval page the instance named, and the owner answers there or to the agent.
function Waiting({ request, answer, askAgain }: { request: AccessRequest; answer?: AccessAnswer; askAgain?: () => void }) {
  const agent = useAgentName();
  const file = <code>{request.path}</code>;
  switch (answer) {
    case 'approved':
      return <BusyText>{`Opening ${request.path}…`}</BusyText>;
    case 'denied':
      return (
        <section role="alert">
          <h1>{file} wasn't opened</h1>
          <p>You denied opening it.</p>
        </section>
      );
    case 'expired':
      return (
        <section role="alert">
          <h1>{file} wasn't opened</h1>
          <p>Nobody answered in time, so the request expired.</p>
          <button type="button" className="primary" disabled={!askAgain} onClick={askAgain}>
            Ask again
          </button>
        </section>
      );
    case 'unknown':
      return <NewerApp title={<>{file} needs a newer app</>} />;
  }
  const approve = approvalLink(request.approvalUrl);
  return (
    <section className="access-waiting">
      <h1>{file} needs your approval</h1>
      <p>{accessReason(request)}</p>
      <p>
        <BusyText>Waiting for your approval where the agent runs</BusyText>
      </p>
      <p>{TheAgent(agent)} asks you too.</p>
      {approve && (
        <p>
          On this computer?{' '}
          <a href={approve} target="_blank" rel="noopener noreferrer">
            Approve it here
          </a>
          .
        </p>
      )}
    </section>
  );
}

interface LinkedDocProps {
  // Relative to the shared doc's directory.
  path: string;
  // Set while the instance is reachable.
  open?: (path: string) => Promise<LinkedDocOutcome>;
  sharedDocPath?: string;
  // The review ended read-only (readOnly in api/reviews.ts): the instance serves none of its linked docs,
  // so none is asked for.
  ended: boolean;
  view: DocView;
  viewSwitch: ReactNode;
  // Rendered into the bar's notice slot.
  notices: ReactNode;
  onLink: (href: string, from: string) => void;
  onSharedDoc: () => void;
}

// A doc the shared doc links to, read-only: threads belong to the shared doc, so there is no commenting.
function LinkedDoc({ path, open, sharedDocPath, ended, view, viewSwitch, notices, onLink, onSharedDoc }: LinkedDocProps) {
  const [outcome, setOutcome] = useState<{ path: string; result: LinkedDocOutcome | Error }>();
  useEffect(() => {
    if (!open || ended) return;
    let cancelled = false;
    open(path).then(
      (result) => !cancelled && setOutcome({ path, result }),
      (err: unknown) => !cancelled && setOutcome({ path, result: err instanceof Error ? err : new Error(String(err)) }),
    );
    return () => {
      cancelled = true;
    };
  }, [open, ended, path]);

  const result = outcome?.path === path ? outcome.result : undefined;
  const toSharedDoc = ended ? sharedDocPath !== undefined && isSharedDoc(path, sharedDocPath) : !!result && !(result instanceof Error) && result.kind === 'doc' && result.sharedDoc;
  useEffect(() => {
    if (toSharedDoc) onSharedDoc();
  }, [toSharedDoc, onSharedDoc]);

  const back = <BackControl sharedDocPath={sharedDocPath} />;
  let body: ReactNode = null;
  if (ended) {
    body = !toSharedDoc && (
      <section role="alert">
        <h1>
          <code>{path}</code> can't be opened
        </h1>
        <p>Linked docs aren't available once a review ended.</p>
      </section>
    );
  } else if (result instanceof Error) {
    body = (
      <section role="alert">
        <h1>
          <code>{path}</code> can't be opened
        </h1>
        <p>{result.message}</p>
      </section>
    );
  } else if (result?.kind === 'newer') {
    body = (
      <NewerApp
        title={
          <>
            <code>{path}</code> needs a newer app
          </>
        }
      />
    );
  } else if (result?.kind === 'refused') {
    body = (
      <section role="alert">
        <h1>
          <code>{path}</code> can't be opened
        </h1>
        <p>shit won't open it: {linkedDocRefusal(result)}.</p>
      </section>
    );
  } else if (result?.kind === 'doc') {
    const doc = result;
    body = <DocFrame source={doc.content} view={view} onLink={(href) => onLink(href, doc.path)} />;
  } else if (!open) {
    body = <p>Linked docs open while shit is reachable.</p>;
  } else {
    body = <BusyText>{`Opening ${path}…`}</BusyText>;
  }
  // Until the doc is shown, the bar names what's asked for.
  const shown = !(result instanceof Error) && result?.kind === 'doc' ? result : undefined;
  return (
    <div className="review linked">
      <ReviewHeader path={shown?.path ?? path} back={back} readOnly={!!shown} viewSwitch={shown && viewSwitch} />
      {shown && <PageTitle path={shown.path} markdown={shown.content} />}
      {notices}
      {body}
    </div>
  );
}
