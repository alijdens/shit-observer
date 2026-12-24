// Mermaid, loaded on the first diagram and set up from the look and feel's tokens.

type Mermaid = (typeof import('mermaid'))['default'];
let mermaid: Promise<Mermaid> | undefined;

export function loadMermaid(): Promise<Mermaid> {
  mermaid ??= (async () => {
    const font = getComputedStyle(document.documentElement).getPropertyValue('--font-body').trim();
    // Mermaid sizes its boxes by measuring the labels as it draws them, so the font is loaded first:
    // swapped in afterwards, it would overflow them.
    const loaded = Promise.all(['400', '600'].map((weight) => document.fonts.load(`${weight} 16px ${font}`))).catch(() => {});
    const [{ default: m }] = await Promise.all([import('mermaid'), loaded]);
    m.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      // Left to itself, Mermaid draws its own error picture at the end of the body and leaves it there; a
      // failed diagram shows its error under its code instead.
      suppressErrorRendering: true,
      theme: 'base',
      themeVariables: diagramTheme(font),
    });
    return m;
  })();
  return mermaid;
}

// What a drawn diagram is shown scaled by, so its text follows the root's font size as the doc's does.
// Mermaid draws in px for a 16px root, and many diagram types take their text sizes from no setting, so
// the drawing is scaled whole: each of its px comes to 1/16rem.
export function diagramScale(): number {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;
}

// Sizes a diagram drawn without the controls, which size the others.
export function sizeDiagram(drawn: SVGSVGElement): void {
  const width = drawn.viewBox.baseVal?.width;
  if (width) drawn.setAttribute('width', String(width * diagramScale()));
}

// Mermaid's theme from the diagram-* tokens (tokens.css), which are plain hex because Mermaid parses
// colours itself.
function diagramTheme(font: string): Record<string, string | boolean> {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string) => css.getPropertyValue(`--diagram-${name}`).trim();
  const text = token('text');
  return {
    darkMode: matchMedia('(prefers-color-scheme: dark)').matches,
    fontFamily: font,
    background: token('background'),
    primaryColor: token('node'),
    primaryBorderColor: token('node-border'),
    primaryTextColor: text,
    secondaryColor: token('secondary'),
    tertiaryColor: token('tertiary'),
    lineColor: token('line'),
    textColor: text,
    noteBkgColor: token('note'),
    noteTextColor: text,
  };
}
