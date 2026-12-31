// What a page or panel is waiting on, with a marker swipe sweeping behind it until the wait is over.
// The swipe is hidden from screen readers, so the text is announced once.
// Not for waits that can show several at a time, like a thread's "Sending…": a column of swipes flickers.
// unsaid: the page says the wait itself.
export function BusyText({ children, unsaid }: { children: string; unsaid?: boolean }) {
  return (
    <span role={unsaid ? undefined : 'status'} className="busy-text">
      <span className="busy-swipe" aria-hidden="true" />
      <span className="busy-label">{children}</span>
    </span>
  );
}
