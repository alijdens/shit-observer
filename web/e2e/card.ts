import { expect, type Page } from '@playwright/test';

// Each state of the pair page and of the page a share link opens is drawn in the look and feel's card:
// on paper under the header, the title in the display face, the code in the mono
// one, the steps numbered, within the page's width.
export async function expectCard(page: Page, scheme: 'light' | 'dark', heading: string, { steps = 0, code = false } = {}) {
  const card = page.locator('.pair-card');
  await expect(card.getByRole('heading', { level: 1, name: heading })).toBeVisible();
  if (code) await expect(card.getByLabel('Code')).toHaveText(/^[0-9]{4}$/);
  const look = await card.evaluate((el) => {
    const token = (name: string) => {
      const probe = document.createElement('div');
      probe.style.background = `var(--${name})`;
      document.body.append(probe);
      const colour = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return colour;
    };
    const font = (selector: string) => {
      const e = el.querySelector(selector);
      return e && getComputedStyle(e).fontFamily;
    };
    return {
      paper: token('paper'),
      surface: token('surface'),
      body: getComputedStyle(document.body).backgroundColor,
      card: getComputedStyle(el).backgroundColor,
      title: font('h1'),
      code: font('.code'),
      steps: [...el.querySelectorAll('ol.steps > li')].map((li) => getComputedStyle(li, '::before').content),
      below: el.getBoundingClientRect().top - document.querySelector('header')!.getBoundingClientRect().bottom,
      widths: [document.documentElement.scrollWidth, window.innerWidth],
    };
  });
  expect(look.paper).toBe(scheme === 'light' ? 'rgb(251, 250, 247)' : 'rgb(22, 21, 15)');
  expect(look.body).toBe(look.paper);
  expect(look.card).toBe(look.surface);
  expect(look.below).toBeGreaterThanOrEqual(0);
  expect(look.title).toMatch(/^"?Bricolage Grotesque/);
  if (code) expect(look.code).toMatch(/^"?JetBrains Mono/);
  expect(look.steps).toEqual(Array(steps).fill('counter(step)'));
  expect(look.widths[0]).toBe(look.widths[1]);
}
