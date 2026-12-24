import type { Rect } from '../frame/messages';
import { PassageIcon } from './StatusIcon';

// Marks where a passage gone from the doc was, beside its line, rect: what shows there now isn't the passage, so no
// text is marked.
export function LostMark({ rect }: { rect: Rect }) {
  return (
    <span className="lost-mark" style={{ top: rect.top + rect.height / 2 }} aria-hidden="true">
      <PassageIcon state="detached" />
    </span>
  );
}
