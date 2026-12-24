import { createReadStream, statSync } from 'node:fs';
import { createServer, type OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

export interface StaticServer {
  url: string;
  close: () => Promise<void>;
}

// Serves the files under root on a free port of the loopback, with the headers headers gives for each
// path, as a static host would.
export async function serveStatic(root: string, headers: (urlPath: string) => OutgoingHttpHeaders): Promise<StaticServer> {
  const server = createServer((req, res) => {
    let urlPath = path.posix.normalize(decodeURIComponent(new URL(req.url!, 'http://x').pathname));
    if (urlPath.endsWith('/')) urlPath += 'index.html';
    const file = path.join(root, urlPath);
    if (!file.startsWith(root + path.sep) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', ...headers(urlPath) });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      // A page's service worker may still be fetching the app to cache it when the test is done with the
      // server: the browser's connections stay open through those fetches, and then until the server's
      // keep-alive timeout, which close alone waits for.
      server.closeAllConnections();
    });
  return { url: `http://127.0.0.1:${port}`, close };
}
