import { useId, useLayoutEffect, useRef, type SyntheticEvent } from 'react';

// Opening another block over an edit with unsaved changes asks what to do with them first.
// Escape, Back on a phone, or a press outside it dismisses it.
export function UnsavedEdit({
  saving,
  onContinue,
  onDiscard,
  onAccept,
  onDismiss,
}: {
  // Accept was pressed, and its save is under way.
  saving: boolean;
  onContinue: () => void;
  onDiscard: () => void;
  onAccept: () => void;
  onDismiss: () => void;
}) {
  const title = useId();
  const text = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const d = dialog.current!;
    d.showModal();
    // Closed before it goes, which gives the focus back to what had it.
    return () => d.close();
  }, []);
  // The page's shortcuts and its clicks outside a card aren't this dialog's.
  const own = (e: SyntheticEvent) => e.stopPropagation();
  return (
    <dialog
      ref={dialog}
      className="unsaved-edit"
      aria-labelledby={title}
      aria-describedby={text}
      onKeyDown={own}
      onCancel={(e) => {
        e.preventDefault();
        onDismiss();
      }}
      onClick={(e) => {
        own(e);
        // The dialog's own box is its backdrop: what it shows fills it.
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <div className="unsaved-edit-body">
        <h2 id={title}>Your edit has unsaved changes</h2>
        <p id={text}>Continue it, or discard or accept its changes to open the other block. Accept saves them.</p>
        <div className="unsaved-edit-actions">
          <button type="button" onClick={onContinue} disabled={saving}>
            Continue
          </button>
          <button type="button" onClick={onDiscard} disabled={saving}>
            Discard
          </button>
          <button type="button" className="comment" onClick={onAccept} disabled={saving}>
            {saving ? 'Saving…' : 'Accept'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
