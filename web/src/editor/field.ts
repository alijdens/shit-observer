// What the doc's frame shows of the editor's state: the block open in a
// text field, where it is in the version shown, and what its strip says. The page passes it to DocFrame.
import type { EditConflict, EditState } from '../frame/messages';
import type { BlockKind, SourceRange } from './blockAt';
import type { EditorState } from './editor';

export interface ShownField {
  // Tells the field from the one before it, which it may take the place of at once.
  key?: number;
  // In the version the page shows.
  range: SourceRange;
  text: string;
  block?: BlockKind;
  draft: string;
  state: EditState;
  // Why the save was refused, as the page words it.
  reason?: string;
  // A conflict refused to settle by hand, which the field shows around the owner's text.
  conflict?: EditConflict;
  // The page opened it, not the owner: it doesn't take the keyboard.
  unfocused?: boolean;
  // Edited as the doc reads, not as its source, with no preview.
  rendered?: boolean;
  // New text after a list item: the new item's marker.
  marker?: string;
}

// None while no field is open, or while a conflict is settled outside it. A saved field shows as saving:
// its save is done, but it stays until the version it made shows.
export function fieldOf(state: EditorState): ShownField | undefined {
  switch (state.kind) {
    case 'editing':
    case 'saving':
    case 'saved':
    case 'refused': {
      // Saving as new text is all a removed passage's field offers, whatever a save before said.
      const removed = (state.kind === 'editing' || state.kind === 'refused') && state.removed;
      const shown: ShownField = {
        range: state.now.range,
        text: state.now.text,
        draft: state.draft,
        state: removed ? 'removed' : state.kind === 'editing' ? 'editing' : state.kind === 'refused' ? 'refused' : 'saving',
      };
      if (state.block) shown.block = state.block;
      if (state.around?.marker !== undefined) shown.marker = state.around.marker;
      if (state.kind === 'refused' && !removed) shown.reason = state.reason;
      return shown;
    }
    default:
      return undefined;
  }
}
