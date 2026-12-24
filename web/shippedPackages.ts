// Records the npm packages a build bundles, in shipped/<bundle>.json, for the notices of what ships
// (release/notices). Taken from the bundle rather than package.json: some development dependencies end up in it
// (workbox, Vite's helpers), and many dependencies don't.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Plugin } from 'vite';

const WEB = fileURLToPath(new URL('.', import.meta.url));
const MODULES = 'node_modules/';

interface Shipped {
  // The directories of the packages, from web/.
  packages: string[];
  // The packages that one of those carries inside its own files, by its source maps and the comments a bundler leaves,
  // as name@version, or the name alone where they don't say the version. Those that neither says are in
  // release/notices/carried.go, by hand.
  inlined: string[];
  // The copyright comments in the bundled files of a package, by its directory: some credit others.
  comments: Record<string, string[]>;
}

// The code the bundler adds, which is in no file of a package.
const VIRTUAL: [prefix: string, pkg: string][] = [
  ['\0vite/', 'vite'],
  ['/@vite-plugin-pwa/', 'vite-plugin-pwa'],
];

function packageName(path: string): string {
  const [first = '', second = ''] = path.split('/');
  return first.startsWith('@') ? `${first}/${second}` : first;
}

// Rollup's plugin for CommonJS, which Vite holds a copy of, adds these.
const COMMONJS_HELPERS = /^\0commonjs(Helpers\.js|-dynamic-modules)$/;

const fileOf = (id: string) => id.replace(/^\0/, '').replace(/\?.*$/, '');

// The directory from web/ of the package a module is in, or undefined for the app's own.
export function packageOf(id: string, web = WEB): string | undefined {
  const virtual = VIRTUAL.find(([prefix]) => id.startsWith(prefix));
  if (virtual) return MODULES + virtual[1];
  const file = fileOf(id);
  const at = file.lastIndexOf(MODULES);
  if (at >= 0) return relative(web, file.slice(0, at) + MODULES + packageName(file.slice(at + MODULES.length))).split(sep).join('/');
  if (file.startsWith(dirname(web) + sep)) return undefined;
  throw new Error(`the bundle holds ${JSON.stringify(id)}, of no package known: add it to VIRTUAL in web/shippedPackages.ts`);
}

// The packages in the paths of a bundled file's sources. A path of pnpm's, which mermaid is built with, says the version.
export function inlinedIn(sources: string[]): string[] {
  const found = new Set<string>();
  for (const source of sources) {
    const at = source.lastIndexOf(MODULES);
    if (at < 0) continue;
    const name = packageName(source.slice(at + MODULES.length));
    const pnpm = source.match(/node_modules\/\.pnpm\/([^/]+)\/node_modules\//)?.[1];
    const version = pnpm?.slice(name.length + 1).match(/^[^_(]+/)?.[0];
    found.add(version ? `${name}@${version}` : name);
  }
  return [...found];
}

// The paths in the comments a bundler leaves before each file it bundles. A map can lack one: a file bundled twice has
// the paths of its first bundle there.
export function pathComments(code: string): string[] {
  return [...code.matchAll(/^[ \t]*\/\/ (\S*node_modules\/\S+)$/gm)].map(([, path = '']) => path);
}

function inlinedBy(id: string): string[] {
  const file = fileOf(id);
  if (!existsSync(file)) return [];
  const map = `${file}.map`;
  const sources = existsSync(map) ? (JSON.parse(readFileSync(map, 'utf8')) as { sources: string[] }).sources : [];
  return inlinedIn([...sources, ...pathComments(readFileSync(file, 'utf8'))]);
}

// The comments of a file that hold a copyright notice, without their marks.
export function copyrightComments(code: string): string[] {
  const comments = code.match(/\/\*[\s\S]*?\*\/|(?:^[ \t]*\/\/.*\n?)+/gm) ?? [];
  const text = (comment: string) =>
    comment
      .replace(/^\/\*[*!]?|\*\/$/g, '')
      .split('\n')
      .map((line) => line.replace(/^\s*(\/\/|\*)? ?/, '').trimEnd())
      .join('\n')
      .trim();
  // A name or a year after the word: not a comment about the symbol.
  return comments.filter((c) => /[Cc]opyright:?\s+(\([Cc]\)\s*)?(\d{4}|[A-Z])/.test(c)).map(text);
}

export function shippedPackages(bundle: string): Plugin {
  return {
    name: 'shipped-packages',
    apply: 'build',
    generateBundle(_, files) {
      const packages = new Set<string>();
      const inlined = new Set<string>();
      const comments = new Map<string, Set<string>>();
      const add = (id: string, code: string | null = null) => {
        if (COMMONJS_HELPERS.test(id)) {
          inlined.add('@rollup/plugin-commonjs');
          return;
        }
        const pkg = packageOf(id);
        if (!pkg) return;
        for (const comment of copyrightComments(code ?? '')) comments.set(pkg, (comments.get(pkg) ?? new Set()).add(comment));
        packages.add(pkg);
        inlinedBy(id).forEach((name) => inlined.add(name));
      };
      for (const file of Object.values(files)) {
        if (file.type === 'asset') {
          file.originalFileNames.forEach((name) => add(join(WEB, name)));
          continue;
        }
        for (const [id, module] of Object.entries(file.modules)) {
          // A stylesheet's rules leave the chunk for a file of their own.
          if (module.renderedLength > 0 || /\.css(\?|$)/.test(id)) add(id, module.code);
        }
      }
      const shipped: Shipped = {
        packages: [...packages].sort(),
        inlined: [...inlined].sort(),
        comments: Object.fromEntries([...comments].sort(([a], [b]) => (a < b ? -1 : 1)).map(([pkg, texts]) => [pkg, [...texts].sort()])),
      };
      mkdirSync(join(WEB, 'shipped'), { recursive: true });
      writeFileSync(join(WEB, 'shipped', `${bundle}.json`), `${JSON.stringify(shipped, null, 2)}\n`);
    },
  };
}
