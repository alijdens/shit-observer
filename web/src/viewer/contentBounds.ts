// The open review's bounds on what the owner sends, from its snapshot, so the viewer says a text is too
// long before sending it; it holds no value of its own.
import { createContext, useContext } from 'react';

import type { ContentBounds } from '../api/reviews';

export const ContentBoundsContext = createContext<ContentBounds | undefined>(undefined);

export const useContentBounds = (): ContentBounds | undefined => useContext(ContentBoundsContext);

// How many characters text has left under bound, negative past it; undefined without a bound.
export function charactersLeft(text: string, bound: number | undefined): number | undefined {
  return bound ? bound - text.length : undefined;
}

export const pastBound = (text: string, bound: number | undefined): boolean => !!bound && text.length > bound;
