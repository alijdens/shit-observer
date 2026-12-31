// The loopback transport: the channel's frames as binary WebSocket messages to the daemon's endpoint,
// the browser's counterpart of internal/connections'.
import { source } from './bytes';
import { TransportClosedError, type Transport } from './session';

// Every URL names the instance by its id, so one origin, a relay's, serves many instances.
// origin defaults to the one the app was served
// from.

// The instance's channel endpoint.
export function channelURL(id: string, origin: string = location.origin): string {
  return socketURL(origin, `/i/${id}/channel`);
}

// The instance's endpoint for pairing handshakes.
export function pairingURL(id: string, origin: string = location.origin): string {
  return socketURL(origin, `/i/${id}/pair/channel`);
}

// The instance's endpoint for the joins of the reviews it shares.
export function joinURL(id: string, origin: string = location.origin): string {
  return socketURL(origin, `/i/${id}/join/channel`);
}

function socketURL(origin: string, path: string): string {
  const url = new URL(path, origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

// Opens a WebSocket to url and resolves with its transport once it is open.
export function openWebSocket(url: string): Promise<WebSocketTransport> {
  const ws = new WebSocket(url);
  const t = new WebSocketTransport(ws);
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(t));
    ws.addEventListener('close', (e: CloseEvent) =>
      reject(new TransportClosedError(`WebSocket to ${url} closed before it opened (${e.code})`, e.code)),
    );
  });
}

// Carries one frame per binary message. A text message ends it, as it does on the daemon's side.
export class WebSocketTransport implements Transport {
  private frames: Uint8Array[] = [];
  private waiting: { resolve: (f: Uint8Array) => void; reject: (err: Error) => void }[] = [];
  private error: Error | null = null;

  constructor(private readonly ws: WebSocket) {
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('message', (e: MessageEvent) => {
      if (typeof e.data === 'string') {
        this.close();
        return;
      }
      const f = new Uint8Array(e.data as ArrayBuffer);
      const w = this.waiting.shift();
      if (w) w.resolve(f);
      else this.frames.push(f);
    });
    ws.addEventListener('close', (e: CloseEvent) => this.end(new TransportClosedError(`WebSocket closed (${e.code})`, e.code)));
  }

  async send(frame: Uint8Array): Promise<void> {
    if (this.error) throw this.error;
    this.ws.send(source(frame));
  }

  // The frames that came before the peer closed are received first: an instance closes right after its
  // last message, which can arrive before anyone asked for it.
  receive(): Promise<Uint8Array> {
    const f = this.frames.shift();
    if (f) return Promise.resolve(f);
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  close(): void {
    this.frames = [];
    this.end(new TransportClosedError('transport closed'));
    this.ws.close();
  }

  // Rejects every receive from now on, but of the frames already received, and the pending ones.
  private end(err: Error): void {
    if (this.error) return;
    this.error = err;
    for (const w of this.waiting.splice(0)) w.reject(err);
  }
}
