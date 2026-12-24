import dark from './wordmark-dark.svg?raw';
import light from './wordmark-light.svg?raw';

// The content security policy blocks style attributes in inlined markup, and reports it: the
// stylesheet sets the light wordmark's blending instead.
const inline = (svg: string, scheme: string) =>
  svg.replace('<svg ', `<svg aria-hidden="true" class="${scheme}" `).replace(/ style="[^"]*"/g, '');

// Inlined rather than <img>, so the light wordmark's marker multiplies with the page's paper too.
const wordmarks = inline(light, 'light') + inline(dark, 'dark');

/** The wordmark at a font size in rem, so it follows the root font size as the text does; the stylesheet shows the one for the colour scheme. */
export function Logo({ size }: { size: number }) {
  return <span className="logo" role="img" aria-label="S.H.I.T." style={{ fontSize: `${size}rem` }} dangerouslySetInnerHTML={{ __html: wordmarks }} />;
}
