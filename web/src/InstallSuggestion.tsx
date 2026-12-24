import { useEffect, useState } from 'react';
import { useLocation } from 'react-router';

import { AFTER_PAIRING, markSuggested, promptInstall, useInstallWay, wasSuggested } from './install';

/** The suggestion on a page a pairing opened, with AFTER_PAIRING. */
export function InstallSuggestionAfterPairing() {
  const state = useLocation().state as Partial<typeof AFTER_PAIRING> | null;
  return state?.suggestInstall ? <InstallSuggestion /> : null;
}

/** Suggests installing the app, once per browser, on a phone's browser tab that can install it.
 * Shown right after pairing, when the owner is setting the app up. */
export function InstallSuggestion() {
  const [before] = useState(wasSuggested);
  const way = useInstallWay();
  const [answered, setAnswered] = useState(false);
  const [steps, setSteps] = useState(false);
  const shown = !before && !answered && way !== null;
  useEffect(() => {
    if (shown) markSuggested();
  }, [shown]);
  if (!shown) return null;

  const close = () => setAnswered(true);
  const install = () => {
    if (way === 'share') return setSteps(true);
    promptInstall();
    close();
  };
  return (
    <div className="install-region">
      <section className="install-suggestion" role="dialog" aria-labelledby="install-title">
        <button type="button" className="install-close" aria-label="Close" onClick={close}>
          ×
        </button>
        <h2 id="install-title">Install S.H.I.T.</h2>
        {steps ? (
          <>
            <p>In Safari, tap Share, then Add to Home Screen.</p>
            <div className="install-actions">
              <button type="button" className="primary" onClick={close}>
                OK
              </button>
            </div>
          </>
        ) : (
          <>
            <p>For a better experience: it opens from its own icon, in a window of its own.</p>
            <div className="install-actions">
              <button type="button" className="primary" onClick={install}>
                Install
              </button>
              <button type="button" className="quiet" onClick={close}>
                Not now
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
