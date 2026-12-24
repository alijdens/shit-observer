import { expect, test, type FrameLocator, type Locator, type Page } from '@playwright/test';

import { bundle, loadBundle } from './bundle';
import type {} from './frame-page';
import { LINE } from './line';

// The controls of a doc's diagrams and tables, which the frame draws: zoom, pan, source, height limit
// and full screen, on the desktop and the phone profile.

let code: string;

test.beforeAll(async () => {
  code = await bundle('frame-page.tsx');
});

type Show = Window['docFrame']['show'];

// Opens a page showing the doc, once its diagrams are drawn. The first diagram of a page loads Mermaid
// and draws cold, which a loaded machine stretches past the 5 s an assertion waits for: the frame's report
// that it drew them is the event waited on, which only the test's timeout bounds.
async function show(page: Page, source: string, highlights: Parameters<Show>[1] = [], changes: Parameters<Show>[2] = []): Promise<FrameLocator> {
  await loadBundle(page, code);
  await page.evaluate(([s, h, c]) => window.docFrame.show(s, h, c), [source, highlights, changes] as const);
  await page.evaluate(() => window.docFrame.firstDrawn());
  return page.frameLocator('iframe.doc-frame');
}

const reported = (page: Page) => page.evaluate(() => window.docFrame.reported());
const lastPosition = async (page: Page, id: string) => (await reported(page)).positions.at(-1)?.find((p) => p.id === id)?.rects[0];

const diagramSource = '```mermaid\ngraph LR; Alpha-->Beta-->Gamma\n```';
const wideDiagramSource = `\`\`\`mermaid\ngraph LR; ${Array.from({ length: 12 }, (_, i) => `Step${i + 1}`).join('-->')}\n\`\`\``;
const diagramDoc = `# Doc\n\n${'Filler text. '.repeat(30)}\n\n${diagramSource}\n\nAfter.\n`;

const header = `| Name | ${Array.from({ length: 7 }, (_, i) => `Column ${i + 1}`).join(' | ')} |`;
const rows = Array.from({ length: 14 }, (_, r) => `| row ${r + 1} | ${Array.from({ length: 7 }, (_, c) => `value_${r + 1}_${c + 1}_that_does_not_wrap`).join(' | ')} |`);
const bigTable = [header, `|${'---|'.repeat(8)}`, ...rows].join('\n');
const tableDoc = `# Doc\n\n${bigTable}\n\nBetween.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n`;

async function drawn(doc: FrameLocator) {
  const diagram = doc.locator('.mermaid-block');
  await expect(diagram.locator('.mermaid-diagram svg')).toBeVisible();
  return diagram;
}

// How much taller the frame is than its doc: 0 once the viewer has taken in the doc's latest height.
const overDoc = async (page: Page, doc: FrameLocator) =>
  (await page.locator('iframe.doc-frame').evaluate((f) => f.getBoundingClientRect().height)) -
  (await doc.locator('body').evaluate((b) => Math.ceil(b.getBoundingClientRect().height)));

const svgWidth = (doc: FrameLocator) => doc.locator('.mermaid-diagram svg').evaluate((s) => s.getBoundingClientRect().width);

test('a diagram zooms within its box, by its buttons, fit to width and Ctrl + scroll, and pans by dragging', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the phone zooms by pinching: the next test');
  const doc = await show(page, diagramDoc);
  const diagram = await drawn(doc);
  const view = diagram.locator('.diagram-view');
  const boxHeight = await view.evaluate((v) => v.getBoundingClientRect().height);
  await expect(diagram.locator('.zoom-level')).toHaveText('100%');
  const natural = await svgWidth(doc);

  await diagram.getByRole('button', { name: 'Zoom in' }).click();
  await expect(diagram.locator('.zoom-level')).toHaveText('125%');
  expect(await svgWidth(doc)).toBeCloseTo(natural * 1.25, 0);
  await diagram.getByRole('button', { name: 'Zoom out' }).click();
  await expect(diagram.locator('.zoom-level')).toHaveText('100%');

  await diagram.getByRole('button', { name: 'Fit to width' }).click();
  const viewWidth = await view.evaluate((v) => v.clientWidth);
  expect(await svgWidth(doc)).toBeCloseTo(viewWidth, 0);

  // Ctrl + scroll up zooms in, around the pointer, and the page doesn't zoom or scroll.
  const box = (await view.boundingBox())!;
  const pointer = { x: box.x + box.width / 3, y: box.y + box.height / 3 };
  const svg = diagram.locator('.mermaid-diagram svg');
  const fitted = (await svg.boundingBox())!;
  const under = { x: (pointer.x - fitted.x) / fitted.width, y: (pointer.y - fitted.y) / fitted.height };
  const scrollY = await page.evaluate(() => window.scrollY);
  await page.mouse.move(pointer.x, pointer.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -400);
  await page.keyboard.up('Control');
  await expect.poll(() => svgWidth(doc)).toBeGreaterThan(viewWidth * 1.5);
  expect(await view.evaluate((v) => v.getBoundingClientRect().height)).toBeCloseTo(boxHeight, 0);
  const zoomed = (await svg.boundingBox())!;
  expect(Math.abs(zoomed.x + under.x * zoomed.width - pointer.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(zoomed.y + under.y * zoomed.height - pointer.y)).toBeLessThanOrEqual(2);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);

  // Zoomed in past its box, dragging pans it rather than selecting.
  const before = await view.evaluate((v) => [v.scrollLeft, v.scrollTop]);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 60, box.y + box.height / 2 - 20, { steps: 5 });
  await page.mouse.up();
  const after = await view.evaluate((v) => [v.scrollLeft, v.scrollTop]);
  expect(after[0] - before[0]).toBeCloseTo(60, 0);
  expect(after[1] - before[1]).toBeCloseTo(20, 0);
  expect((await reported(page)).selections.filter(Boolean)).toEqual([]);

  // A double click selects it, whole.
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe(diagramSource);
});

// The reader's default text size is the frame's root font size, which the test sets. A sequence diagram
// takes its text sizes from no Mermaid setting, a flowchart from the theme's.
test('a diagram’s text follows the root’s font size as the doc’s does, a removed diagram’s too', async ({ page }) => {
  const version = (extra: string) => {
    const source = `# Doc\n\n${diagramSource}\n\nAfter.\n${extra}`;
    const removed = '```mermaid\nsequenceDiagram\n  Alice->>Bob: Hello there\n```\n\n';
    return { source, changes: [{ id: 'change-0', start: source.indexOf('After.'), end: source.indexOf('After.'), removed }] };
  };
  const first = version('');
  const doc = await show(page, first.source, [], first.changes);
  const svgs = doc.locator('.mermaid-diagram svg');
  // The width of each diagram and of its first label, as shown.
  const sizes = () => svgs.evaluateAll((all) => all.flatMap((s) => [s, s.querySelector('.nodeLabel, text.messageText')!]).map((e) => e.getBoundingClientRect().width));
  await expect(svgs).toHaveCount(2);
  await expect(doc.locator('.shit-removed .mermaid-diagram svg')).toBeVisible();
  const usual = await sizes();
  expect(Math.min(...usual)).toBeGreaterThan(0);

  await doc.locator('html').evaluate((h) => {
    h.style.fontSize = '20px';
  });
  await page.evaluate(({ source, changes }) => window.docFrame.show(source, [], changes), version('\nMore.\n'));
  await expect(doc.getByText('More.')).toBeVisible();
  await expect.poll(async () => ((await svgs.count()) === 2 ? (await sizes()).map((n, i) => n / usual[i]) : [])).toEqual(usual.map(() => expect.closeTo(1.25, 1)));
  await expect(doc.locator('.zoom-level')).toHaveText('100%');
});

// Chosen while the doc shows, so nothing is drawn again: the frame sizes what it drew.
test('a text size chosen on the device resizes the doc’s text and the diagrams already drawn, at the zoom they had, and reports where highlights are now', async ({
  page,
  isMobile,
}) => {
  const source = `# Doc\n\n${diagramSource}\n\nAfter the diagram.\n`;
  const at = source.indexOf('After');
  const removed = '```mermaid\nsequenceDiagram\n  Alice->>Bob: Hello there\n```\n\n';
  const doc = await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', start: at, end: at + 5 }], [{ id: 'change-0', start: at, end: at, removed }]);
  const svgs = doc.locator('.mermaid-diagram svg');
  await expect(svgs).toHaveCount(2);
  await expect(doc.locator('.shit-removed .mermaid-diagram svg')).toBeVisible();
  const diagram = doc.locator('.mermaid-block').first();
  // A phone's zoom buttons are in full screen: there the diagram stays at the zoom it's drawn at.
  if (!isMobile) await diagram.getByRole('button', { name: 'Zoom in' }).click();
  const zoom = isMobile ? '100%' : '125%';
  await expect(diagram.locator('.zoom-level')).toHaveText(zoom);

  // The text's size, each diagram's width and the first diagram's box's height.
  const sizes = async () => [
    await doc.getByText('After the diagram.').evaluate((p) => parseFloat(getComputedStyle(p).fontSize)),
    ...(await svgs.evaluateAll((all) => all.map((s) => s.getBoundingClientRect().width))),
    await diagram.locator('.diagram-view').evaluate((v) => v.getBoundingClientRect().height),
  ];
  const usual = await sizes();
  expect(Math.min(...usual)).toBeGreaterThan(0);
  const grown = async () => (await sizes()).map((n, i) => n / usual[i]);
  const highlight = async () => (await lastPosition(page, 't1'))?.top ?? 0;
  const top = await highlight();

  await page.evaluate(() => window.docFrame.textSize('largest'));
  await expect.poll(grown).toEqual(usual.map(() => expect.closeTo(1.25, 1)));
  await expect(diagram.locator('.zoom-level')).toHaveText(zoom);
  // Everything above the highlight grew, so it is lower.
  await expect.poll(async () => (await highlight()) / top).toBeGreaterThan(1.1);

  await page.evaluate(() => window.docFrame.textSize('default'));
  await expect.poll(grown).toEqual(usual.map(() => expect.closeTo(1, 1)));
  await expect.poll(highlight).toBeCloseTo(top, 0);
});

test('on a phone a diagram zooms by pinching within the doc, and its zoom buttons are in full screen', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'pinching is the phone’s');
  const doc = await show(page, diagramDoc);
  const diagram = await drawn(doc);
  await expect(diagram.getByRole('button', { name: 'Zoom in' })).toBeHidden();
  await expect(diagram.getByRole('button', { name: 'Full screen' })).toBeVisible();

  // Playwright has no pinch: CDP touch events on the page, two fingers spreading apart.
  const box = (await diagram.locator('.diagram-view').boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', spread: number) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [
        { x: x - spread, y, id: 0 },
        { x: x + spread, y, id: 1 },
      ],
    });
  await touch('touchStart', 20);
  for (const s of [30, 40, 50, 60]) await touch('touchMove', s);
  await touch('touchEnd', 0);
  await expect(diagram.locator('.zoom-level')).toHaveText('300%');

  await diagram.getByRole('button', { name: 'Full screen' }).click();
  for (const name of ['Zoom out', 'Zoom in', 'Fit to width', 'Close full screen']) {
    await expect(diagram.getByRole('button', { name })).toBeVisible();
  }
});

test('a diagram shows its code as text in Source mode, where a selection is its exact range; drawn, it takes the block whole', async ({ page }) => {
  const doc = await show(page, diagramDoc);
  const diagram = await drawn(doc);
  const frame = page.frames().find((f) => f.url().endsWith('/frame.html'))!;
  // Selects the first 3 characters of the first text holding "Alpha" under selector.
  const select = (selector: string) =>
    frame.evaluate((sel) => {
      const walker = document.createTreeWalker(document.querySelector(sel)!, NodeFilter.SHOW_TEXT);
      let t = walker.nextNode() as Text;
      while (!t.data.includes('Alpha')) t = walker.nextNode() as Text;
      const at = t.data.indexOf('Alpha');
      document.getSelection()!.setBaseAndExtent(t, at, t, at + 3);
    }, selector);
  const quote = async () => (await reported(page)).selections.at(-1)?.quote;

  // Zoomed in, a selection in the drawn diagram takes it whole.
  await diagram.getByRole('button', { name: 'Full screen' }).click();
  await diagram.getByRole('button', { name: 'Zoom in' }).click();
  await select('.mermaid-diagram svg');
  await expect.poll(quote).toBe(diagramSource);

  await diagram.getByRole('button', { name: 'Source' }).click();
  await expect(diagram.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
  await expect(diagram.locator('.mermaid-diagram')).toBeHidden();
  await expect(diagram.locator('pre')).toHaveText('graph LR; Alpha-->Beta-->Gamma\n');
  await diagram.getByRole('button', { name: 'Close full screen' }).click();
  await select('.mermaid-block > pre');
  await expect.poll(quote).toBe('Alp');

  await diagram.getByRole('button', { name: 'Rendered' }).click();
  await expect(diagram.locator('.mermaid-diagram svg')).toBeVisible();
  await expect(diagram.locator('pre')).toBeHidden();
});

test('a large table scrolls both ways within a limited height, its header row and first column in place', async ({ page }) => {
  const doc = await show(page, tableDoc);
  const [big, small] = [doc.locator('.table-block').first(), doc.locator('.table-block').nth(1)];
  const view = big.locator('.table-view');
  await expect(big.getByRole('toolbar')).toContainText('14 rows · 8 columns');
  await expect(small.getByRole('toolbar')).toBeHidden();
  await expect(small.locator('.table-note')).toBeHidden();

  expect(await view.evaluate((v) => v.getBoundingClientRect().height)).toBeLessThanOrEqual(320);
  await expect(big.locator('.table-note')).toBeVisible();

  const corner = big.locator('thead th').first();
  const headerCell = big.locator('thead th').nth(3);
  const firstCell = big.locator('tbody tr').nth(5).locator('td').first();
  const [cornerBefore, headerBefore, firstBefore] = await Promise.all([corner.boundingBox(), headerCell.boundingBox(), firstCell.boundingBox()]);
  await view.evaluate((v) => v.scrollTo(200, 150));
  expect(await view.evaluate((v) => [v.scrollLeft, v.scrollTop])).toEqual([200, 150]);
  const [cornerAfter, headerAfter, firstAfter] = await Promise.all([corner.boundingBox(), headerCell.boundingBox(), firstCell.boundingBox()]);
  expect(cornerAfter).toEqual(cornerBefore);
  expect(headerAfter!.y).toBeCloseTo(headerBefore!.y, 0);
  expect(headerAfter!.x).toBeCloseTo(headerBefore!.x - 200, 0);
  expect(firstAfter!.x).toBeCloseTo(firstBefore!.x, 0);
  expect(firstAfter!.y).toBeCloseTo(firstBefore!.y - 150, 0);
  await expect(view).toHaveClass(/scrolled-x/);
  expect(await firstCell.evaluate((c) => getComputedStyle(c).boxShadow)).not.toBe('none');

  await big.getByRole('button', { name: 'Show all rows' }).click();
  await expect(big.locator('.table-note')).toBeHidden();
  await expect.poll(() => view.evaluate((v) => v.scrollHeight - v.clientHeight)).toBe(0);
  expect(await view.evaluate((v) => v.getBoundingClientRect().height)).toBeGreaterThan(320);
  await big.getByRole('button', { name: 'Limit height' }).click();
  await expect(big.locator('.table-note')).toBeVisible();
  expect(await view.evaluate((v) => v.getBoundingClientRect().height)).toBeLessThanOrEqual(320);
});

// The page scrolls the doc: the frame is as tall as its content.
const tallDoc = (block: string) => `# Doc\n\n${Array.from({ length: 40 }, (_, i) => `Filler paragraph ${i + 1}.`).join('\n\n')}\n\n${block}\n\n${Array.from({ length: 40 }, (_, i) => `Closing paragraph ${i + 1}.`).join('\n\n')}\n`;

async function wheelOver(page: Page, block: ReturnType<FrameLocator['locator']>, dx: number, dy: number) {
  await block.scrollIntoViewIfNeeded();
  const box = (await block.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(dx, dy);
}

// Reads once the frame has drawn again. Chrome can leave a wheel's scroll queued in the frame's compositor until
// the frame draws, which an idle doc doesn't: when the compositor asks the frame's main thread which box is under the
// pointer and the frame it then waits on is dropped, as on a loaded machine. The scroll goes where it should once
// delivered, so each read asks the frame for a frame.
async function afterFrame<T>(block: ReturnType<FrameLocator['locator']>, read: () => Promise<T>): Promise<T> {
  await block.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  return read();
}

test('a vertical wheel over a diagram or a table scrolls the doc, unless the block is not at its edge yet', async ({ page }) => {
  const doc = await show(page, tallDoc(`${wideDiagramSource}\n\n${[header, ...bigTable.split('\n').slice(1, 4)].join('\n')}\n\n${bigTable}`));
  await drawn(doc);
  const diagram = doc.locator('.mermaid-block .diagram-view');
  const [small, big] = [doc.locator('.table-block').first().locator('.table-view'), doc.locator('.table-block').nth(1).locator('.table-view')];
  // Both overflow sideways only, which is what makes the browser treat them as scroll boxes.
  for (const block of [diagram, small]) expect(await block.evaluate((v) => [v.scrollWidth > v.clientWidth, v.scrollHeight > v.clientHeight])).toEqual([true, false]);
  const scrollY = () => page.evaluate(() => window.scrollY);

  // A block that can't scroll vertically passes the wheel on.
  for (const block of [diagram, small]) {
    await block.scrollIntoViewIfNeeded();
    const before = await scrollY();
    await wheelOver(page, block, 0, 100);
    await expect.poll(() => afterFrame(block, scrollY)).toBeGreaterThan(before);
  }

  // A table with rows to scroll to takes the wheel first, and passes it on from its bottom edge.
  await big.scrollIntoViewIfNeeded();
  await wheelOver(page, big, 0, 100);
  await expect.poll(() => afterFrame(big, () => big.evaluate((v) => v.scrollTop))).toBeGreaterThan(0);
  await big.evaluate((v) => v.scrollTo(0, v.scrollHeight));
  const before = await scrollY();
  await wheelOver(page, big, 0, 100);
  await expect.poll(() => afterFrame(big, scrollY)).toBeGreaterThan(before);
});

test('a sideways wheel over a wide table scrolls only the table', async ({ page }) => {
  const doc = await show(page, tallDoc(bigTable));
  const view = doc.locator('.table-view');
  await view.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => [window.scrollX, window.scrollY]);
  await wheelOver(page, view, 150, 0);
  await expect.poll(() => afterFrame(view, () => view.evaluate((v) => v.scrollLeft))).toBeGreaterThan(0);
  expect(await page.evaluate(() => [window.scrollX, window.scrollY])).toEqual(before);
  // A sideways scroll that reaches the table's end stays there instead of going back in the browser's history,
  // which the test can't trigger: it checks the style that holds it.
  expect(await view.evaluate((v) => getComputedStyle(v).overscrollBehaviorX)).toBe('contain');
});

test('highlights are reported again as a table scrolls and a diagram zooms', async ({ page }) => {
  const source = `${bigTable}\n\n${diagramSource}\n`;
  // In view before and after the table scrolls.
  const cell = source.indexOf('value_2_1');
  const diagramAt = source.indexOf(diagramSource);
  const doc = await show(page, source, [
    { id: 'cell', seed: 'cell', kind: 'thread', start: cell, end: cell + 9 },
    { id: 'diagram', seed: 'diagram', kind: 'open', start: diagramAt + 20, end: diagramAt + 25 },
  ]);
  const diagram = await drawn(doc);
  await expect(diagram.locator('.mermaid-diagram')).toHaveAttribute('data-highlight', 'open');
  await expect.poll(() => lastPosition(page, 'cell')).toBeDefined();

  // The cell's marker stroke: its box, its paths, and where it's clipped, beside the sticky first column.
  const stroke = () =>
    doc.locator('.strokes svg.marker').evaluate((s: SVGSVGElement) => {
      const clip = document.querySelector(s.parentElement!.getAttribute('clip-path')!.slice(4, -1))!.querySelector('rect')!;
      const layer = s.ownerSVGElement!.getBoundingClientRect();
      const column = document.querySelector('.table-view tbody tr > :first-child')!.getBoundingClientRect();
      return { x: layer.left + s.x.baseVal.value, width: s.width.baseVal.value, paths: s.innerHTML, clipLeft: layer.left + clip.x.baseVal.value, column: column.right };
    });
  const strokeBefore = await stroke();
  const cellBefore = (await lastPosition(page, 'cell'))!;
  await doc.locator('.table-view').evaluate((v) => v.scrollTo(30, 0));
  await expect.poll(async () => (await lastPosition(page, 'cell'))!.left).toBeCloseTo(cellBefore.left - 30, 0);
  // It moves with the text, the same shape, and what scrolls under the first column is clipped.
  const strokeAfter = await stroke();
  expect(strokeAfter.x).toBeCloseTo(strokeBefore.x - 30, 0);
  expect(strokeAfter).toMatchObject({ width: strokeBefore.width, paths: strokeBefore.paths });
  expect(strokeAfter.clipLeft).toBeCloseTo(strokeAfter.column, 0);
  expect(strokeAfter.x).toBeLessThan(strokeAfter.clipLeft);

  // Full screen, it's drawn in the block's own layer, over the cell's text.
  await doc.locator('.table-block').getByRole('button', { name: 'Full screen' }).click();
  await expect(page.locator('iframe.doc-frame')).toHaveClass(/fullscreen/);
  const inScreen = () =>
    doc.locator('.fullscreen .strokes svg.marker').evaluate((s: SVGSVGElement) => {
      const layer = s.ownerSVGElement!.getBoundingClientRect();
      const walker = document.createTreeWalker(document.querySelector('.fullscreen')!, NodeFilter.SHOW_TEXT);
      let n = walker.nextNode();
      while (n && !n.textContent!.startsWith('value_2_1_')) n = walker.nextNode();
      const r = document.createRange();
      r.setStart(n!, 0);
      r.setEnd(n!, 9);
      const text = r.getBoundingClientRect();
      return { x: layer.left + s.x.baseVal.value, y: layer.top + s.y.baseVal.value, text: { left: text.left, top: text.top } };
    });
  await expect(async () => {
    const s = await inScreen();
    expect(s.x).toBeCloseTo(s.text.left - 4, 0);
    expect(s.y).toBeCloseTo(s.text.top - 2, 0);
  }).toPass();
  await expect(doc.locator('.strokes svg.marker')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('iframe.doc-frame')).not.toHaveClass(/fullscreen/);

  await diagram.getByRole('button', { name: 'Full screen' }).click();
  await expect.poll(() => diagram.locator('.zoom-level').textContent()).not.toBe('100%');
  // The part of the diagram its box shows.
  const shown = () =>
    diagram.locator('.diagram-view').evaluate((v) => {
      const s = v.querySelector('svg')!.getBoundingClientRect();
      const b = v.getBoundingClientRect();
      const [left, top] = [b.left + v.clientLeft, b.top + v.clientTop];
      return [
        Math.min(s.right, left + v.clientWidth) - Math.max(s.left, left),
        Math.min(s.bottom, top + v.clientHeight) - Math.max(s.top, top),
      ];
    });
  const reportedSize = async () => {
    const r = (await lastPosition(page, 'diagram'))!;
    return [r.width, r.height];
  };
  const opened = await svgWidth(doc);
  const openedShown = (await shown()).map(Math.round);
  await expect.poll(async () => (await reportedSize()).map(Math.round)).toEqual(openedShown);
  await diagram.getByRole('button', { name: 'Zoom in' }).click();
  expect(await svgWidth(doc)).toBeGreaterThan(opened);
  const zoomed = (await shown()).map(Math.round);
  expect(zoomed).not.toEqual(openedShown);
  await expect.poll(async () => (await reportedSize()).map(Math.round)).toEqual(zoomed);
});

test('a point beside a diagram zoomed in past its box is reported at the box’s first line before it, and at its last after it, at the doc’s end', async ({ page }) => {
  const chain = Array.from({ length: 12 }, (_, i) => `s${i}-->s${i + 1}`).join('; ');
  const source = `# Doc\n\nFirst paragraph.\n\n\`\`\`mermaid\ngraph TD; ${chain}\n\`\`\`\n`;
  const [before, end] = [source.indexOf('```'), source.length];
  const doc = await show(page, source, [
    { id: 'before', seed: '1', kind: 'point', start: before, end: before },
    { id: 'end', seed: '2', kind: 'point', start: end, end },
  ]);
  const view = (await drawn(doc)).locator('.diagram-view');
  // How far each reported line's outer edge is from the box's, in px.
  const off = async () => {
    const box = await view.evaluate((v) => ({ top: v.getBoundingClientRect().top + window.scrollY, bottom: v.getBoundingClientRect().bottom + window.scrollY }));
    const [b, e] = [await lastPosition(page, 'before'), await lastPosition(page, 'end')];
    return b && e && { before: Math.abs(b.top - box.top), end: Math.abs(box.bottom - e.top - e.height) };
  };
  const atEdges = async () => {
    const o = await off();
    return !!o && Math.max(o.before, o.end) <= 2;
  };
  await expect.poll(atEdges).toBe(true);

  // Around its middle, so that it outgrows the box at both ends.
  await view.evaluate((v) => {
    const { left, top, width, height } = v.getBoundingClientRect();
    v.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, ctrlKey: true, clientX: left + width / 2, clientY: top + height / 2, bubbles: true, cancelable: true }));
  });
  await expect
    .poll(() =>
      view.evaluate((v) => {
        const [box, svg] = [v.getBoundingClientRect(), v.querySelector('svg')!.getBoundingClientRect()];
        return Math.min(box.top - svg.top, svg.bottom - box.bottom);
      }),
    )
    .toBeGreaterThan(100);
  const reports = (await reported(page)).positions.length;
  // Panned, it is reported again.
  await view.evaluate((v) => v.scrollBy(0, 20));
  await expect.poll(async () => (await reported(page)).positions.length).toBeGreaterThan(reports);
  await expect.poll(atEdges).toBe(true);
});

test('a change in rows hidden under a table’s height limit is reported on its box’s edge until revealed, which scrolls the box to it', async ({ page }) => {
  const source = `# Doc\n\n${bigTable}\n\nAfter.\n`;
  const cell = 'value_14_7_that_does_not_wrap';
  const changes = [{ id: 'change-0', start: source.indexOf(cell), end: source.indexOf(cell) + cell.length, removed: 'old' }];
  const doc = await show(page, source, [], changes);
  const view = doc.locator('#doc > .table-block .table-view');
  const visible = () => view.evaluate((v) => {
    const r = v.getBoundingClientRect();
    return { left: r.left + v.clientLeft, top: r.top + v.clientTop, right: r.left + v.clientLeft + v.clientWidth, bottom: r.top + v.clientTop + v.clientHeight };
  });
  const box = await visible();
  await expect.poll(() => lastPosition(page, 'change-0')).toBeDefined();
  const hidden = (await lastPosition(page, 'change-0'))!;
  expect(hidden.top).toBeCloseTo(box.bottom, 0);
  expect(hidden.height).toBe(0);

  await page.evaluate(([s, c]) => window.docFrame.show(s, [], c, 'rendered', 'change-0'), [source, changes] as const);
  await expect.poll(async () => (await reported(page)).revealed).toContain('change-0');
  const shown = (await lastPosition(page, 'change-0'))!;
  // As the frame reports it: from the doc column's left edge, past the gutter the body is padded by.
  const text = await doc.locator('td', { hasText: cell }).evaluate((td) => {
    const r = document.createRange();
    r.selectNodeContents(td);
    const b = r.getBoundingClientRect();
    return { top: b.top, left: b.left - parseFloat(getComputedStyle(document.body).paddingLeft), width: b.width, height: b.height };
  });
  expect(text.height).toBeGreaterThan(0);
  for (const k of ['top', 'left', 'width', 'height'] as const) expect(shown[k]).toBeCloseTo(text[k], 0);
  const scrolled = await visible();
  expect(text.top).toBeGreaterThanOrEqual(scrolled.top);
  expect(text.top + text.height).toBeLessThanOrEqual(scrolled.bottom);
});

test('a selection is reported again where it shows as its table scrolls, and after full screen', async ({ page }) => {
  const doc = await show(page, tableDoc);
  const table = doc.locator('.table-block').first();
  const view = table.locator('.table-view');
  const cell = table.locator('tbody tr').nth(2).locator('td').nth(1);
  const select = () => cell.evaluate((td) => document.getSelection()!.selectAllChildren(td));
  const corner = (r?: { top: number; left: number }) => r && [Math.round(r.top), Math.round(r.left)];
  // As the frame reports it: from the doc column's left edge, past the gutter the body is padded by.
  const text = async () =>
    corner(
      await cell.evaluate((td) => {
        const r = document.createRange();
        r.selectNodeContents(td);
        const b = r.getBoundingClientRect();
        return { top: b.top, left: b.left - parseFloat(getComputedStyle(document.body).paddingLeft) };
      }),
    );
  const selection = async () => (await reported(page)).selections.at(-1)?.rect;

  await select();
  const before = await text();
  await expect.poll(async () => corner(await selection())).toEqual(before);
  await view.evaluate((v) => v.scrollTo(0, 30));
  expect(await text()).toEqual([before![0] - 30, before![1]]);
  await expect.poll(async () => corner(await selection())).toEqual(await text());

  // Scrolled out of the box, it is on the box's edge.
  await view.evaluate((v) => v.scrollTo(0, v.scrollHeight));
  const edge = await view.evaluate((v) => v.getBoundingClientRect().top + v.clientTop);
  await expect.poll(selection).toMatchObject({ top: expect.closeTo(edge, 0), height: 0 });

  // Selected in full screen, it is where the doc shows it once back there.
  await view.evaluate((v) => v.scrollTo(0, 0));
  await table.getByRole('button', { name: 'Full screen' }).click();
  await expect(page.locator('iframe.doc-frame')).toHaveClass(/fullscreen/);
  await select();
  const full = await text();
  expect(full).not.toEqual(before);
  await expect.poll(async () => corner(await selection())).toEqual(full);
  // Not with Escape, which would clear the selection first.
  await table.getByRole('button', { name: 'Close full screen' }).click();
  await expect(page.locator('iframe.doc-frame')).not.toHaveClass(/fullscreen/);
  await expect.poll(async () => corner(await selection())).toEqual(before);
});

test('a new version of the doc while a block is full screen leaves full screen', async ({ page }) => {
  const doc = await show(page, diagramDoc);
  const diagram = await drawn(doc);
  const iframe = page.locator('iframe.doc-frame');
  await diagram.getByRole('button', { name: 'Full screen' }).click();
  await expect(iframe).toHaveClass(/fullscreen/);

  await page.evaluate((s) => window.docFrame.show(s), `${diagramDoc}\nMore.\n`);
  await expect(doc.getByText('More.')).toBeVisible();
  await expect(iframe).not.toHaveClass(/fullscreen/);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).not.toBe('hidden');
  // It reports the doc's height again.
  await expect.poll(() => overDoc(page, doc)).toBe(0);
});

test('as source, a table and a diagram are text without controls, a block full screen leaves it, and rendered again they get their controls back', async ({ page }) => {
  const source = `# Doc\n\n${bigTable}\n\n${diagramSource}\n`;
  const doc = await show(page, source);
  const diagram = await drawn(doc);
  const toolbars = doc.getByRole('toolbar').filter({ visible: true });
  await expect(toolbars).toHaveCount(2);
  const iframe = page.locator('iframe.doc-frame');
  await diagram.getByRole('button', { name: 'Full screen' }).click();
  await expect(iframe).toHaveClass(/fullscreen/);

  await page.evaluate((s) => window.docFrame.show(s, [], [], 'source'), source);
  await expect(doc.locator('.source-line', { hasText: 'graph LR; Alpha-->Beta-->Gamma' })).toBeVisible();
  await expect(iframe).not.toHaveClass(/fullscreen/);
  await expect(doc.locator('.block-toolbar, .table-view, .diagram-view, svg:not(.strokes)')).toHaveCount(0);

  await page.evaluate((s) => window.docFrame.show(s), source);
  await drawn(doc);
  await expect(toolbars).toHaveCount(2);
  await diagram.getByRole('button', { name: 'Full screen' }).click();
  await expect(iframe).toHaveClass(/fullscreen/);
});

// The frame keeps its sandbox and policy: full screen is the viewer pinning it, not the Fullscreen API.
test('full screen pins the frame over the viewport with the block alone, and Esc or Close puts it back', async ({ page, isMobile }) => {
  const doc = await show(page, `${tableDoc}\n\n${diagramDoc}`);
  const iframe = page.locator('iframe.doc-frame');
  const diagram = await drawn(doc);
  const frame = page.frames().find((f) => f.url().endsWith('/frame.html'))!;
  // The frame says it drew the diagram before it reports the height the diagram gives the doc.
  await expect.poll(() => overDoc(page, doc)).toBe(0);
  const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);
  const viewport = page.viewportSize()!;

  // Polled: the frame lays its block out in its new size after the page has given it one.
  const box = async (l: Locator) => {
    const b = (await l.boundingBox())!;
    return [b.x, b.y, b.width, b.height].map(Math.round);
  };

  // A table: alone over the whole viewport, header and first column still in place.
  const table = doc.locator('.table-block').first();
  await table.getByRole('button', { name: 'Full screen' }).click();
  await expect.poll(() => box(iframe)).toEqual([0, 0, viewport.width, viewport.height]);
  await expect.poll(() => box(table)).toEqual([0, 0, viewport.width, viewport.height]);
  await expect(table.locator('.table-note')).toBeHidden();
  await table.locator('.table-view').evaluate((v) => v.scrollTo(100, 100));
  const th = (await table.locator('thead th').first().boundingBox())!;
  expect(th.y).toBeGreaterThanOrEqual(0);
  expect(th.y).toBeLessThan(100);
  expect(await frame.evaluate(() => document.fullscreenElement)).toBeNull();
  expect(await iframe.getAttribute('sandbox')).toBe('allow-scripts');
  expect(await iframe.getAttribute('allow')).toBeNull();
  expect(await iframe.getAttribute('allowfullscreen')).toBeNull();
  const res = await page.request.get(`${LINE}/frame.html`);
  expect(res.headers()['content-security-policy']).toBe(
    "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; " +
      "connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  );
  // The page behind keeps its height and doesn't scroll.
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(pageHeight);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe('hidden');

  await page.keyboard.press('Escape');
  await expect(iframe).not.toHaveClass(/fullscreen/);
  await expect(table).not.toHaveClass(/fullscreen/);
  expect(await iframe.evaluate((f) => f.getBoundingClientRect().height - f.parentElement!.getBoundingClientRect().height)).toBe(0);

  // A diagram opens zoomed in; then Close.
  await diagram.getByRole('button', { name: 'Full screen' }).click();
  await expect(iframe).toHaveClass(/fullscreen/);
  await expect.poll(() => box(iframe)).toEqual([0, 0, viewport.width, viewport.height]);
  await expect.poll(async () => parseInt((await diagram.locator('.zoom-level').textContent())!)).toBeGreaterThan(100);

  // In landscape too.
  if (isMobile) {
    await page.setViewportSize({ width: viewport.height, height: viewport.width });
    await expect.poll(() => box(iframe)).toEqual([0, 0, viewport.height, viewport.width]);
    await expect.poll(() => box(diagram)).toEqual([0, 0, viewport.height, viewport.width]);
    await page.setViewportSize(viewport);
  }

  await diagram.getByRole('button', { name: 'Close full screen' }).click();
  await expect(iframe).not.toHaveClass(/fullscreen/);
  await expect(diagram.locator('.zoom-level')).toHaveText('100%');
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).not.toBe('hidden');
});

test('changes show around a table and a diagram; a removed one is drawn without controls, a removed table under the height limit', async ({ page }) => {
  const source = `# Doc\n\n${bigTable}\n\nAfter.\n`;
  const cell = 'value_3_2_that_does_not_wrap';
  const changes = [
    { id: 'change-0', start: source.indexOf(cell), end: source.indexOf(cell) + cell.length, removed: 'old_value' },
    { id: 'change-1', start: source.indexOf('After.'), end: source.indexOf('After.'), removed: `${diagramSource}\n\n${bigTable}\n\n` },
  ];
  const doc = await show(page, source, [], changes);
  const removed = doc.locator('.shit-removed');
  await expect(removed.locator('.mermaid-diagram svg')).toBeVisible();

  // A change inside the table shows as its source after it, a removed diagram and table before the
  // block that follows them.
  const blocks = await doc.locator('#doc').evaluate((d) =>
    [...d.children].map((e) => (e.classList.contains('shit-removed') ? `removed: ${[...e.children].map((c) => c.className || c.tagName).join(', ')}` : e.className || e.tagName)),
  );
  expect(blocks).toEqual(['H1', 'table-block', 'removed: PRE', 'removed: mermaid-block, table-block', 'P']);

  await expect(doc.locator('#doc > .table-block > .block-toolbar')).toBeVisible();
  await expect(removed.locator('.block-toolbar')).toHaveCount(0);
  await expect(removed.locator('.mermaid-block > pre')).toBeHidden();
  const view = removed.locator('.table-view');
  expect(await view.evaluate((v) => [v.clientHeight <= 320, v.scrollHeight > v.clientHeight])).toEqual([true, true]);
});

test('on a phone, the controls are at least 44 px', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'the phone’s');
  const doc = await show(page, `${tableDoc}\n\n${diagramDoc}`);
  await drawn(doc);
  const sizes = await doc.locator('.block-toolbar button:visible').evaluateAll((bs) => bs.map((b) => [b.getBoundingClientRect().width, b.getBoundingClientRect().height]));
  expect(sizes.length).toBeGreaterThanOrEqual(5);
  for (const [w, h] of sizes) {
    expect(w).toBeGreaterThanOrEqual(44);
    expect(h).toBeGreaterThanOrEqual(44);
  }
});
