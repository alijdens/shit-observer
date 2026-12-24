import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { dirsEnv } from './daemon';

// The dev build (SHIT_DEV_BIN, else the one `make build-dev` writes) pairs the page's browser on the
// shared daemon's database, as pairing will.
export const devBin = process.env.SHIT_DEV_BIN ?? path.resolve(import.meta.dirname, '../../bin/shit-dev');

// Runs `shit dev` of the dev build bin on the daemon env points at.
export async function devOf(bin: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(bin, ['dev', ...args], { env });
  return stdout;
}

export function dev(...args: string[]): Promise<string> {
  return devOf(devBin, dirsEnv(process.env.SHIT_E2E_RUNTIME_DIR!), ...args);
}

// Pairs the browser whose static public key (base64) is given, with run's daemon, else the shared one, and
// returns what `shit dev pair` printed by name, such as the instance key.
export async function pair(key: string, run: (...args: string[]) => Promise<string> = dev): Promise<Record<string, string>> {
  return Object.fromEntries(
    (await run('pair', key))
      .trim()
      .split('\n')
      .map((line) => line.split(': ')),
  );
}
