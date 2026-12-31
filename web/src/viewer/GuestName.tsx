// The name a guest comments under, changed from the review bar's ⋯, or
// given there first, on a browser that kept none.
import { useId, useRef, useState, type FormEvent } from 'react';

import { nameProblem } from '../guestName';
import { Modal } from './Modal';
import type { GuestNaming } from './reviewInputs';

export function NameItem({ naming, onOpen }: { naming: GuestNaming; onOpen: () => void }) {
  const now = useId();
  const [name] = useState(() => naming.name());
  const does = name === undefined ? 'Add your name' : 'Change your name';
  return (
    <button type="button" className="overflow-item menu-item" aria-haspopup="dialog" aria-describedby={now} aria-label={does} onClick={onOpen}>
      <span>
        <strong>{does}</strong>
        <span id={now} className="share-muted">
          {name === undefined ? 'Your comments need one' : `You comment as ${name}`}
        </span>
      </span>
      <span aria-hidden="true">›</span>
    </button>
  );
}

// onKept is given the name as it was kept.
export function NameDialog({ naming, onKept, onClose }: { naming: GuestNaming; onKept: (name: string) => void; onClose: () => void }) {
  const [name, setName] = useState(() => naming.name() ?? '');
  const [problem, setProblem] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const typed = name.trim();
    const wrong = nameProblem(typed);
    setProblem(wrong);
    if (wrong !== undefined) return input.current!.focus();
    naming.keep(typed);
    onKept(typed);
    onClose();
  };
  return (
    <Modal
      title="Your name"
      onClose={onClose}
      footer={
        <div className="share-actions">
          <button type="submit" form={`${id}form`} className="comment">
            Save name
          </button>
        </div>
      }
    >
      <form id={`${id}form`} className="guest-name" noValidate onSubmit={submit}>
        <label htmlFor={`${id}name`}>Name on your comments</label>
        <input
          ref={input}
          id={`${id}name`}
          type="text"
          autoComplete="name"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setProblem(undefined);
          }}
          aria-invalid={problem !== undefined}
          aria-describedby={problem === undefined ? `${id}hint` : `${id}problem ${id}hint`}
        />
        <p id={`${id}problem`} role="alert" className="guest-name-problem">
          {problem}
        </p>
        <p id={`${id}hint`} className="share-muted">
          Everyone in this review sees it. Comments you already sent keep the name they came with.
        </p>
      </form>
    </Modal>
  );
}
