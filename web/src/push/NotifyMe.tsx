// The "Notify me" switch in the review bar's ⋯.
// Where notifications can't work it stays off, and says why under it.
import { useId } from 'react';

import type { NotifyState } from './notifications';

interface NotifyMeProps {
  state: NotifyState;
  turnOn: () => void;
  turnOff: () => void;
}

export function NotifyMe({ state, turnOn, turnOff }: NotifyMeProps) {
  const id = useId();
  const reason = state.kind === 'unavailable' ? state.why : state.kind === 'off' ? state.failed : undefined;
  const checked = state.kind === 'on' || (state.kind === 'busy' && state.on);
  const ready = state.kind === 'on' || state.kind === 'off';
  const onClick = () => {
    if (state.kind === 'on') turnOff();
    else if (state.kind === 'off') turnOn();
  };
  return (
    <span className="notify-me">
      <button type="button" role="switch" className="notify-switch" aria-checked={checked} aria-disabled={!ready || undefined} aria-describedby={reason ? id : undefined} onClick={onClick}>
        <span className="track" aria-hidden="true" />
        Notify me
      </button>
      {reason && (
        <span id={id} role="status" className="notify-why">
          {reason}
        </span>
      )}
    </span>
  );
}
