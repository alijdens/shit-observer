// The landing page, built by `make site` into site/dist with the demo
// (web/dist-demo) merged in. Run with web's Vite: it imports nothing but types from packages, which
// resolve from web/node_modules for tsc only.
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Plugin, UserConfig } from 'vite';

import { shippedPackages } from '../web/shippedPackages';

const root = fileURLToPath(new URL('.', import.meta.url));
const demo = fileURLToPath(new URL('../web/dist-demo', import.meta.url));

// The pages beside the landing page, each served at its name, without .html: a static host serves a file at
// its exact path.
const PAGES = ['privacy', 'terms'];

// The frame's policy as the daemon sends it (internal/webserver/guard.go), which the relay's test
// (cmd/shit-relay, TestServesTheSiteAndTheAppEachOnItsHost) compares against the daemon's.
const FRAME_POLICY =
  "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; " +
  "font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

// In the format static hosts read from a _headers file, which the relay applies (internal/webserver/site.go).
// The sandboxed frame, whose origin is opaque, loads the demo's scripts and styles as cross-origin requests.
// The install script is read as text, and revalidated so a deploy shows at once, as the redirects at
// /download/latest/ are.
// The pages in PAGES have no extension to tell their type by.
const HEADERS = `/assets/*
  Access-Control-Allow-Origin: *

${PAGES.map((page) => `/${page}\n  Content-Type: text/html; charset=utf-8\n`).join('\n')}
/frame.html
  Content-Security-Policy: ${FRAME_POLICY}

/install.sh
  Content-Type: text/plain; charset=utf-8
  Cache-Control: no-cache
`;

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// prompts holds each harness's install prompt, by the name `%INSTALL_PROMPT:<harness>%` places it with.
export function fillPage(html: string, prompts: Record<string, string>, installURL: string, publicRepoURL: string): string {
  let page = html;
  for (const [harness, prompt] of Object.entries(prompts)) {
    page = page.replaceAll(`%INSTALL_PROMPT:${harness}%`, escape(prompt.trim()));
  }
  page = page.replaceAll('%INSTALL_URL%', escape(installURL));
  page = page.replaceAll('%PUBLIC_REPO_URL%', escape(publicRepoURL));
  // The link preview's og:url and og:image must be absolute.
  page = page.replaceAll('%SITE_ORIGIN%', escape(new URL(installURL).origin));
  if (/%(INSTALL|SITE|PUBLIC)_/.test(page)) throw new Error('a page of site/ has a placeholder the build doesn’t fill');
  return page;
}

// Each install-prompt-<harness>.md in site/, by harness.
export function readPrompts(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir)
      .map((file) => file.match(/^install-prompt-(.+)\.md$/))
      .filter((m) => m !== null)
      .map((m) => [m[1], readFileSync(`${dir}/${m[0]}`, 'utf8')]),
  );
}

// The nav's wordmark, inlined rather than an <img> so the stylesheet can draw its passes in, as the app's
// Logo.tsx inlines it: both schemes', the stylesheet showing one, without the style attributes the page's
// policy blocks.
export function inlineWordmark(html: string, light: string, dark: string): string {
  const inline = (svg: string, scheme: string) =>
    svg.trim().replace('<svg ', `<svg aria-hidden="true" class="${scheme}" `).replace(/ style="[^"]*"/g, '');
  if (!html.includes('%WORDMARK%')) throw new Error('a page of site/ has no %WORDMARK% to fill');
  return html.replace('%WORDMARK%', inline(light, 'light') + inline(dark, 'dark'));
}

// The script downloads from the public repo's releases.
export function fillScript(script: string, publicRepoURL: string): string {
  if (!script.includes("releases='%PUBLIC_REPO_URL%/")) throw new Error('site/install.sh has no %PUBLIC_REPO_URL% to fill');
  return script.replace("releases='%PUBLIC_REPO_URL%/", `releases='${publicRepoURL}/`);
}

function landing(installURL: string, publicRepoURL: string): Plugin {
  const prompts = readPrompts(root);
  const script = fillScript(readFileSync(`${root}/install.sh`, 'utf8'), publicRepoURL);
  const brand = (file: string) => readFileSync(`${root}/../web/src/brand/${file}`, 'utf8');
  return {
    name: 'landing',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) =>
        fillPage(inlineWordmark(html, brand('wordmark-light.svg'), brand('wordmark-dark.svg')), prompts, installURL, publicRepoURL),
    },
    closeBundle() {
      if (!existsSync(`${demo}/demo.html`)) throw new Error('no demo to merge: `make demo` builds it');
      cpSync(demo, `${root}/dist`, { recursive: true });
      for (const page of PAGES) renameSync(`${root}/dist/${page}.html`, `${root}/dist/${page}`);
      writeFileSync(`${root}/dist/_headers`, HEADERS);
      writeFileSync(`${root}/dist/install.sh`, script, { mode: 0o755 });
    },
  };
}

export default (): UserConfig => {
  const installURL = process.env.INSTALL_URL;
  const publicRepoURL = process.env.PUBLIC_REPO_URL;
  if (!installURL || !publicRepoURL) throw new Error('INSTALL_URL or PUBLIC_REPO_URL is unset: `make site` sets them');
  return {
    root,
    plugins: [landing(installURL, publicRepoURL), shippedPackages('site')],
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      // As the demo: inlined assets would need a looser policy than the page's.
      assetsInlineLimit: 0,
      rollupOptions: { input: ['index', ...PAGES].map((page) => `${root}/${page}.html`) },
    },
  };
};
