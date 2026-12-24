// A block's markdown source as the owner edits it in the field (field.ts): a plain mono text area, sized to
// what it holds, so it has no scroll of its own.
import type { FieldText, FieldTextHooks } from './field';

export function createSourceText(doc: Document, hooks: FieldTextHooks): FieldText {
  const text = doc.createElement('textarea');
  text.className = 'doc-editor-text';
  text.spellcheck = false;
  text.rows = 1;
  text.setAttribute('autocapitalize', 'off');
  text.setAttribute('autocomplete', 'off');

  const fit = () => {
    text.style.height = 'auto';
    text.style.height = `${text.scrollHeight + text.offsetHeight - text.clientHeight}px`;
  };

  text.addEventListener('input', () => {
    fit();
    hooks.typed();
  });
  text.addEventListener('blur', () => hooks.blurred());

  return {
    element: text,
    rendered: false,
    kind: (name) => `${name} · Markdown`,
    setName(name) {
      text.setAttribute('aria-label', `${name}, Markdown source`);
    },
    markdown: () => text.value,
    setMarkdown(markdown) {
      text.value = markdown;
    },
    setReadOnly(on) {
      text.readOnly = on;
    },
    focus: () => text.focus({ preventScroll: true }),
    focused: () => doc.activeElement === text,
    caretToEnd: () => text.setSelectionRange(text.value.length, text.value.length),
    keepCaret() {
      const { selectionStart, selectionEnd, selectionDirection } = text;
      return () => text.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    },
    fit,
    // A text area doesn't tell where its caret's line is: the same text laid out in an element that does.
    caretLine() {
      const mirror = doc.createElement('div');
      mirror.className = 'doc-editor-text doc-editor-mirror';
      mirror.style.width = `${text.clientWidth}px`;
      const at = text.selectionDirection === 'backward' ? text.selectionStart : text.selectionEnd;
      const next = text.value.codePointAt(at);
      // The character after the caret in its place, so the lines break as the field's; at a line's end, nothing.
      const held = next === undefined || next === 10 ? '' : String.fromCodePoint(next);
      const caret = doc.createElement('span');
      caret.textContent = held || '\u200b';
      mirror.append(text.value.slice(0, at), caret, text.value.slice(at + held.length));
      text.parentElement!.append(mirror);
      const by = text.getBoundingClientRect().top - mirror.getBoundingClientRect().top;
      const r = caret.getClientRects()[0] ?? caret.getBoundingClientRect();
      mirror.remove();
      return { top: r.top + by, bottom: r.bottom + by };
    },
  };
}
