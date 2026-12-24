import type { ReactNode } from 'react';

/** Says a feature needs a newer shit, where the instance answered its method as one it doesn't have
 * (lacksMethod). It only tells: the owner decides when
 * to update. */
export function NeedsNewerShit({ feature }: { feature: ReactNode }) {
  return (
    <p role="status" className="notice">
      {feature} needs a newer <code>shit</code>: run <code>shit update</code> on the computer it runs on, or ask your agent
      to.
    </p>
  );
}
