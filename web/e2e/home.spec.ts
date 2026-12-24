import { expect, test, type Locator, type Page } from '@playwright/test';

import { LINE } from './line';

// The home page's terminal (HomeDemo.tsx), played on the page's clock, which moves only as a test runs it on.

const LABEL = 'An agent is asked to share the plan via shit, prints a link, and the link is clicked';

async function openHome(page: Page) {
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await page.goto(`${LINE}/`);
  await expect(terminal(page)).toBeVisible();
}

const terminal = (page: Page) => page.getByRole('img', { name: LABEL });
const link = (page: Page) => page.locator('.home-demo-link');
// The idle line, laid out from the start and shown once typed; typed in full once nothing in it is hidden.
const joke = (page: Page) => page.locator('.home-demo-line', { hasText: 'go shit some specs!' });
const box = async (l: Locator) => (await l.boundingBox())!;

test('the home page shows what to ask an agent, and the terminal acting it out', async ({ page }) => {
  await openHome(page);
  const main = page.getByRole('main');
  await expect(main.getByText('Ask your agent to share a doc', { exact: true })).toBeVisible();
  await expect(main.getByText('When it writes a plan, spec or ADR, ask it to share it with shit.')).toBeVisible();
  await expect(main.getByText('Open a review link your agent shared to see its doc here.')).toBeVisible();
  await expect(page.getByRole('heading')).toHaveCount(1);
});

test('the link is clicked by a pointer on a desktop, and by a tap on a phone', async ({ page, isMobile }) => {
  await openHome(page);
  await page.clock.runFor(4800);
  await expect(link(page)).toBeVisible();

  if (isMobile) {
    await page.clock.runFor(5800 - 4800);
    const [mark, target] = [page.locator('.home-demo-mark'), await box(link(page))];
    await expect(mark).toBeVisible();
    await expect(page.locator('.home-demo-pointer')).toHaveCount(0);
    // A finger's size; its box scales as it lands.
    expect(await mark.evaluate((e) => getComputedStyle(e).width)).toBe('44px');
    const m = await box(mark);
    const [x, y] = [m.x + m.width / 2, m.y + m.height / 2];
    expect(x).toBeGreaterThan(target.x);
    expect(x).toBeLessThan(target.x + target.width);
    expect(y).toBeGreaterThan(target.y);
    expect(y).toBeLessThan(target.y + target.height);
  } else {
    await page.clock.runFor(6100 - 4800);
    const pointer = page.locator('.home-demo-pointer');
    await expect(pointer).toBeVisible();
    await expect(page.locator('.home-demo-mark')).toHaveCount(0);
    const target = await box(link(page));
    // Once it has glided there, its tip is on the link.
    await expect
      .poll(async () => {
        const p = await box(pointer);
        return p.x > target.x && p.x < target.x + target.width && p.y > target.y && p.y < target.y + target.height;
      })
      .toBe(true);
  }
  await expect(link(page)).not.toHaveClass(/\bclicked\b/);
  // On to the press, at 6.2s.
  await page.clock.runFor(isMobile ? 400 : 100);
  await expect(link(page)).toHaveClass(/\bclicked\b/);
});

test.describe('in the light scheme', () => {
  test.use({ colorScheme: 'light' });

  test('the terminal has its ink outline and hard shadow', async ({ page }) => {
    await openHome(page);
    const style = await terminal(page).evaluate((e) => {
      const s = getComputedStyle(e);
      const ink = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim();
      const probe = document.createElement('span');
      probe.style.color = ink;
      document.body.append(probe);
      const inkRGB = getComputedStyle(probe).color;
      probe.remove();
      return { width: s.borderTopWidth, color: s.borderTopColor, shadow: s.boxShadow, ink: inkRGB };
    });
    // Chrome draws a 1.5px border whole device pixels wide.
    expect(parseFloat(style.width)).toBeGreaterThanOrEqual(1);
    expect(style.color).toBe(style.ink);
    expect(style.shadow).toBe(`${style.ink} 0px 3px 0px 0px`);
  });
});

test('the terminal’s height never changes, at the default text size and the largest', async ({ page, viewport }) => {
  await openHome(page);
  for (const size of ['default', 'largest']) {
    if (size !== 'default') {
      await page.evaluate((s) => localStorage.setItem('shit.text-size', s), size);
      await page.reload();
      await expect(terminal(page)).toBeVisible();
    }
    const heights: number[] = [];
    const measure = async () => {
      heights.push((await box(terminal(page))).height);
      const widths = await page.evaluate(() => [window.innerWidth, document.documentElement.scrollWidth]);
      expect(widths).toEqual([viewport!.width, viewport!.width]);
    };
    await measure();
    await page.clock.runFor(4800);
    await expect(link(page)).toBeVisible();
    await measure();
    // Past the minute, the round that clicks types the idle line and stays.
    await page.clock.runFor(70_000 - 4800);
    await expect(joke(page)).toBeVisible();
    await expect(joke(page).locator('.unshown')).toHaveCount(0);
    await measure();
    expect(heights, size).toEqual([heights[0], heights[0], heights[0]]);
  }
});

test('with reduced motion the terminal holds the clicked link still', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openHome(page);
  await expect(link(page)).toBeVisible();
  await expect(link(page)).toHaveClass(/\bclicked\b/);
  await page.clock.runFor(70_000);
  await expect(link(page)).toHaveClass(/\bclicked\b/);
  await expect(page.locator('.home-demo-pointer, .home-demo-mark')).toHaveCount(0);
  await expect(joke(page)).toBeHidden();
});
