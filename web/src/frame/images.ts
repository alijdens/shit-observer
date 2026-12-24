// The images a doc names, as the frame shows them. The frame loads
// nothing itself: one named by a path is drawn from the bytes the viewer
// got through OpenFile, as a data: URL, and until then, or when it can't be, shows its alt text; a remote one
// isn't fetched, and its alt text links to it, which opens through the viewer as any link does.
import { linkTarget } from '../viewer/links';
import type { FrameImage } from './messages';
import { IMAGE_SRC } from './render';

export const IMAGE_CLASS = 'doc-image';

interface Placed {
  img: HTMLImageElement;
  src: string;
  // What shows in the image's place while it isn't drawn.
  fallback: HTMLElement;
  shown?: FrameImage;
}

// The images named by a path that were placed, connected or not.
let placed: Placed[] = [];
// What shows in each placed image's place while it isn't drawn.
const fallbacks = new WeakMap<Element, HTMLElement>();

// What shows of e: for an image not drawn, what shows in its place, whose box is the image's.
export function standIn(e: Element): Element {
  const f = fallbacks.get(e);
  return f && !f.hidden ? f : e;
}
// How the viewer last said each image shows, by its src.
let states = new Map<string, FrameImage>();
// The data: URL of each image drawn, made once from its bytes.
const urls = new Map<string, { content: Uint8Array; url: Promise<string> }>();

function dataUrl(image: Extract<FrameImage, { state: 'drawn' }>): Promise<string> {
  const made = urls.get(image.src);
  if (made?.content === image.content) return made.url;
  const url = new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('the image could not be read'));
    reader.readAsDataURL(new Blob([image.content as Uint8Array<ArrayBuffer>], { type: image.type }));
  });
  urls.set(image.src, { content: image.content, url });
  return url;
}

function altOf(img: HTMLImageElement, src: string): string {
  return img.getAttribute('alt') || src;
}

function span(doc: Document, className: string, text: string): HTMLElement {
  const s = doc.createElement('span');
  s.className = className;
  s.textContent = text;
  return s;
}

// Puts what shows in the place of each image rendered since, under root: the alt text, a link for a remote
// image, and, for one named by a path, whatever the viewer said of it.
export function placeImages(root: ParentNode, onShow: (src: string) => void): void {
  for (const img of root.querySelectorAll<HTMLImageElement>(`img[${IMAGE_SRC}]:not([data-placed])`)) {
    img.setAttribute('data-placed', '');
    const src = img.getAttribute(IMAGE_SRC)!;
    const doc = img.ownerDocument;
    const fallback = doc.createElement('span');
    fallback.className = IMAGE_CLASS;
    img.hidden = true;
    img.after(fallback);
    fallbacks.set(img, fallback);
    const target = linkTarget(src);
    if (target.kind === 'web') {
      // Fetching it would tell its server the doc was read. One already in a link is that link's text.
      const web = /^https?:/i.test(target.url) && !img.closest('a[href]');
      if (web) {
        const a = doc.createElement('a');
        a.href = target.url;
        a.textContent = altOf(img, src);
        fallback.append(a);
      } else fallback.append(span(doc, 'doc-image-alt', altOf(img, src)));
      continue;
    }
    if (target.kind !== 'file') {
      fallback.append(span(doc, 'doc-image-alt', altOf(img, src)));
      continue;
    }
    const p: Placed = { img, src, fallback };
    placed.push(p);
    show(p, onShow);
  }
}

// The srcs of the images named by a path in the doc shown, each once.
export function imageSrcs(): string[] {
  placed = placed.filter((p) => p.img.isConnected);
  return [...new Set(placed.map((p) => p.src))];
}

// Takes what the viewer says of images, and shows it wherever they are.
export function setImages(reset: boolean, images: FrameImage[], onShow: (src: string) => void): void {
  if (reset) {
    states = new Map();
    urls.clear();
  }
  for (const i of images) states.set(i.src, i);
  placed = placed.filter((p) => p.img.isConnected);
  for (const p of placed) show(p, onShow);
}

function show(p: Placed, onShow: (src: string) => void): void {
  const state: FrameImage = states.get(p.src) ?? { src: p.src, state: 'none' };
  if (state === p.shown) return;
  p.shown = state;
  const { img, fallback } = p;
  const doc = img.ownerDocument;
  if (state.state === 'drawn') {
    dataUrl(state).then(
      (url) => {
        if (p.shown !== state) return;
        img.src = url;
        img.hidden = false;
        fallback.hidden = true;
      },
      (err: unknown) => console.warn('drawing an image failed', err),
    );
    return;
  }
  img.removeAttribute('src');
  img.hidden = true;
  fallback.hidden = false;
  const parts: Node[] = [span(doc, 'doc-image-alt', altOf(img, p.src))];
  if (state.state === 'asks' || state.state === 'asking') {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'small';
    button.textContent = 'Show image';
    button.disabled = state.state === 'asking';
    button.addEventListener('click', (e) => {
      // Not the link the image may be in.
      e.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      onShow(p.src);
    });
    parts.push(button);
    if (state.note) parts.push(span(doc, 'doc-image-note', state.note));
  } else if (state.state === 'waiting') {
    const note = span(doc, 'doc-image-note', 'Waiting for your approval where the agent runs.');
    if (state.approvalUrl && /^https?:/i.test(state.approvalUrl)) {
      const a = doc.createElement('a');
      a.href = state.approvalUrl;
      a.textContent = 'Approve it here';
      note.append(' ', a);
    }
    parts.push(note);
  }
  fallback.replaceChildren(...parts);
}
