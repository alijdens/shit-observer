import { useEffect } from 'react';

import { PairCard } from './Pair';
import { rememberReview } from './reviewToOpen';

// Shown instead of a review on a browser that isn't paired with the review's instance, or no longer is.
// It names no instance: the browser knows nothing of one it never paired with. It remembers the review,
// which the pairing page opens once this browser is paired with its instance.
export function PairFirst({ instance, review }: { instance: string; review: string }) {
  useEffect(() => rememberReview(instance, review), [instance, review]);
  return (
    <PairCard title="Pair this browser first" role="alert" tone="problem">
      <p>This browser isn't paired with the instance this link is for, so it can't open this review.</p>
      <ol className="steps">
        <li>
          Run <code>shit pair</code> where your agent runs, or ask your agent to.
        </li>
        <li>Open the link it prints in this browser.</li>
        <li>Compare the code it shows with the one where your agent runs, and approve it there.</li>
        <li>Once it's approved, this browser comes back to this review.</li>
      </ol>
    </PairCard>
  );
}
