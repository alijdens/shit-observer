// Who reads the page, the owner or a guest: it
// decides whose comments are "You", how the others' are named, and which are news.
import { createContext, useContext } from 'react';

import { agentLabel } from '../agentName';
import type { Comment } from '../api/threads';

export interface Reader {
  guest: boolean;
  // The owner's name, which only a guest is shown; unset while the owner has none.
  ownerName?: string;
}

export const OWNER: Reader = { guest: false };

export const ReaderContext = createContext<Reader>(OWNER);

export const useReader = (): Reader => useContext(ReaderContext);

type Written = Pick<Comment, 'author' | 'own'>;

// Whether the reader wrote it. A guest's own goes by what the instance says of it, never by a name.
export const isMine = (c: Written, { guest }: Reader): boolean => (guest ? !!c.own : c.author === 'owner');

// Whether it is unseen until read, and noticed as it comes. A device's report is the owner's own doing to the owner.
export const isNews = (c: Written, { guest }: Reader): boolean => (guest ? !c.own : c.author === 'agent' || c.author === 'guest');

// A name to show, and what it is marked as: a guest's says whatever the guest typed, the owner's name and the
// agent's included.
export interface Named {
  name: string;
  tag?: 'Owner' | 'Guest';
}

// Who wrote a comment, to the reader. A device's report reads as the device's, never as the owner's,
// and the agent's comments as the agent's, under its name.
export function whoWrote(c: Written & { guestName?: string; device?: string }, reader: Reader, agent?: string): Named {
  if (isMine(c, reader)) return { name: 'You' };
  switch (c.author) {
    case 'device':
      return { name: c.device || 'A device' };
    case 'owner':
      return reader.ownerName ? { name: reader.ownerName, tag: 'Owner' } : { name: 'Owner' };
    case 'guest':
      return c.guestName ? { name: c.guestName, tag: 'Guest' } : { name: 'Guest' };
    case 'agent':
      return { name: agentLabel(agent) };
    case 'unknown':
      return { name: 'Unknown author' };
  }
}

// The owner to a guest.
export const theOwner = ({ ownerName }: Reader): string => ownerName ?? 'the owner';
export const TheOwner = ({ ownerName }: Reader): string => ownerName ?? 'The owner';
