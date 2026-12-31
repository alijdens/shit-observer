// The guests' comments that wait for the owner to send them to the agent, and sending them.
// GuestComments.tsx shows them.
import { useMemo, useState } from 'react';

import type { ListedFile } from './reviewFile';
import type { DeviceComments, ReviewCommands } from './reviewInputs';
import { inDocOrder, type ShownComment, type ShownThread } from './threadsModel';

type SentComment = ShownComment & { id: bigint };

// A thread's comments that wait for the owner, and the path of its file outside the shared doc.
export interface WaitingThread {
  thread: ShownThread;
  file?: string;
  comments: SentComment[];
}

const waits = (c: ShownComment): c is SentComment => c.delivery === 'held' && c.id !== undefined;

// Every guest's comment that waits for the owner, by thread, in the order the files' docs have them.
export function waitingThreads(files: ListedFile[]): WaitingThread[] {
  return files.flatMap(({ path, threads }) =>
    inDocOrder(threads).flatMap((thread) => {
      const comments = thread.comments.filter(waits);
      return comments.length > 0 ? [{ thread, ...(path !== undefined && { file: path }), comments }] : [];
    }),
  );
}

export const guestComments = (n: number): string => `${n} guest ${n === 1 ? 'comment' : 'comments'}`;

// What follows guestComments(n).
export const areWaiting = (n: number): string => `${n === 1 ? 'is' : 'are'} waiting for you`;

// The device with the comments sent from this page counted as sent at once, ahead of their being kept, and send,
// which sends them: they wait again if that fails.
export function useGuestSends(device: DeviceComments | undefined, commands: ReviewCommands | undefined): { device?: DeviceComments; send: (comments: bigint[]) => void } {
  const [sent, setSent] = useState<ReadonlySet<bigint>>(new Set());
  const withSent = useMemo(() => device && (sent.size > 0 ? { ...device, guestsSent: new Set([...device.guestsSent, ...sent]) } : device), [device, sent]);
  const send = (comments: bigint[]) => {
    setSent((s) => new Set([...s, ...comments]));
    commands?.sendGuestComments?.(comments).catch((err: unknown) => {
      console.error('sending guests’ comments to the agent failed', err);
      setSent((s) => new Set([...s].filter((id) => !comments.includes(id))));
    });
  };
  return { device: withSent, send };
}
