import { useEffect, useState } from 'react';

import { PROTOCOL_VERSION } from './channel/session';
import { Notice } from './Notice';
import { relayLine } from './relayLine';

let asked: Promise<number | undefined> | undefined;
const askOnce = () => (asked ??= relayLine());

/** Says this shit needs updating when the app is served for an older line than the relay's latest:
 * across the top of the page, or, inSlot, as a notice under the
 * review bar. It only tells: the owner decides when to update. */
export function OlderLine({ latest = askOnce, inSlot }: { latest?: () => Promise<number | undefined>; inSlot?: boolean }) {
  const [older, setOlder] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void latest().then((line) => {
      if (!cancelled && line !== undefined && line > PROTOCOL_VERSION) setOlder(true);
    });
    return () => {
      cancelled = true;
    };
  }, [latest]);
  if (!older) return null;
  const how = (
    <>
      run <code>shit update</code> on the computer it runs on, or ask your agent to.
    </>
  );
  if (inSlot) {
    return (
      <Notice label="shit needs updating" warning details={<p>To update it, {how}</p>}>
        This <code>shit</code> needs updating.
      </Notice>
    );
  }
  return (
    <section role="status" className="older-line">
      <p>
        This <code>shit</code> needs updating: {how}
      </p>
    </section>
  );
}
