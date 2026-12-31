import { expect, type Page } from '@playwright/test';

import { press } from './comments';

/** Opens the review bar's ⋯ and returns its panel, a sheet on a phone. */
export async function openMore(page: Page, isMobile: boolean) {
  const more = page.getByRole('banner').getByRole('button', { name: 'More' });
  await press(more, isMobile);
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  return page.locator(`[id="${await more.getAttribute('aria-controls')}"]`);
}

/** Closes the review bar's ⋯: a phone's sheet with its Close, a desktop's panel with Escape. */
export async function closeMore(page: Page, isMobile: boolean) {
  if (isMobile) await press(page.getByRole('dialog', { name: 'More' }).getByRole('button', { name: 'Close' }), isMobile);
  else await page.keyboard.press('Escape');
  await expect(page.getByRole('banner').getByRole('button', { name: 'More' })).toHaveAttribute('aria-expanded', 'false');
}

/** The doc's version chip in the review bar. */
export const versionChip = (page: Page) => page.locator('button.version-chip');

/** Opens the version chip's menu, a sheet on a phone, and returns the menu. */
export async function openChip(page: Page, isMobile: boolean) {
  const chip = versionChip(page);
  await press(chip, isMobile);
  await expect(chip).toHaveAttribute('aria-expanded', 'true');
  return page.getByRole('menu', { name: 'Version' });
}

/** Picks the version chip's menu item named name: "All versions", "Show the 2 changes since you last
 * looked", "Changes since your last comment". */
export async function fromChip(page: Page, name: string | RegExp, isMobile: boolean) {
  await press((await openChip(page, isMobile)).getByRole('menuitem', { name }), isMobile);
}

/** The doc's view switch: in the review bar on a desktop, in ⋯ on a phone, which this opens. */
export async function viewSwitch(page: Page, isMobile: boolean) {
  const panel = isMobile ? await openMore(page, isMobile) : page.getByRole('banner');
  return panel.getByRole('group', { name: 'Show the doc' });
}

/** Shows the doc as view, with the view switch wherever it is, leaving ⋯ closed. */
export async function showAs(page: Page, view: 'Rendered' | 'Source', isMobile: boolean) {
  await press((await viewSwitch(page, isMobile)).getByRole('button', { name: view }), isMobile);
  if (isMobile) await closeMore(page, isMobile);
}

/** Share, or Shared, in a desktop's review bar. */
export const shareButton = (page: Page) => page.getByRole('banner').getByRole('button', { name: /^Shared?$/ });

/** Opens the Share dialog, from the review bar on a desktop and from ⋯ on a phone, and returns it. */
export async function openShare(page: Page, isMobile: boolean) {
  if (isMobile) await press((await openMore(page, isMobile)).getByRole('button', { name: 'Share this review' }), isMobile);
  else await shareButton(page).click();
  const dialog = page.getByRole('dialog', { name: 'Share this review' });
  await expect(dialog.getByRole('heading', { name: 'Share this review' })).toBeFocused();
  return dialog;
}
