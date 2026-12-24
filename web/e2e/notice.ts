import type { Locator } from '@playwright/test';

// What expands a notice in the review bar's slot: its Details, or on a phone the line itself, a button
// with its expanded state.
export const expander = (n: Locator, isMobile: boolean) =>
  isMobile ? n.locator('.notice-row > button[aria-expanded]') : n.getByRole('button', { name: 'Details' });
