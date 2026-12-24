import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, type Page } from '@playwright/test';

import { api, spawnServing, type Daemon } from './daemon';

// The relay under test (SHIT_RELAY_BIN, else the one `make relay` writes).
const relayBin = process.env.SHIT_RELAY_BIN ?? path.resolve(import.meta.dirname, '../../bin/shit-relay');

// A loopback port nothing listens on now. A relay restarted on it is the one the daemon's config names.
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export interface Relay {
  // Ends the relay; once ended, it resolves at once.
  stop: () => Promise<void>;
}

// Starts shit-relay on port of loopback, its app at http://127.0.0.1:<port>, with flags besides those, and
// resolves once it listens.
export async function launchRelay(port: number, flags: string[] = []): Promise<Relay> {
  const { end } = await spawnServing('shit-relay', relayBin, ['--listen', `127.0.0.1:${port}`, ...flags], process.env, (line) =>
    line.includes('msg="relay listening"') ? true : undefined,
  );
  return { stop: end };
}

// Pairs the page with daemon through the relay at origin, by the real flow: an offer's link, and its
// approval.
export async function pairThroughRelay(page: Page, daemon: Daemon, origin: string) {
  const { id: offer, link } = await api<{ id: string; link: string }>(daemon, 'POST', '/pairings');
  expect(new URL(link).origin).toBe(origin);
  await page.goto(link);
  const code = page.getByLabel('Code');
  await expect(code).toHaveText(/^[0-9]{4}$/);
  const { requests } = await api<{ requests: { code: string; address: string }[] }>(daemon, 'GET', `/pairings/${offer}`);
  expect(requests).toEqual([expect.objectContaining({ code: await code.textContent(), address: '127.0.0.1' })]);
  await api(daemon, 'POST', '/pairings/approve', { code: await code.textContent() });
  await expect(page.getByRole('heading', { name: 'Paired' })).toBeVisible();
}

// Shares a plan for review on daemon, with its file in a new directory, which cleanup removes, from a new agent
// connection.
export async function sharePlan(
  daemon: Daemon,
  origin: string,
  cleanup: (() => unknown)[],
  // Files to write in the working directory, given its path, plan.md among them in place of the plan's.
  files: (work: string) => Record<string, string> = () => ({}),
): Promise<{ handle: string; link: string; connection: string }> {
  const work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
  cleanup.push(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(path.join(work, 'plan.md'), '# Plan\n\nWe keep sessions in Redis for speed.\n\nThe cache expires after an hour.\n');
  for (const [name, content] of Object.entries(files(work))) {
    mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
    writeFileSync(path.join(work, name), content);
  }
  const { connection } = await api<{ connection: string }>(daemon, 'POST', '/agents', {});
  const review = await api<{ handle: string; link: string }>(daemon, 'POST', '/reviews', {
    working_dir: work,
    path: 'plan.md',
    agent_connection: connection,
  });
  expect(new URL(review.link).origin).toBe(origin);
  return { ...review, connection };
}
