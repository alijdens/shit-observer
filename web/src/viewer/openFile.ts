// Opening the file a link names through OpenFile, and following a file that waits for the owner's approval
// to its answer through the review's events.
import { useCallback, useEffect, useState } from 'react';

import { lacksMethod } from '../api/client';
import type { AccessRequest, FileOutcome } from '../api/files';
import type { AccessAnswer } from '../api/reviews';
import type { AccessView } from '../cache/follow';

// What the page asks OpenFile for: a link written in the file at from, and path when it opens the file at
// path, as an answer gave it, again.
export interface FileAsked {
  from: string;
  link: string;
  path?: string;
}

// The file an answer is about; none for one a newer shit gave.
export function answerPath(outcome: FileOutcome): string | undefined {
  if (outcome.kind === 'waiting') return outcome.request.path;
  return 'path' in outcome ? outcome.path : undefined;
}

// lacks: a shit older than OpenFile.
export type FileResult = FileOutcome | Error | 'lacks';

export interface OpenFileOptions {
  // Set while the instance is reachable.
  open?: (from: string, link: string) => Promise<FileOutcome>;
  // The review's access requests, as the follower last heard of them.
  access?: AccessView;
  // Whether the instance said which requests wait, or never will: until then a file reopened from its path
  // isn't asked for, since it may be waiting.
  listed: boolean;
  // Asks nothing: the review ended read-only, and its shit has no OpenFile.
  ended?: boolean;
}

export interface OpenedFile {
  // Unset until answered.
  result?: FileResult;
  // How the request the file waits on ended: approved while the file is asked for again.
  answer?: AccessAnswer;
  // Makes a new request for a file whose request expired; unset while it can't, or while it does.
  askAgain?: () => void;
}

const isOutcome = (r: FileResult): r is FileOutcome => typeof r === 'object' && !(r instanceof Error);

// The file asked names, as OpenFile answers. A file that waits is asked for again once approved, and opens
// in place. Reopened from its path, a file still waiting is the request the instance lists for that path,
// whose link alone may lead elsewhere with an older shit; one no longer waiting asks again.
// The page never approves.
export function useOpenFile(asked: FileAsked, { open, access, listed, ended }: OpenFileOptions): OpenedFile {
  const { from, link, path } = asked;
  // The answer outlives the address it was asked from, which becomes the path it answered.
  const [got, setGot] = useState<{ from: string; link: string; result: FileResult }>();
  const [asking, setAsking] = useState(false);
  const matches =
    !!got && ((got.from === from && got.link === link) || (path !== undefined && isOutcome(got.result) && answerPath(got.result) === path));
  const result = matches ? got.result : undefined;
  // Asked again as first asked: a link from the project's root to a file that asks isn't the path's link.
  const again = matches ? { from: got.from, link: got.link } : { from, link };
  const restored = result === undefined && path !== undefined ? access?.waiting.find((r) => r.path === path) : undefined;
  const have = result !== undefined;

  const ask = useCallback(
    (from: string, link: string, done?: () => void) => {
      if (!open) return () => {};
      let cancelled = false;
      open(from, link).then(
        (outcome) => !cancelled && setGot({ from, link, result: outcome }),
        (err: unknown) => !cancelled && setGot({ from, link, result: lacksMethod(err) ? 'lacks' : err instanceof Error ? err : new Error(String(err)) }),
      ).finally(() => !cancelled && done?.());
      return () => {
        cancelled = true;
      };
    },
    [open],
  );

  // Kept as the answer, so the request's answer is followed once the instance no longer lists it.
  if (restored) setGot({ from, link, result: { kind: 'waiting', request: restored } });
  useEffect(() => {
    if (ended || have || restored || (path !== undefined && !listed)) return;
    return ask(from, link);
  }, [ask, ended, have, restored, path, listed, from, link]);

  const request: AccessRequest | undefined = result && isOutcome(result) && result.kind === 'waiting' ? result.request : undefined;
  const answer = request && access?.answered[request.id];
  const approved = answer === 'approved' ? request?.id : undefined;
  // Once per approved request: the answer replaces it.
  const { from: againFrom, link: againLink } = again;
  useEffect(() => {
    if (approved === undefined) return;
    return ask(againFrom, againLink);
  }, [approved, ask, againFrom, againLink]);

  const askAgain =
    answer === 'expired' && open && !asking
      ? () => {
          setAsking(true);
          ask(again.from, again.link, () => setAsking(false));
        }
      : undefined;
  return { result, answer, askAgain };
}
