import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');

const tokens = read('./tokens.css');
const stylesheets = {
  'base.css': read('./base.css'),
  'styles.css': read('./styles.css'),
  'frame/frame.css': read('./frame/frame.css'),
  // The landing page's.
  'site/site.css': read('../../site/site.css'),
};

type Rule = { prelude: string; declarations: [string, string][] };

// The rules of a stylesheet, nested ones (in @media) flattened, each with its declarations. Enough for
// these stylesheets: no braces or semicolons inside strings or url()s.
function rules(css: string): Rule[] {
  const out: Rule[] = [];
  const stack: Rule[] = [];
  let text = '';
  for (const c of css.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (c === '{') {
      const rule = { prelude: text.trim(), declarations: [] };
      out.push(rule);
      stack.push(rule);
      text = '';
    } else if (c === ';' || c === '}') {
      const i = text.indexOf(':');
      const rule = stack.at(-1);
      if (rule && i > 0) rule.declarations.push([text.slice(0, i).trim(), text.slice(i + 1).trim()]);
      if (c === '}') stack.pop();
      text = '';
    } else text += c;
  }
  return out;
}

const NAMED = `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown
  burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod
  darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
  darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue
  firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
  hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray
  lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid
  mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream
  mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
  paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue
  saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen
  steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen`;
const SYSTEM = `accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext field fieldtext
  graytext highlight highlighttext linktext mark marktext selecteditem selecteditemtext visitedtext`;
const COLOUR_WORDS = new Set(`${NAMED} ${SYSTEM}`.split(/\s+/));
const COLOUR_FUNCTIONS = /\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|light-dark)\(/i;

// The colours a declaration's value writes out rather than takes from a token.
function literalColours(value: string): string[] {
  const v = value.replace(/'[^']*'|"[^"]*"/g, '');
  const found = [...v.matchAll(/#[0-9a-f]{3,8}\b/gi)].map((m) => m[0]);
  const fn = v.match(COLOUR_FUNCTIONS);
  if (fn) found.push(fn[0]);
  // Identifiers, not the names of custom properties in var().
  for (const [word] of v.matchAll(/(?<![\w-])[a-z][\w-]*/gi)) if (COLOUR_WORDS.has(word.toLowerCase())) found.push(word);
  return found;
}

// The lengths in a font or font-size value that don't follow the root's font size, as rem and em do.
function fixedLengths(value: string): string[] {
  return [...value.matchAll(/(?<![\w-])[\d.]+(px|pt|pc|in|cm|mm|q)\b/gi)].map((m) => m[0]);
}

// Whether a rule's prelude has a selector whose subject is the root element.
function selectsRoot(prelude: string): boolean {
  let flat = prelude;
  for (let last = ''; last !== flat; ) [last, flat] = [flat, flat.replace(/\([^()]*\)/g, '')];
  return flat.split(',').some((s) => /^(html|:root)(?![\w-])/.test(s.trim().split(/[\s>+~]+/).at(-1)!));
}

// The font and font-size declarations that keep text from following the browser's default size.
function fixedSizes(css: string): string[] {
  return rules(css).flatMap((r) =>
    r.declarations
      .filter(([p, value]) => (p === 'font' || p === 'font-size') && (selectsRoot(r.prelude) || fixedLengths(value).length > 0))
      .map(([p, value]) => `${r.prelude} { ${p}: ${value} }`),
  );
}

describe('stylesheets', () => {
  for (const [name, css] of Object.entries(stylesheets)) {
    test(`${name} takes every colour from tokens.css`, () => {
      const offending = rules(css).flatMap((r) =>
        r.declarations.filter(([, value]) => literalColours(value).length > 0).map(([p, value]) => `${r.prelude} { ${p}: ${value} }`),
      );
      expect(offending).toEqual([]);
    });

    test(`${name} imports tokens.css, or base.css which does`, () => {
      expect(css).toMatch(/^@import '[./]*(web\/src\/)?(tokens|base)\.css';$/m);
    });
  }

  test('the colour check finds what isn’t a token', () => {
    expect(literalColours('1px solid #0969da')).toEqual(['#0969da']);
    expect(literalColours('0 2px 8px rgb(0 0 0 / 0.2)')).toEqual(['rgb(']);
    expect(literalColours('hsl(0 0% 0%)')).toEqual(['hsl(']);
    expect(literalColours('white')).toEqual(['white']);
    expect(literalColours('Canvas')).toEqual(['Canvas']);
    expect(literalColours('color-mix(in srgb, CanvasText 20%, transparent)')).toEqual(['CanvasText']);
    expect(literalColours('color-mix(in srgb, #d1242f 12%, transparent)')).toEqual(['#d1242f']);
  });

  test('the colour check lets tokens and keywords through', () => {
    for (const value of [
      'var(--ink)',
      'var(--line-red)',
      'currentColor',
      'transparent',
      'inherit',
      'color-mix(in srgb, currentColor 20%, transparent)',
      'color-mix(in srgb, var(--marker) 60%, transparent)',
      'background 0.15s',
      'pre-wrap',
      "'Red Hat Mono', var(--font-mono)",
    ])
      expect(literalColours(value), value).toEqual([]);
  });

  // The app's and the frame's text follows the browser's default size.
  // The landing page's own stylesheet isn't held to it.
  for (const name of ['base.css', 'styles.css', 'frame/frame.css'] as const) {
    test(`${name} sets no font size in a fixed unit, nor the root's`, () => {
      expect(fixedSizes(stylesheets[name])).toEqual([]);
    });
  }

  // The breakpoints follow the text size chosen, which a media query's rem doesn't see; the rules select on what
  // breakpoints.ts marks on the root instead.
  for (const name of ['base.css', 'styles.css', 'frame/frame.css'] as const) {
    test(`${name} has no media query on the width`, () => {
      const queries = stylesheets[name].replace(/\/\*[\s\S]*?\*\//g, '').match(/@media[^{]*/g) ?? [];
      expect(queries.filter((q) => /width/.test(q))).toEqual([]);
    });
  }

  test('the size check finds a fixed font size and one set on the root', () => {
    expect(fixedSizes('.flag { font: 600 12px/1.4 var(--font-body); }')).toEqual(['.flag { font: 600 12px/1.4 var(--font-body) }']);
    expect(fixedSizes('@media (min-width: 60rem) { .a, .b > code { font-size: 9pt; } }')).toEqual(['.a, .b > code { font-size: 9pt }']);
    expect(fixedSizes(':root { font-size: 112.5%; }')).toEqual([':root { font-size: 112.5% }']);
    expect(fixedSizes('.x, html.dark { font: inherit; }')).toEqual(['.x, html.dark { font: inherit }']);
  });

  test('the size check lets tokens, relative sizes and other properties through', () => {
    const css = `
      :root { font-family: var(--font-body); line-height: 24px; }
      :root:has(.wide) :is(.page, .bar) { font-size: var(--text-ui); }
      html.fullscreen body { font: 600 var(--text-xsmall) / 1.4 var(--font-body); }
      code { font-size: 0.875em; }
      button { font: inherit; padding: 4px 12px; min-height: 44px; }
      .title { font-size: 1.25rem; }`;
    expect(fixedSizes(css)).toEqual([]);
  });
});

describe('tokens.css', () => {
  const all = rules(tokens);
  const dark = all.find((r) => r.prelude === '@media (prefers-color-scheme: dark)')!;
  const schemes = {
    light: Object.fromEntries(all[0].declarations),
    dark: Object.fromEntries(all[all.indexOf(dark) + 1].declarations),
  };

  test('holds custom properties on :root, and the glow', () => {
    expect(all.slice(0, 3).map((r) => r.prelude)).toEqual([':root', '@media (prefers-color-scheme: dark)', ':root']);
    for (const r of all.slice(0, 3)) for (const [p] of r.declarations) expect(p).toMatch(/^--/);
    const rest = all.slice(3).filter((r) => r.declarations.length > 0);
    expect(rest.map((r) => r.prelude)).toEqual(['.glow', 'from', '.glow', 'from,\n  to']);
  });

  test('every text size is in rem, or clamped between two rem sizes', () => {
    const sizes = all.slice(0, 3).flatMap((r) => r.declarations.filter(([p]) => p.startsWith('--text-')));
    expect(sizes.length).toBeGreaterThan(0);
    const rem = String.raw`\d*\.?\d+rem`;
    for (const [p, v] of sizes) expect(v, p).toMatch(new RegExp(`^(${rem}|clamp\\(${rem}, \\d*\\.?\\d+vw, ${rem}\\))$`));
  });

  const ROLES = `paper surface line ink muted marker marker-deep change live danger warning link code-bg removed shadow scrim
    comment-bg comment-ink comment-deep status new-reply`.split(/\s+/);

  for (const [scheme, values] of Object.entries(schemes)) {
    test(`defines every palette role in ${scheme}`, () => {
      expect(ROLES.filter((r) => !values[`--${r}`])).toEqual([]);
    });

    test(`the diagram tokens are plain hex in ${scheme}`, () => {
      const diagram = Object.entries(values).filter(([p]) => p.startsWith('--diagram-'));
      expect(diagram.length).toBeGreaterThan(0);
      for (const [p, v] of diagram) expect(v, p).toMatch(/^#[0-9a-f]{6}$/i);
    });

    test(`every syntax colour is at least 4.5:1 on code-bg in ${scheme}`, () => {
      const syntax = Object.entries(values).filter(([p]) => p.startsWith('--syntax-'));
      expect(syntax.length).toBeGreaterThan(0);
      for (const [p, v] of [...syntax, ['--code-bg', values['--code-bg']]]) expect(v, p).toMatch(/^#[0-9a-f]{6}$/i);
      const low = syntax.filter(([, v]) => contrast(v, values['--code-bg']) < 4.5).map(([p, v]) => `${p} ${v}`);
      expect(low).toEqual([]);
    });

    test(`the warning is at least 4.5:1 on paper in ${scheme}`, () => {
      expect(contrast(values['--warning'], values['--paper'])).toBeGreaterThanOrEqual(4.5);
    });

    test(`the status is at least 4.5:1 on surface in ${scheme}`, () => {
      expect(contrast(values['--status'], values['--surface'])).toBeGreaterThanOrEqual(4.5);
    });
  }

  test('the contrast is WCAG’s', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });
});

// WCAG 2's contrast ratio of two #rrggbb colours.
function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (la + 0.05) / (lb + 0.05);
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
