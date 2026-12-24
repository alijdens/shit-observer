// Tell Claude, which wakes the agent about the owner's edits it hasn't picked up, as saving them doesn't.
import { useState } from 'react';

import { readOnly } from '../api/reviews';
import type { CachedReview } from '../cache/reviewCache';
import type { ReviewCommands } from './reviewInputs';

type Edits = Pick<CachedReview, 'unreadEdits' | 'takesEdits' | 'ended' | 'staysOpen'>;

// How many edits Tell Claude shows with: those the agent hasn't picked up, while the owner hasn't told it
// about every one of them; 0 while it doesn't show. asked: how many there were when the owner last told it,
// while the review doesn't say so yet.
export function editsToTell(r: Edits, asked = 0): number {
  if (!r.takesEdits || readOnly(r) || !r.unreadEdits || r.unreadEdits.told) return 0;
  return r.unreadEdits.count > asked ? r.unreadEdits.count : 0;
}

// A press of Tell Claude: how many edits there were, and the review's revision once the agent was told.
interface Asked {
  count: number;
  revision?: bigint;
}

// What Tell Claude shows with, 0 while it doesn't show, and does, and how many edits the agent was last told
// about, 0 from a press until it's answered. It goes as it's pressed, also while the command waits for the
// instance to be reached, and comes back if that fails.
export function useTellAgent(r: Edits & Pick<CachedReview, 'revision'>, commands: ReviewCommands | undefined): { edits: number; told: number; tell: () => void } {
  const [asked, setAsked] = useState<Asked>();
  const [told, setTold] = useState(0);
  const unread = r.unreadEdits;
  // Told, or picked up: what was asked is done, and edits saved since are news. The page can miss both, as
  // after a reconnect it sees only where the review got to; a review as new as the answer says what is untold.
  const answered = asked?.revision !== undefined && r.revision >= asked.revision;
  if (asked && (answered || !unread || unread.told || unread.count < asked.count)) setAsked(undefined);
  const tellAgent = commands?.tellAgent;
  const edits = tellAgent ? editsToTell(r, asked?.count) : 0;
  return {
    edits,
    told,
    tell: () => {
      const press: Asked = { count: edits };
      // A later press isn't this one's to settle.
      const settle = (a?: Asked) => setAsked((now) => (now === press ? a : now));
      setAsked(press);
      setTold(0);
      tellAgent?.().then(
        ({ edits, revision }) => {
          settle({ ...press, revision });
          setTold(edits);
        },
        (err: unknown) => {
          console.error('telling the agent failed', err);
          settle();
        },
      );
    },
  };
}
