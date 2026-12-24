import type { Ref } from 'react';

// Over the end of a text that goes on (useMoreBelow), outside the element faded at its cut so it stays
// readable. The text is all there for a screen reader.
export function MoreLabel({ ref }: { ref?: Ref<HTMLSpanElement> }) {
  return (
    <span ref={ref} className="more-label" aria-hidden="true">
      …more
    </span>
  );
}
