// Whether the editor shows the rendered draft under its field,
// which the browser remembers for every review.
import { useState } from 'react';

const KEY = 'shit.edit-preview';

function stored(): boolean {
  try {
    return localStorage.getItem(KEY) !== null;
  } catch {
    return false;
  }
}

export function useEditPreview(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(stored);
  return [
    on,
    (next) => {
      try {
        if (next) localStorage.setItem(KEY, 'on');
        else localStorage.removeItem(KEY);
      } catch {
        // The choice then lasts as long as the page.
      }
      setOn(next);
    },
  ];
}
