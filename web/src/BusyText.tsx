// What a page or panel is waiting on, with a marker swipe sweeping behind it until the wait is over.
// The swipe is hidden from screen readers, so the text is announced once.
// Not for waits that can show several at a time, like a thread's "Sending…": a column of swipes flickers.
export function BusyText({ children }: { children: string }) {
  return (
    <span role="status" className="busy-text">
      <span className="busy-swipe" aria-hidden="true" />
      <span className="busy-label">{children}</span>
    </span>
  );
}
