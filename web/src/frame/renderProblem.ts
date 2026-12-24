// What a diagram that failed to draw shows under its code: the error, as text since it comes from the doc,
// and a place for what the viewer offers on it.
import { MAX_RENDER_ERROR } from './messages';

export function failureBox(doc: Document, err: unknown): { box: HTMLElement; action: HTMLElement; error: string } {
  const error = (err instanceof Error ? err.message : String(err)).trim().slice(0, MAX_RENDER_ERROR);
  const box = doc.createElement('div');
  box.className = 'render-problem';
  const title = doc.createElement('p');
  title.className = 'render-problem-title';
  title.textContent = "This diagram couldn't be drawn:";
  const text = doc.createElement('pre');
  text.className = 'render-error';
  text.textContent = error;
  const action = doc.createElement('div');
  action.className = 'render-problem-action';
  box.append(title, text, action);
  return { box, action, error };
}
