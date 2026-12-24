import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig, transformWithEsbuild, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { configDefaults } from 'vitest/config';

import { shippedPackages } from './shippedPackages';
import { ProtocolVersion } from './src/protogen/shit/channel/v1/version_pb';

// A colour of tokens.css, of the light theme, declared first, or of the dark one, in its media query.
export function token(name: string, scheme: 'light' | 'dark'): string {
  const css = readFileSync(new URL('./src/tokens.css', import.meta.url), 'utf8');
  const [light, dark] = css.split('@media (prefers-color-scheme: dark)');
  const value = (scheme === 'light' ? light : dark)?.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})\\b`, 'i'))?.[1];
  if (!value) throw new Error(`tokens.css has no ${scheme} --${name}`);
  return value;
}

// The build's id, which the frame tells the page (src/build.ts): a hash of what the app is built from, so
// the same sources build the same files.
export function buildId(): string {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const sources = readdirSync(join(dir, 'src'), { recursive: true, encoding: 'utf8' }).map((f) => join('src', f));
  const hash = createHash('sha256');
  for (const f of ['package-lock.json', 'vite.config.ts', 'index.html', 'frame.html', ...sources.sort()]) {
    const path = join(dir, f);
    if (statSync(path).isFile()) hash.update(f).update(readFileSync(path));
  }
  return hash.digest('hex').slice(0, 16);
}

// The page's own files: its entry and everything it imports, with their styles and fonts. The frame's
// chunks, Mermaid's among them, aren't: the worker never serves the frame.
function pageFiles(): { plugin: Plugin; files: Set<string> } {
  const files = new Set<string>();
  const plugin: Plugin = {
    name: 'page-files',
    apply: 'build',
    generateBundle(_, bundle) {
      const visit = (name: string) => {
        const chunk = bundle[name];
        if (files.has(name) || chunk?.type !== 'chunk') return;
        files.add(name);
        chunk.viteMetadata?.importedCss.forEach((f) => files.add(f));
        chunk.viteMetadata?.importedAssets.forEach((f) => files.add(f));
        [...chunk.imports, ...chunk.dynamicImports].forEach(visit);
      };
      const main = Object.values(bundle).find((c) => c.type === 'chunk' && c.isEntry && c.name === 'main');
      if (!main) throw new Error('no main entry');
      visit(main.fileName);
    },
  };
  return { plugin, files };
}

// The line the app is built for, the protocol number it speaks: it is served under /v/<line>/ and built
// into dist/v/<line>/, apart from the root's files, so a line's app can be kept and served as built.
const LINE: number = ProtocolVersion.CURRENT;
const DIST = fileURLToPath(new URL('./dist', import.meta.url));

// The origin's own files, outside any line, in dist/: the manifest, its icons and the favicon, one set
// for the whole origin so the installed app stays one app whatever line it runs, and the root's service
// worker (src/rootWorker.ts), compiled alone. The page links the manifest; the frame, whose policy
// allows none, isn't one to install.
function rootFiles(manifest: object): Plugin {
  return {
    name: 'root-files',
    apply: 'build',
    // The build empties only the line's directory.
    buildStart: () => rmSync(DIST, { recursive: true, force: true }),
    transformIndexHtml: (_, ctx) =>
      ctx.filename.endsWith('/index.html') ? [{ tag: 'link', attrs: { rel: 'manifest', href: '/manifest.webmanifest' }, injectTo: 'head' }] : [],
    async writeBundle() {
      cpSync(fileURLToPath(new URL('./public', import.meta.url)), DIST, { recursive: true });
      writeFileSync(join(DIST, 'manifest.webmanifest'), JSON.stringify(manifest));
      const source = fileURLToPath(new URL('./src/rootWorker.ts', import.meta.url));
      const { code } = await transformWithEsbuild(readFileSync(source, 'utf8'), source, { format: 'iife', minify: true, target: 'es2022' });
      writeFileSync(join(DIST, 'sw.js'), code);
    },
  };
}

// The installed app's status bar takes the paper of the phone's scheme from these; the manifest's own
// colours are the light ones, with the dark ones in `user_preferences`.
const themeColors: Plugin = {
  name: 'theme-colors',
  transformIndexHtml: (_, ctx) =>
    ctx.filename.endsWith('/index.html')
      ? (['light', 'dark'] as const).map((scheme) => ({
          tag: 'meta',
          attrs: { name: 'theme-color', content: token('paper', scheme), media: `(prefers-color-scheme: ${scheme})` },
          injectTo: 'head',
        }))
      : [],
};

// `--mode demo` builds the landing page's demo instead of the app, into a directory the daemon doesn't
// embed.
export default defineConfig(({ mode }) => {
  const demo = mode === 'demo';
  const page = pageFiles();
  const manifest = {
    name: 'S.H.I.T.',
    short_name: 'S.H.I.T.',
    description: 'Review what your coding agent writes like a shared document.',
    // The browser knows the installed app by its id, the same for every line, so a line's page never
    // offers to install another app.
    id: '/',
    // The root, outside any line: it redirects to the latest, or the root's worker does offline
    // (src/rootWorker.ts).
    start_url: '/',
    display: 'standalone',
    background_color: token('paper', 'light'),
    theme_color: token('paper', 'light'),
    lang: 'en',
    scope: '/',
    // The manifest's own dark colours (Chrome's `user_preferences`).
    user_preferences: { color_scheme_dark: { theme_color: token('paper', 'dark'), background_color: token('paper', 'dark') } },
    // Made by `make brand`.
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
  const pwa = VitePWA({
    strategies: 'injectManifest',
    srcDir: 'src',
    filename: 'sw.ts',
    // The page registers it from its bundle (NewVersion.tsx): the policy runs no inline script.
    injectRegister: false,
    registerType: 'prompt',
    // The manifest is the root's (rootFiles), not the line's.
    manifest: false,
    injectManifest: {
      buildPlugins: { vite: [shippedPackages('worker')] },
      globPatterns: ['**/*.{html,js,css,svg,woff2}'],
      manifestTransforms: [
        (entries) => ({
          manifest: entries.filter(({ url }) => (url.startsWith('assets/') ? page.files.has(url) : url !== 'frame.html')),
          warnings: [],
        }),
      ],
    },
  });
  return {
    // The demo keeps its own base: the site it is merged into serves it.
    base: demo ? undefined : `/v/${LINE}/`,
    // The site the demo is merged into installs nothing.
    plugins: demo ? [react(), shippedPackages('demo')] : [react(), shippedPackages('app'), page.plugin, pwa, rootFiles(manifest), themeColors],
    // The site the demo is merged into has its own, and the app's are the root's (rootFiles).
    publicDir: false,
    define: { __BUILD__: JSON.stringify(buildId()) },
    build: {
      outDir: demo ? 'dist-demo' : `dist/v/${LINE}`,
      // Inlined assets would need a looser content security policy than the daemon serves.
      assetsInlineLimit: 0,
      rollupOptions: {
        // The page, and the sandboxed frame docs render in.
        input: { [demo ? 'demo' : 'main']: demo ? 'demo.html' : 'index.html', frame: 'frame.html' },
      },
      // Mermaid's diagram types load on demand, a few of them over 500 kB.
      chunkSizeWarningLimit: 2000,
    },
    server: {
      // The daemon's other headers (internal/webserver) would block the dev server's inline scripts.
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "frame-ancestors 'self'",
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: './src/setupTests.ts',
      // Vitest doesn't give tests the build's base, which the app reads its paths from (src/appPages.ts).
      env: { BASE_URL: `/v/${LINE}/` },
      // Each file in a fresh vm context of a long-lived worker, rather than a fresh process: most of the
      // suite's time was Node loading and compiling the same modules again for every file. The context's
      // globals are jsdom's window, and what Node's builtins (structuredClone among them) return belongs to
      // the worker's realm, so a test checks such a value by its type tag, not with instanceof. The same goes
      // for the app's code: an error from Node's builtins (crypto.subtle, fetch) isn't instanceof Error, so a
      // test that needs the app's branch for an Error throws one made in the test.
      pool: 'vmThreads',
      // Past a third of the cores the suite took no less time, and its CPU time doubled: more workers only
      // share the cores, and slow their clock.
      maxWorkers: '33%',
      exclude: [...configDefaults.exclude, 'e2e/**/*.spec.ts'],
    },
  };
});
