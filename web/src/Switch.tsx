import { useId, type MouseEvent, type ReactNode } from 'react';

interface Option<T extends string> {
  value: T;
  content: ReactNode;
  /** A radio's accessible name; a button's is its content. */
  name?: string;
}

interface SwitchProps<T extends string> {
  options: Option<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Native radios in a radio group, rather than pressed buttons in a group. */
  radio?: boolean;
  /** The group's name, or labelledBy: the element naming it. */
  label?: string;
  labelledBy?: string;
  /** On each button. */
  onMouseDown?: (e: MouseEvent) => void;
}

/** The control for every pick-one choice. */
export function Switch<T extends string>({ options, value, onChange, radio, label, labelledBy, onMouseDown }: SwitchProps<T>) {
  const id = useId();
  return (
    <span role={radio ? 'radiogroup' : 'group'} aria-label={label} aria-labelledby={labelledBy} className="switch">
      {options.map((o) =>
        radio ? (
          <label key={o.value}>
            <input type="radio" name={id} aria-label={o.name} checked={o.value === value} onChange={() => onChange(o.value)} />
            {o.content}
          </label>
        ) : (
          <button key={o.value} type="button" aria-pressed={o.value === value} onMouseDown={onMouseDown} onClick={() => onChange(o.value)}>
            {o.content}
          </button>
        ),
      )}
    </span>
  );
}
