import { useSyncExternalStore } from 'react';

import { onBreakpoints, under } from '../breakpoints';

// Wide enough for the threads column beside the doc; narrower screens get sheets.
export const wide = () => !under(60);

export function useWide(): boolean {
  return useSyncExternalStore(onBreakpoints, wide);
}
