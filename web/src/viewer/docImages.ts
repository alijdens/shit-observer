// The images a doc in the frame names by a path, which the viewer gets through OpenFile for the frame to draw.
// Each is asked for once,
// making no access request: one that asks waits for the owner to press Show image, so a doc full of them
// doesn't flood the owner with requests, and only then asks, as a link to the file does.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { OpenFileRefusal_Reason, type AccessRequest, type FileOutcome } from '../api/files';
import type { AccessView } from '../cache/follow';
import { IMAGE_TYPES, type FrameImage, type ImageType } from '../frame/messages';
import { fileRefusal } from '../refusals';
import { linkTarget } from './links';

// What a doc's images are opened with.
export interface DocImages {
  // The file the doc is, as OpenFile takes from: the images' links are written in it.
  from: string;
  // OpenFile, set while the instance is reachable; noRequest makes no access request for a file that asks.
  open?: (from: string, link: string, noRequest?: boolean) => Promise<FileOutcome>;
  // The review's access requests, as the follower last heard of them.
  access?: AccessView;
}

type Entry =
  | { kind: 'drawn'; type: ImageType; content: Uint8Array }
  // note: why the last press didn't ask.
  | { kind: 'asks'; note?: string }
  | { kind: 'asking' }
  // Pressed for, until answered: approved, it's asked for again.
  | { kind: 'waiting'; request: AccessRequest }
  | { kind: 'none' }
  // Not answered, as when the instance went out of reach: asked for again with the next OpenFile.
  | { kind: 'failed'; open: DocImages['open'] };

function entryOf(o: FileOutcome): Entry {
  switch (o.kind) {
    case 'image': {
      const type = IMAGE_TYPES.find((t) => t === o.mediaType);
      return type ? { kind: 'drawn', type, content: o.content } : { kind: 'none' };
    }
    case 'waiting':
      return { kind: 'waiting', request: o.request };
    case 'refused':
      if (o.reason === OpenFileRefusal_Reason.NEEDS_APPROVAL) return { kind: 'asks' };
      if (o.reason === OpenFileRefusal_Reason.TOO_MANY_REQUESTS) return { kind: 'asks', note: `Not asked: ${fileRefusal(o)}.` };
  }
  // Missing, refused, or not an image: its alt text shows.
  return { kind: 'none' };
}

// How an entry shows, now that the request it waits on may have been answered: denied, the alt text alone;
// expired, Show image again.
function shownAs(src: string, e: Entry, answered: AccessView['answered'] | undefined): FrameImage {
  switch (e.kind) {
    case 'drawn':
      return { src, state: 'drawn', type: e.type, content: e.content };
    case 'asks':
      return { src, state: 'asks', ...(e.note !== undefined && { note: e.note }) };
    case 'asking':
      return { src, state: 'asking' };
    case 'waiting': {
      const answer = answered?.[e.request.id];
      if (answer === 'expired') return { src, state: 'asks', note: 'Nobody answered in time.' };
      if (answer === undefined || answer === 'approved') return { src, state: 'waiting', approvalUrl: e.request.approvalUrl };
    }
  }
  return { src, state: 'none' };
}

export interface ShownImages {
  // How each image named shows, for the doc's from, once OpenFile answered for it.
  images: FrameImage[];
  // Show image was pressed on src: an event's, not an effect's.
  show: (src: string) => void;
}

const keyOf = (from: string, src: string) => `${from}\n${src}`;

// srcs: the images the doc names by a path, as the frame reported them.
export function useDocImages(images: DocImages | undefined, srcs: string[]): ShownImages {
  const from = images?.from;
  const open = images?.open;
  const answered = images?.access?.answered;
  // By from and src, so another doc's images are its own.
  const [entries, setEntries] = useState<ReadonlyMap<string, Entry>>(new Map());
  // Those OpenFile is asked for.
  const asking = useRef(new Set<string>());

  const ask = useCallback(
    (src: string, noRequest: boolean, failed: (err: Error) => Entry) => {
      if (from === undefined || !open) return;
      const key = keyOf(from, src);
      if (asking.current.has(key)) return;
      asking.current.add(key);
      open(from, src, noRequest)
        .then(entryOf, (err: unknown) => failed(err instanceof Error ? err : new Error(String(err))))
        .then((e) => {
          asking.current.delete(key);
          setEntries((m) => new Map(m).set(key, e));
        });
    },
    [from, open],
  );

  // Each image named, once, with no request.
  useEffect(() => {
    if (from === undefined) return;
    for (const src of srcs) {
      const e = entries.get(keyOf(from, src));
      if (linkTarget(src).kind === 'file' && (!e || (e.kind === 'failed' && e.open !== open))) ask(src, true, () => ({ kind: 'failed', open }));
    }
  }, [from, srcs, entries, open, ask]);

  // Approved, an image pressed for is asked for again, still with no request.
  useEffect(() => {
    if (from === undefined) return;
    for (const src of srcs) {
      const e = entries.get(keyOf(from, src));
      if (e?.kind === 'waiting' && answered?.[e.request.id] === 'approved') ask(src, true, () => ({ kind: 'failed', open }));
    }
  }, [from, srcs, entries, answered, open, ask]);

  const show = useCallback(
    (src: string) => {
      if (from === undefined || !open) return;
      const key = keyOf(from, src);
      const e = entries.get(key);
      if (!e || shownAs(src, e, answered).state !== 'asks' || asking.current.has(key)) return;
      setEntries((m) => new Map(m).set(key, { kind: 'asking' }));
      ask(src, false, (err) => ({ kind: 'asks', note: `Not asked: ${err.message}` }));
    },
    [from, open, entries, answered, ask],
  );

  const shown = useMemo(() => {
    if (from === undefined) return [];
    return srcs.flatMap((src) => {
      const e = entries.get(keyOf(from, src));
      return e ? [shownAs(src, e, answered)] : [];
    });
  }, [from, srcs, entries, answered]);
  return { images: shown, show };
}
