import { describe, expect, it } from 'vitest';

import { editsToTell } from './tellAgent';

const open = { takesEdits: true, ended: false, staysOpen: true };
const untold = (count: number) => ({ count, told: false });

describe('editsToTell', () => {
  it.each([
    ['no edits', open, undefined, 0],
    ['edits the agent hasn’t picked up', { ...open, unreadEdits: untold(2) }, undefined, 2],
    ['edits the owner told it about', { ...open, unreadEdits: { count: 2, told: true } }, undefined, 0],
    ['no agent connected, on a review that stays open', { ...open, ended: true, unreadEdits: untold(1) }, undefined, 1],
    ['a review ended read-only', { ...open, ended: true, staysOpen: false, unreadEdits: untold(1) }, undefined, 0],
    ['an instance that takes no edits', { ...open, takesEdits: false, unreadEdits: untold(1) }, undefined, 0],
    ['edits just told, before the review says so', { ...open, unreadEdits: untold(2) }, 2, 0],
    ['an edit saved since those just told', { ...open, unreadEdits: untold(3) }, 2, 3],
  ])('%s', (_, review, asked, edits) => {
    expect(editsToTell(review, asked)).toBe(edits);
  });
});
