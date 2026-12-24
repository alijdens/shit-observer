// The rendered draft under the editor's field: drawn as the doc is,
// its diagrams too, but without their controls, and with nothing to report: a draft that doesn't draw is no
// render problem of the doc's.
import { loadMermaid, sizeDiagram } from './mermaid';
import { DIAGRAM_CLASS, MERMAID_CLASS, renderMarkdown } from './render';
import { failureBox } from './renderProblem';

export const PREVIEW_CLASS = 'doc-editor-preview';

export interface Preview {
  box: HTMLElement;
  // Draws markdown in place of what shows, once its diagrams are drawn. fromStart is whether it starts where
  // the doc does (renderMarkdown).
  show(markdown: string, fromStart: boolean): void;
}

let diagrams = 0;

// swap puts what was drawn in the box, for the frame to keep the owner's place around it.
export function createPreview(doc: Document, swap: (put: () => void) => void): Preview {
  const box = doc.createElement('div');
  box.className = PREVIEW_CLASS;
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', 'Preview');
  const label = doc.createElement('p');
  label.className = 'doc-editor-preview-label';
  label.textContent = 'Preview';
  label.setAttribute('aria-hidden', 'true');
  const body = doc.createElement('div');
  box.append(label, body);
  let asked: { markdown: string; fromStart: boolean } | undefined;

  async function draw(ask: NonNullable<typeof asked>): Promise<void> {
    const { fragment, diagrams: blocks } = renderMarkdown(ask.markdown, doc, ask.fromStart, false);
    // The doc's own drawing passes them by.
    for (const b of fragment.querySelectorAll(`.${MERMAID_CLASS}`)) b.setAttribute('data-drawn', '');
    const m = blocks.length > 0 ? await loadMermaid() : undefined;
    for (const block of blocks) {
      const code = block.querySelector<HTMLElement>(':scope > pre')!;
      try {
        const { svg } = await m!.render(`mermaid-preview-${diagrams++}`, code.textContent ?? '');
        const diagram = block.querySelector(`.${DIAGRAM_CLASS}`)!;
        diagram.innerHTML = svg;
        const drawn = diagram.querySelector('svg');
        if (!drawn) continue;
        drawn.style.maxWidth = 'none';
        sizeDiagram(drawn);
        block.querySelector<HTMLElement>(':scope > .diagram-view')!.hidden = false;
        code.hidden = true;
      } catch (err) {
        block.classList.add('mermaid-error');
        block.append(failureBox(doc, err).box);
      }
    }
    // A newer draft is being drawn.
    if (asked === ask) swap(() => body.replaceChildren(fragment));
  }

  return {
    box,
    show(markdown, fromStart) {
      if (markdown === asked?.markdown && fromStart === asked.fromStart) return;
      asked = { markdown, fromStart };
      void draw(asked);
    },
  };
}
