import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';

// The card every state of the pair page and of the page a share link opens is drawn in. about is its closing
// lines: what S.H.I.T. is and what the page allows, for someone who opens it knowing neither.
export function Card({
  title,
  role,
  tone,
  about,
  heading,
  children,
}: {
  title: string;
  role?: 'alert' | 'status';
  tone?: 'problem' | 'done';
  about: ReactNode;
  // The title's element, for a page that moves the focus to it.
  heading?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  return (
    <div className={tone ? `pair-card ${tone}` : 'pair-card'}>
      <section role={role}>
        <h1 ref={heading} tabIndex={heading ? -1 : undefined}>
          {title}
        </h1>
        {children}
      </section>
      <div className="pair-about">{about}</div>
    </div>
  );
}

// The closing lines for someone with a share link: what it allows, once the owner lets them in when it asks.
export function ShareLinkAbout({ asks = true }: { asks?: boolean }) {
  return (
    <>
      <p>S.H.I.T. is for reviewing what a coding agent writes, in your browser.</p>
      <p>{asks ? 'This link lets you ask to read and comment on one review, and nothing else.' : 'This link lets you read and comment on one review, and nothing else.'}</p>
    </>
  );
}

// The code, which copies itself when tapped, for the owner to type or tell where the agent runs. Where
// the clipboard refuses (no permission, an insecure origin) it selects the code to copy by hand instead.
// spoken is how a screen reader reads it, when not as written.
export function CopyCode({ code, spoken = code }: { code: string; spoken?: string }) {
  const [copied, setCopied] = useState(false);
  const text = useRef<HTMLSpanElement>(null);
  const reset = useRef<number>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      getSelection()?.selectAllChildren(text.current!);
      return;
    }
    setCopied(true);
    clearTimeout(reset.current);
    reset.current = window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <>
      <button type="button" className="code" aria-label={`Copy code ${spoken}`} onClick={copy}>
        <span ref={text}>{code}</span>
        <svg className="copy-icon" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
          <path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H3.5A1.5 1.5 0 0 0 2 3v5.5A1.5 1.5 0 0 0 3.5 10H4" />
        </svg>
      </button>
      <p className="copied" role="status">
        {copied && 'Copied'}
      </p>
    </>
  );
}
