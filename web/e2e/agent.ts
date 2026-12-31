import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import { bin, dirsEnv } from './daemon';

// The agent's side of a review, run with the binary against the shared daemon, as a coding agent's
// harness runs it.

function env(): NodeJS.ProcessEnv {
  return dirsEnv(process.env.SHIT_E2E_RUNTIME_DIR!);
}

// Runs an agent command, such as `shit finish`, and returns what it printed.
export function shit(...args: string[]): Promise<string> {
  return shitWith(env(), ...args);
}

// Runs an agent command against the daemon env points at (Daemon.env).
export async function shitWith(env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(bin, args, { env });
  return stdout;
}

export interface Background {
  // Stops the command, as a harness stops a background command; rejects if it had already exited.
  stop: () => Promise<void>;
  // Whether the command is still running.
  running: () => boolean;
  // What the command printed, once it has exited.
  printed: Promise<string>;
}

// Starts an agent command in the background, as a harness runs `shit wait`.
export function background(...args: string[]): Background {
  return backgroundWith(env(), ...args);
}

// Starts an agent command in the background against the daemon env points at (Daemon.env).
export function backgroundWith(env: NodeJS.ProcessEnv, ...args: string[]): Background {
  const p = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (chunk) => (stdout += chunk));
  p.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise<void>((resolve) => p.on('close', () => resolve()));
  return {
    running: () => p.exitCode === null && p.signalCode === null,
    printed: exited.then(() => stdout),
    stop: async () => {
      if (p.exitCode !== null) throw new Error(`shit ${args.join(' ')} exited with ${p.exitCode}: ${stderr}`);
      p.kill('SIGTERM');
      await exited;
    },
  };
}

interface McpResponse {
  id: number;
  result?: { content: { type: string; text: string }[]; isError?: boolean };
  error?: { message: string };
}

// `shit mcp`, driven over its stdin and stdout as an MCP client, the way a harness starts it for an agent
// session.
export class McpSession {
  private next = 1;
  private readonly pending = new Map<number, (res: McpResponse) => void>();
  private readonly exited: Promise<void>;

  private constructor(private readonly p: ChildProcessWithoutNullStreams) {
    this.exited = new Promise((resolve) => p.on('close', () => resolve()));
    createInterface({ input: p.stdout }).on('line', (line) => {
      const res = JSON.parse(line) as McpResponse;
      this.pending.get(res.id)?.(res);
      this.pending.delete(res.id);
    });
  }

  // Starts a session whose working directory is dir, against the daemon daemonEnv points at (Daemon.env),
  // the shared one by default, with the flags a harness integration adds, such as --agent-name.
  static async start(dir: string, daemonEnv = env(), flags: string[] = []): Promise<McpSession> {
    const s = new McpSession(spawn(bin, ['mcp', '--dir', dir, ...flags], { env: daemonEnv }));
    s.p.stderr.pipe(process.stderr);
    await s.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
    s.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return s;
  }

  // Shares the doc at path with share_doc and returns the review's handle.
  async share(path: string): Promise<string> {
    return (await this.shareLink(path)).handle;
  }

  // Shares the doc at path with share_doc and returns the review's handle and the link to show the user.
  async shareLink(path: string): Promise<{ handle: string; link: string }> {
    const res = await this.call('tools/call', { name: 'share_doc', arguments: { path } });
    const text = res.result?.content[0]?.text ?? '';
    const handle = text.match(/ as review (\S+)\.$/m)?.[1];
    const link = text.match(/^Link: (\S+)$/m)?.[1];
    if (res.result?.isError || !handle || !link) throw new Error(`share_doc ${path}: ${text}`);
    return { handle, link };
  }

  // Ends the session as a harness does: closes the server's stdin and waits for it to exit.
  async close(): Promise<void> {
    this.p.stdin.end();
    await this.exited;
  }

  private async call(method: string, params: object): Promise<McpResponse> {
    const id = this.next++;
    const answered = new Promise<McpResponse>((resolve, reject) => {
      this.pending.set(id, resolve);
      this.exited.then(() => reject(new Error(`shit mcp exited before answering ${method}`)));
    });
    this.send({ jsonrpc: '2.0', id, method, params });
    const res = await answered;
    if (res.error) throw new Error(`${method}: ${res.error.message}`);
    return res;
  }

  private send(message: object): void {
    this.p.stdin.write(JSON.stringify(message) + '\n');
  }
}
