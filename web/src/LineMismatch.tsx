// The words for a page that moved to its instance's line and still speaks another (lineMove.ts). Nothing
// the instance sent is in them, its number included, as the pair page shows nothing of an instance it
// isn't paired with but its name.
export const LINE_MISMATCH_TITLE = "This page and shit can't talk";

export function LineMismatchText() {
  return (
    <>
      This page moved to the version <code>shit</code> speaks, and they still don't match. Run <code>shit update</code>{' '}
      on the computer <code>shit</code> runs on, or ask your agent to, then open the link again.
    </>
  );
}

// Shown in place of a review.
export function LineMismatch() {
  return (
    <section role="alert">
      <h2>{LINE_MISMATCH_TITLE}</h2>
      <p>
        <LineMismatchText />
      </p>
    </section>
  );
}
