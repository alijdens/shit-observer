// Shown in place of a page that can't open a browser store because a newer app changed it:
// a tab left open on an older build, which a reload replaces, or the
// app of an older line kept for a shit that hasn't updated.
export function NewerStore() {
  return (
    <section role="alert">
      <h2>Reload this page</h2>
      <p>
        This browser has data from a newer version of this app. Reload this page. If this comes back, run{' '}
        <code>shit update</code> on the computer <code>shit</code> runs on, then reload.
      </p>
    </section>
  );
}
