// The "Let Claude merge conflicts" switch in the review bar's ⋯. The
// setting is the owner's and lives in shit's config file, so it's read when ⋯ opens and a change is the
// instance's to accept.
import { useEffect, useId, useState } from 'react';

import { theAgent } from '../agentName';
import { AGENT_MERGES_CONFLICTS, type BrowserSettings } from '../api/settings';
import { useAgentName } from './agentNameContext';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function MergeSetting({ settings }: { settings: BrowserSettings }) {
  const agent = theAgent(useAgentName());
  const id = useId();
  // Unset while it's being read, or after it couldn't be.
  const [value, setValue] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    settings.get().then(
      (all) => {
        if (cancelled) return;
        const found = all.find((s) => s.name === AGENT_MERGES_CONFLICTS)?.value;
        if (typeof found !== 'boolean') setFailure('shit has no such setting');
        else setValue(found);
      },
      (err: unknown) => {
        if (!cancelled) setFailure(message(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [settings]);

  const flip = () => {
    if (saving) return;
    const next = !value;
    setValue(next);
    setSaving(true);
    setFailure(undefined);
    settings.set(AGENT_MERGES_CONFLICTS, next).then(
      () => setSaving(false),
      (err: unknown) => {
        setValue(!next);
        setSaving(false);
        setFailure(`Couldn't change it: ${message(err)}`);
      },
    );
  };

  return (
    <span className="notify-me">
      {/* No switch without a value: one shown off would say the agent doesn't merge, while it may. */}
      {value === undefined ? (
        <span className="merge-label">Let {agent} merge conflicts</span>
      ) : (
        <button type="button" role="switch" className="notify-switch" aria-checked={value} aria-disabled={saving || undefined} aria-describedby={failure ? `${id}-why ${id}-fail` : `${id}-why`} onClick={flip}>
          <span className="track" aria-hidden="true" />
          Let {agent} merge conflicts
        </button>
      )}
      <span id={`${id}-why`} className="notify-why">
        When your edit and {agent}’s change touch the same words, {agent} merges them, or asks you when it can’t tell.
      </span>
      {failure && (
        <span id={`${id}-fail`} role="status" className="notify-why">
          {failure}
        </span>
      )}
    </span>
  );
}
