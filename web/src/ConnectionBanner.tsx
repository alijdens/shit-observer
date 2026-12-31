import type { OfflineCause } from './api/connection';
import { BusyText } from './BusyText';
import { Notice } from './Notice';
import { OFFLINE } from './offlineWords';

// Why the instance can't be reached: what made the page offline, or the relay limiting this browser.
export type Unreachable = OfflineCause | 'limited';

// What the notice says: that the page is trying again after an attempt failed, or why the instance is
// still unreachable once that has gone on for a while (viewer/connectionNotice.ts).
export type ConnectionNotice = 'connecting' | Unreachable;

// What the offline notice adds on why the instance may be gone, beside what it says of the review: reset,
// that the daemon serving the page is another instance than the one this browser paired with;
// maybe-reset, while the relay says the instance is offline, that it has said so for a day.
export type OfflineHint = 'reset' | 'maybe-reset';

// The page's notice while a review's instance can't be reached, first in the slot under the review bar.
// With cached, the review below is the one this browser cached, which doesn't change until the instance
// is back.
export function ConnectionBanner({
  notice,
  cached,
  hint,
  guest,
  onRetry,
}: {
  notice: ConnectionNotice;
  cached: boolean;
  hint?: OfflineHint;
  // A guest reads, whose computer isn't the one to check.
  guest?: boolean;
  onRetry?: () => void;
}) {
  if (notice === 'connecting') {
    return (
      <Notice busy>
        <BusyText>Connecting…</BusyText>
      </Notice>
    );
  }
  if (notice === 'limited') {
    return (
      <Notice
        label="Server busy"
        warning
        details={
          <>
            <p>
              The server is limiting connections from this browser or its network for now, as when many tabs or devices share
              it, and keeps trying.{' '}
              {cached
                ? 'Until then, this is the review as this browser last saw it, and comments you write meanwhile are sent once it gets through.'
                : 'The review opens once it gets through.'}
            </p>
            {onRetry && <p>{retry(onRetry)}</p>}
          </>
        }
      >
        The server is busy and keeps trying.
      </Notice>
    );
  }
  // The notice says what failed, and blames the computer that shared the review only when the relay said
  // it isn't connected. After a
  // reset, the reset line is the fix, so there is nothing else to check. A reset is known only from the
  // page's own daemon, which answered, so the instance is what's gone, whatever the failure looked like.
  const { title, line, check, back } = OFFLINE[hint === 'reset' ? 'instance-offline' : notice];
  const heading = cached ? 'Viewing the offline version' : title;
  const details = (
    <>
      <p className="notice-title">{heading}</p>
      {hint === 'reset' ? (
        <p>
          <code>shit</code> on this machine was reset. Run <code>shit pair</code> to pair this browser again.
        </p>
      ) : (
        <p>{guest && notice === 'instance-offline' ? 'It may be asleep or offline.' : check}</p>
      )}
      {hint === 'maybe-reset' && (
        <p>
          If <code>shit</code> was reset on that machine, run <code>shit pair</code> there.
        </p>
      )}
      <p>
        {cached ? (
          <>
            Until then, this is the review as this browser last saw it. It updates once {back}, and comments you write
            meanwhile are sent then.
          </>
        ) : (
          <>This browser has nothing saved of this review. It opens once {back}.</>
        )}
      </p>
    </>
  );
  // Named by its heading, which says whether the review below is the cached one.
  return (
    <Notice label={heading} warning details={details} onRetry={onRetry}>
      {line}
    </Notice>
  );
}

// Only its button retries, so the notice can still be read and selected.
function retry(onRetry: () => void) {
  return (
    <button type="button" className="small" onClick={onRetry}>
      Try again
    </button>
  );
}
