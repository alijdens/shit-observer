import type { ReactNode } from 'react';

import type { OfflineCause } from './api/connection';

// Each offline cause's words: the title with nothing cached, the short line, what to check, and what the
// page waits for.
export const OFFLINE = {
  'device-offline': {
    title: 'No connection',
    line: 'This device is offline.',
    check: "Check this device's Wi-Fi or mobile data.",
    back: 'this device is back online',
  },
  'server-unreachable': {
    title: 'Server unreachable',
    line: "The server can't be reached.",
    check: "Check this device's connection: if it works, the server may be down.",
    back: 'the server answers',
  },
  'instance-offline': {
    title: 'Instance offline',
    line: (
      <>
        <code>shit</code> on the computer that shared this review can't be reached.
      </>
    ),
    check: (
      <>
        On that computer, check that it's on and online, and that <code>shit</code> runs: <code>shit daemon status</code> says
        so.
      </>
    ),
    back: (
      <>
        <code>shit</code> is back
      </>
    ),
  },
} satisfies Record<OfflineCause, { title: string; line: ReactNode; check: ReactNode; back: ReactNode }>;
