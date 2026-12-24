import { BusyText } from '../BusyText';

// Faint lines where the doc will be, with what it waits on.
export function PlaceholderDoc({ children }: { children: string }) {
  return (
    <div className="placeholder-doc">
      <span className="placeholder-bar heading" />
      <span className="placeholder-bar" />
      <span className="placeholder-bar" />
      <span className="placeholder-bar short" />
      <BusyText>{children}</BusyText>
      <span className="placeholder-bar" />
      <span className="placeholder-bar" />
      <span className="placeholder-bar short" />
    </div>
  );
}
