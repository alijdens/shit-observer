import type { ReactNode } from 'react';

// Shown in place of what the instance answered in a way this app doesn't know: its shit is newer than
// this page's app, which a reload replaces.
export function NewerApp({ title, reload = () => location.reload() }: { title: ReactNode; reload?: () => void }) {
  return (
    <section role="alert">
      <h1>{title}</h1>
      <p>
        <code>shit</code> answered with something this version of the app doesn't know. Reload the page to get the newer
        app.
      </p>
      <button type="button" className="primary" onClick={reload}>
        Reload
      </button>
    </section>
  );
}
