// Another file of the review than the shared doc, with its threads and its history, through the shared doc's
// code: comments on its passages, its threads placed where the instance
// placed them, its latest version as it comes, what changed since this browser last showed it, and its
// versions. Read-only: it takes no edits.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import type { Joined } from '../api/files';
import type { DocVersion } from '../api/reviews';
import type { DocView } from '../frame/messages';
import type { Anchor } from './DocFrame';
import { chipShows, useDocHistory, type DocVersions, type NumberTaken } from './docHistory';
import { HistoryDoc, type HistoryThreads } from './History';
import { PageTitle } from './PageTitle';
import { VersionAge, VersionChip } from './VersionChip';

export interface FileThreadsProps {
  review: string;
  path: string;
  // The version OpenFile answered with.
  content: string;
  // Whether it's a markdown doc, rather than other text.
  markdown: boolean;
  joined: Joined;
  // The latest one that came in the review's events, and whether it came live (ReviewView.filesLive).
  live?: DocVersion;
  docLive: boolean;
  // The latest one the review names, which may have come with neither, as in a snapshot.
  latest?: bigint;
  // The versions of the file at path, set while they can be fetched.
  fileVersions?: (path: string) => DocVersions;
  // The version last shown on this browser, and what records the one shown.
  lastShown?: DocVersion;
  markShown?: (path: string, v: DocVersion) => void;
  view: DocView;
  anchor?: Anchor;
  threads: Omit<HistoryThreads, 'file'>;
  // The review bar, with the file's version chip and its age.
  header: (chip: ReactNode, age: ReactNode) => ReactNode;
}

// Which numbers the shared doc's versions and the other files' took isn't followed for a file that joined.
const NOT_KNOWN = (): NumberTaken => 'unknown';

const newest = (versions: (DocVersion | undefined)[]) =>
  versions.reduce<DocVersion | undefined>((a, v) => (v && (!a || v.number > a.number) ? v : a), undefined)!;

export function FileThreads({ review, path, content, markdown, joined, live, docLive, latest, fileVersions, lastShown, markShown, view, anchor, threads, header }: FileThreadsProps) {
  const versions = useMemo(() => fileVersions?.(path), [fileVersions, path]);
  const opened = useMemo(() => ({ ...joined.version, content, placements: joined.placements }), [joined, content]);
  const [fetched, setFetched] = useState<DocVersion>();
  const doc = newest([opened, live, fetched]);
  const behind = latest !== undefined && latest > doc.number ? latest : undefined;
  const getVersion = versions?.get;
  useEffect(() => {
    if (behind === undefined || !getVersion) return;
    let cancelled = false;
    getVersion(behind).then(
      (v) => !cancelled && setFetched(v),
      (err: unknown) => console.error('fetching the latest version of a file failed', err),
    );
    return () => {
      cancelled = true;
    };
  }, [behind, getVersion]);

  const shown = useCallback((v: DocVersion) => markShown?.(path, v), [markShown, path]);
  const history = useDocHistory(review, doc, docLive && doc === live, lastShown, shown, versions, NOT_KNOWN)!;
  const file = useMemo(() => ({ path, doc }), [path, doc]);
  const fileThreads = threads.state.files?.find((f) => f.path === path)?.threads ?? [];
  return (
    <>
      <PageTitle path={path} markdown={markdown ? doc.content : undefined} />
      {header(<VersionChip history={history} threads={fileThreads} shows={chipShows(history)} />, <VersionAge history={history} />)}
      <HistoryDoc history={history} view={view} anchor={anchor} threads={{ ...threads, file }} />
    </>
  );
}
