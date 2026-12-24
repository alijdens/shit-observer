import { useId, useState, useSyncExternalStore, type ReactNode } from 'react';

import { onBreakpoints, under } from './breakpoints';

/** One of a review's notices, in the slot under the review bar (HeaderNotices): one line, tinted with
 * warning when what it says stops or limits the review, with the rest of what it says folded under Details,
 * inside its status so it's announced once expanded. On a phone the
 * line itself expands it, and Try again is a ↻. A notice of busy text alone is no status of its own, as the
 * busy text is one. */
export function Notice({
  label,
  warning,
  details,
  onRetry,
  onDismiss,
  busy,
  children,
}: {
  label?: string;
  warning?: boolean;
  details?: ReactNode;
  // Adds Try again on the line.
  onRetry?: () => void;
  // Adds a × that dismisses the notice.
  onDismiss?: () => void;
  busy?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const phone = useSyncExternalStore(onBreakpoints, () => under(40));
  const toggle = { 'aria-expanded': open, 'aria-controls': open ? id : undefined, onClick: () => setOpen(!open) };
  const tapToExpand = phone && details !== undefined;
  return (
    <section role={busy ? undefined : 'status'} aria-label={label} className={`notice-line${warning ? ' warning' : ''}${open ? ' open' : ''}`}>
      <div className="notice-row">
        {tapToExpand ? (
          <button type="button" className="notice-toggle" {...toggle}>
            <span className="notice-text">{children}</span>
            <span className="notice-chevron" aria-hidden="true">
              ▾
            </span>
          </button>
        ) : (
          <p className="notice-text">{children}</p>
        )}
        {onRetry &&
          (phone ? (
            <button type="button" className="notice-icon" aria-label="Try again" title="Try again" onClick={onRetry}>
              <span aria-hidden="true">↻</span>
            </button>
          ) : (
            <button type="button" className="small" onClick={onRetry}>
              Try again
            </button>
          ))}
        {details && !phone && (
          <button type="button" className="small" {...toggle}>
            Details
          </button>
        )}
        {onDismiss && (
          <button type="button" className="notice-icon" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
            <span aria-hidden="true">×</span>
          </button>
        )}
      </div>
      {details && open && (
        <div id={id} className="notice-details">
          {details}
        </div>
      )}
    </section>
  );
}
