// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { fillPage, fillScript, inlineWordmark, readPrompts } from '../../site/vite.config';

describe('fillPage', () => {
  const repo = 'https://github.example/owner/repo';

  it("fills each harness's prompt and the page with the install URL and the public repo's", () => {
    const html = `<pre>%INSTALL_PROMPT:claude-code%</pre>\n<pre>%INSTALL_PROMPT:codex%</pre>\n<code>curl -fsSL %INSTALL_URL% | sh</code>\n<a href="%PUBLIC_REPO_URL%/releases">`;
    const prompts = { 'claude-code': 'Run curl -fsSL %INSTALL_URL% | sh, from %PUBLIC_REPO_URL%\n', codex: 'In Codex <run> it\n' };
    const page = fillPage(html, prompts, 'https://example.com/install.sh', repo);
    expect(page).toBe(`<pre>Run curl -fsSL https://example.com/install.sh | sh, from https://github.example/owner/repo</pre>
<pre>In Codex &lt;run&gt; it</pre>
<code>curl -fsSL https://example.com/install.sh | sh</code>
<a href="https://github.example/owner/repo/releases">`);
  });

  it("makes the preview image and url absolute, on the install URL's origin", () => {
    const html = `<meta property="og:url" content="%SITE_ORIGIN%/" /><meta property="og:image" content="%SITE_ORIGIN%/og-image.png" />`;
    const page = fillPage(html, {}, 'https://example.com:8443/install.sh', repo);
    const image = page.match(/property="og:image" content="([^"]*)"/)?.[1];
    expect(image).toBeDefined();
    expect(new URL(image!).origin).toBe('https://example.com:8443');
    expect(page).toContain('property="og:url" content="https://example.com:8443/"');
  });

  it('fails on a prompt placeholder with no prompt file', () => {
    expect(() => fillPage('<pre>%INSTALL_PROMPT:opencode%</pre>', { 'claude-code': 'Run it' }, 'https://example.com/install.sh', repo)).toThrow(
      'placeholder',
    );
  });

  it.each(['%SITE_ORGIN%', '%PUBLIC_REPO%'])('fails on the mistyped placeholder %s', (placeholder) => {
    expect(() => fillPage(`<meta content="${placeholder}/" />`, {}, 'https://example.com/install.sh', repo)).toThrow('placeholder');
  });
});

describe('the landing page', () => {
  const site = path.resolve(import.meta.dirname, '../../site');
  const makefile = readFileSync(path.join(site, '../Makefile'), 'utf8');
  const installURL = makefile.match(/^INSTALL_URL = (.*)$/m)![1];
  const repoURL = `https://github.com/${makefile.match(/^PUBLIC_REPO \?= (.*)$/m)![1]}`;
  const prompts = readPrompts(site);
  const page = fillPage(inlineWordmark(readFileSync(path.join(site, 'index.html'), 'utf8'), '<svg></svg>', '<svg></svg>'), prompts, installURL, repoURL);
  // A harness's tab panel, up to the next panel or the section's end.
  const panel = (harness: string) =>
    page.match(new RegExp(`<div class="install" role="tabpanel" id="install-${harness}"[\\s\\S]*?(?=<div class="install|</section>)`))?.[0];
  const unescape = (html: string) => html.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

  it.each(['claude-code', 'opencode', 'antigravity', 'codex'])("gives %s's tab its own prompt and commands", (harness) => {
    const tab = panel(harness);
    expect(tab).toBeDefined();
    expect(tab).toContain(`<button class="primary copy-prompt" type="button" data-prompt="install-prompt-${harness}">Copy install prompt</button>`);
    const prompt = tab!.match(new RegExp(`<pre id="install-prompt-${harness}" tabindex="-1">([^<]*)</pre>`))?.[1];
    expect(unescape(prompt!)).toBe(prompts[harness].trim().replaceAll('%INSTALL_URL%', installURL).replaceAll('%PUBLIC_REPO_URL%', repoURL));
    expect(prompt).toContain(`curl -fsSL ${installURL} | sh`);
    expect(prompt).toContain(`from its releases on GitHub (${repoURL}/releases), built from the public source there`);
    expect(prompt).toContain('must allow shit.observer, github.com and release-assets.githubusercontent.com');
    expect(prompt).toContain(`shit setup --relay &lt;hosted|none&gt; ${harness}`);
    expect(tab).toContain(`<pre class="commands"><code>curl -fsSL ${installURL} | sh\nshit --version\nshit setup ${harness}</code></pre>`);
    expect(tab).toContain(`come from <a href="${repoURL}/releases">GitHub</a>, built from public source.`);
    expect(tab).toContain(`<a href="${repoURL}#check-a-build">`);
  });
});

describe('readPrompts', () => {
  it('reads each install-prompt-<harness>.md, by harness', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'site-'));
    try {
      writeFileSync(path.join(dir, 'install-prompt-claude-code.md'), 'Claude Code’s');
      writeFileSync(path.join(dir, 'install-prompt-codex.md'), 'Codex’s');
      writeFileSync(path.join(dir, 'install.sh'), '#!/bin/sh');
      expect(readPrompts(dir)).toEqual({ 'claude-code': 'Claude Code’s', codex: 'Codex’s' });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('inlineWordmark', () => {
  it("puts both schemes' wordmarks in place of the placeholder, hidden from assistive tech and with no style attribute", () => {
    const wordmark = (fill: string) =>
      `<svg viewBox="0 0 2 1"><g fill="${fill}"><path d="M0 0"/></g><g class="marker" style="mix-blend-mode:multiply"><svg x="0"><path class="upper"/></svg></g></svg>\n`;
    expect(inlineWordmark('<span>%WORDMARK%</span>', wordmark('#111'), wordmark('#eee'))).toBe(
      '<span>' +
        '<svg aria-hidden="true" class="light" viewBox="0 0 2 1"><g fill="#111"><path d="M0 0"/></g><g class="marker"><svg x="0"><path class="upper"/></svg></g></svg>' +
        '<svg aria-hidden="true" class="dark" viewBox="0 0 2 1"><g fill="#eee"><path d="M0 0"/></g><g class="marker"><svg x="0"><path class="upper"/></svg></g></svg>' +
        '</span>',
    );
  });

  it('fails on a page with no placeholder for it', () => {
    expect(() => inlineWordmark('<span></span>', '<svg></svg>', '<svg></svg>')).toThrow('%WORDMARK%');
  });
});

describe('fillScript', () => {
  it("has the script download from the public repo's releases", () => {
    const script = "#!/bin/sh\nreleases='%PUBLIC_REPO_URL%/releases'\n";
    expect(fillScript(script, 'https://github.example/owner/repo')).toBe("#!/bin/sh\nreleases='https://github.example/owner/repo/releases'\n");
  });

  it('fails on a script with no repo to fill', () => {
    expect(() => fillScript('#!/bin/sh\n', 'https://github.example/owner/repo')).toThrow('%PUBLIC_REPO_URL%');
  });
});
