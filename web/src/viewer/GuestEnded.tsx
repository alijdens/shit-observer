import { useState } from 'react';

import type { SentComment } from '../api/threads';
import type { Drafts } from '../cache/reviewCache';
import { Card, ShareLinkAbout } from '../Card';
import { serialise } from './replyParts';

interface Unsent {
  text: string;
  // The passage it is on, for one that starts a thread.
  quote?: string;
}

// Shown in place of a review this browser is no longer a guest of, or never was: the instance doesn't say which,
// nor does the page. What the guest wrote and nobody got stays
// here to copy until the page is left, since the cache that held it is gone.
export function GuestEnded({ drafts, sent = [] }: { drafts?: Drafts; sent?: SentComment[] }) {
  // As the page had them when it ended: one the instance refuses afterwards has nowhere else to show.
  const [unsent] = useState<Unsent[]>(() => [
    ...sent.map((c) => ({ text: c.text, ...(c.kind === 'thread' && { quote: c.anchor.quote }) })),
    ...Object.values(drafts?.comments ?? {}).map((d) => ({ text: d.text, quote: d.anchor.quote })),
    ...Object.values(drafts?.replies ?? {}).map((parts) => ({ text: serialise(parts) })),
    // Only from when this browser was paired: a guest edits nothing.
    ...(drafts?.edit ? [{ text: drafts.edit.text, quote: drafts.edit.oldText }] : []),
  ]);
  return (
    <Card title="You can't open this review any more" role="alert" tone="problem" about={<ShareLinkAbout />}>
      <p>If it's still shared, open the link you were sent to ask again.</p>
      {unsent.length > 0 && (
        <section className="unsent">
          <h2>What you wrote and didn't send</h2>
          <p>Copy what you want to keep: it goes when you leave this page.</p>
          <ul>
            {unsent.map(({ text, quote }, i) => (
              <li key={i}>
                {quote && <blockquote>{quote}</blockquote>}
                <p className="unsent-text">{text}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </Card>
  );
}
