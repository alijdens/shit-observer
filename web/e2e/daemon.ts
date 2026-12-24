import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { bundlePages } from './bundle';

// The binary under test (SHIT_BIN, else the one `make build` writes).
export const bin = process.env.SHIT_BIN ?? path.resolve(import.meta.dirname, '../../bin/shit');

export interface Daemon {
  // The origin browsers reach it at: its web app's, or its relay's.
  url: string;
  // The environment that points a command at this daemon (dirsEnv).
  env: NodeJS.ProcessEnv;
  // Ends the daemon and removes its directories.
  stop: () => Promise<void>;
  // Ends the daemon and keeps its directories, so that start runs the same instance again.
  kill: () => Promise<void>;
  // Starts the daemon again after kill, and resolves once it serves: the same binary, or another on the
  // same data, as an update does.
  start: (other?: string) => Promise<void>;
}

export interface DaemonOptions {
  // The relay the daemon's config names, such as http://127.0.0.1:7340; without one, it serves the web app
  // on port.
  relay?: string;
  // The port the daemon's web app is served on, so that a restarted daemon keeps the page's origin and
  // the browser's keys; a free one the system picks without it.
  port?: number;
  // Added to the daemon's environment.
  env?: NodeJS.ProcessEnv;
  // The binary to run, else the one under test.
  bin?: string;
}

// The environment that points a command at the daemon whose directories are under root: its socket, its
// data directory and its config, so none reads the developer's.
export function dirsEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    XDG_RUNTIME_DIR: root,
    TMPDIR: root,
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    // macOS has no XDG config dir: its config dir is in HOME.
    ...(process.platform === 'darwin' ? { HOME: path.join(root, 'home') } : {}),
  };
}

export interface Served<T> {
  // What served read from the line that said the process serves.
  value: T;
  // Ends the process, if it hasn't ended, and resolves once it has.
  end: () => Promise<void>;
}

// Runs a server, named name in errors, and resolves once served returns something for a line of its
// stderr, within 10 seconds.
export async function spawnServing<T>(
  name: string,
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  served: (line: string) => T | undefined,
): Promise<Served<T>> {
  const p = spawn(command, args, { env, stdio: ['ignore', 'inherit', 'pipe'] });
  const exited = new Promise<number | null>((resolve) => p.on('exit', resolve));
  const end = async () => {
    // A process that never started, its binary missing, never exits.
    if (p.pid === undefined) return;
    if (p.exitCode === null && p.signalCode === null) p.kill('SIGTERM');
    await exited;
  };
  try {
    const value = await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name} not serving after 10 s`)), 10_000);
      p.on('error', reject);
      exited.then((code) => reject(new Error(`${name} exited with ${code}`)));
      createInterface({ input: p.stderr }).on('line', (line) => {
        const v = served(line);
        if (v !== undefined) {
          clearTimeout(timer);
          resolve(v);
        }
      });
    });
    return { value, end };
  } catch (err) {
    await end();
    throw err;
  }
}

// Starts the binary's daemon with a socket, a data directory and a config of its own. On a relay, it
// serves once registered with it.
export async function launchDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'shit-e2e-'));
  const env = { ...dirsEnv(runtimeDir), ...opts.env };
  const configDir =
    process.platform === 'darwin'
      ? path.join(env.HOME!, 'Library', 'Application Support', 'shit')
      : path.join(env.XDG_CONFIG_HOME!, 'shit');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, 'config.toml'), opts.relay ? `relay = "${opts.relay}"\n` : `port = ${opts.port ?? 0}\n`);
  const run = (command = opts.bin ?? bin) =>
    spawnServing('daemon', command, ['daemon', 'run'], env, (line) =>
      opts.relay ? (line.includes('relay connected relay=') ? opts.relay : undefined) : line.match(/web app listening url=(\S+)/)?.[1],
    );
  const remove = () => rmSync(runtimeDir, { recursive: true, force: true });

  let running: Served<string>;
  try {
    running = await run();
  } catch (err) {
    remove();
    throw err;
  }
  return {
    url: running.value,
    env,
    stop: async () => {
      await running.end();
      remove();
    },
    kill: () => running.end(),
    start: async (other) => {
      running = await run(other);
    },
  };
}

// Calls d's local API, as the CLI does, and returns the response's JSON, undefined when it has no body.
export function api<T>(d: Daemon, method: string, route: string, body?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: path.join(d.env.XDG_RUNTIME_DIR!, 'shit', 'daemon.sock'),
        path: route,
        method,
        headers: { 'Content-Type': 'application/json' },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () =>
          res.statusCode! < 300 ? resolve(data ? JSON.parse(data) : undefined) : reject(new Error(`${method} ${route}: ${res.statusCode} ${data}`)),
        );
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

// Starts the daemon most tests share and points them at it through SHIT_E2E_URL, at the directory its
// directories are under (dirsEnv) through SHIT_E2E_RUNTIME_DIR, and at its local API's socket through
// SHIT_E2E_SOCKET, which the workers inherit. Bundles the page scripts under that directory, at
// SHIT_E2E_PAGES (bundle.ts).
export default async function startDaemon() {
  const d = await launchDaemon();
  process.env.SHIT_E2E_URL = d.url;
  process.env.SHIT_E2E_RUNTIME_DIR = d.env.XDG_RUNTIME_DIR;
  process.env.SHIT_E2E_SOCKET = path.join(d.env.XDG_RUNTIME_DIR!, 'shit', 'daemon.sock');
  process.env.SHIT_E2E_PAGES = path.join(d.env.XDG_RUNTIME_DIR!, 'e2e-pages');
  try {
    await bundlePages(process.env.SHIT_E2E_PAGES);
  } catch (err) {
    await d.stop();
    throw err;
  }
  return d.stop;
}
