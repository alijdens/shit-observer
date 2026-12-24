import { blockAt } from '../editor/blockAt';
import type { FrameBlock, FrameGap } from '../frame/messages';
import { PlusIcon, StatusIcon } from './StatusIcon';
import { samePlace, type Place, type useMarginButtons } from './useMarginButtons';

// On a desktop, the button in the page's margin beside the doc: a pencil by the block under the mouse, which
// opens it for editing, or a "+" by the gap under it or with the focus, which adds new text there.
// The page draws them from where the frame says the
// block or gap is: the frame has no margin, and the doc's layout doesn't change.
export function MarginButtons({
  margin: { mouse, beside, focused, shown, onBeside, onLeave },
  source,
  onEdit,
  onAdd,
}: {
  margin: ReturnType<typeof useMarginButtons>;
  source: string;
  onEdit: (offset: number) => void;
  onAdd: (offset: number) => void;
}) {
  // The mouse's place keeps its stretch of the margin while the focus's has the button, so a move there takes the
  // button back. The one shown goes last, over the other where they overlap.
  const places = [mouse, shown].filter((p, i, all): p is Place => !!p && !(i === 0 && samePlace(p, all[1])));
  return places.map((place) => {
    const { top, height } = place.block ? place.block.rect : { top: place.gap.top, height: place.gap.bottom - place.gap.top };
    // As tall as the block or gap, so the pencil stays at hand down a long one, and the mouse stays beside it.
    return (
      <div
        key={place.block ? 'block' : place.gap.offset}
        className="edit-margin"
        data-beside={(beside && samePlace(place, mouse)) || undefined}
        style={{ top, height }}
        onPointerMove={() => onBeside(place)}
        onPointerLeave={onLeave}
      >
        {place !== shown ? null : place.block ? (
          <Pencil source={source} block={place.block} onOpen={onEdit} />
        ) : (
          <AddButton gap={place.gap} focused={samePlace(place, focused)} onAdd={onAdd} />
        )}
      </div>
    );
  });
}

function Pencil({ source, block: { offset }, onOpen }: { source: string; block: FrameBlock; onOpen: (offset: number) => void }) {
  const at = blockAt(source, offset);
  if (!('kind' in at)) return null;
  const label = `Edit ${at.kind}`;
  return (
    <button type="button" className="margin-button edit-pencil" aria-label={label} title={`${label} (or click in it and press E)`} onClick={() => onOpen(offset)}>
      <StatusIcon state="draft" />
    </button>
  );
}

// For the mouse alone: the keyboard and assistive technology have the frame's button for the gap
// (frame/addHere.ts), which keeps the focus as this one is pressed.
function AddButton({ gap, focused, onAdd }: { gap: FrameGap; focused: boolean; onAdd: (offset: number) => void }) {
  return (
    <button
      type="button"
      className="margin-button add-button"
      data-focused={focused || undefined}
      tabIndex={-1}
      aria-hidden="true"
      title="Add here"
      style={{ top: gap.middle - gap.top }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onAdd(gap.offset)}
    >
      <PlusIcon />
    </button>
  );
}
