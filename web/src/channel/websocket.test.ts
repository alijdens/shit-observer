// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { channelURL, joinURL, openWebSocket, pairingURL, WebSocketTransport } from './websocket';

// The browser WebSocket's side the transport uses, with the peer driven by the test.
class FakeSocket extends EventTarget {
  static last: FakeSocket;
  readyState: number = WebSocket.CONNECTING;
  binaryType = 'blob';
  sent: Uint8Array[] = [];

  constructor(readonly url = '') {
    super();
    FakeSocket.last = this;
  }

  send(data: Uint8Array): void {
    expect(this.readyState).toBe(WebSocket.OPEN);
    this.sent.push(new Uint8Array(data));
  }

  close(): void {
    this.peerClose(1005);
  }

  open(): this {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
    return this;
  }

  peerSend(data: ArrayBuffer | string): void {
    this.dispatchEvent(Object.assign(new Event('message'), { data }));
  }

  peerClose(code = 1006): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }
}

function transport(): [WebSocketTransport, FakeSocket] {
  const ws = new FakeSocket().open();
  return [new WebSocketTransport(ws as unknown as WebSocket), ws];
}

const bytes = (...b: number[]) => new Uint8Array(b);

describe('WebSocketTransport', () => {
  it('sends each frame as one binary message, in order', async () => {
    const [t, ws] = transport();
    await t.send(bytes(1, 2));
    await t.send(bytes(3));
    expect(ws.sent).toEqual([bytes(1, 2), bytes(3)]);
  });

  it('receives each binary message as one frame, in order', async () => {
    const [t, ws] = transport();
    expect(ws.binaryType).toBe('arraybuffer');
    const first = t.receive();
    ws.peerSend(bytes(1, 2).buffer);
    ws.peerSend(bytes(3).buffer);
    expect(await first).toEqual(bytes(1, 2));
    expect(await t.receive()).toEqual(bytes(3));
  });

  it('rejects receives once the daemon closes the socket', async () => {
    const [t, ws] = transport();
    const pending = t.receive();
    ws.peerSend(bytes(1).buffer);
    ws.peerClose();
    await pending;
    await expect(t.receive()).rejects.toThrow('closed');
    await expect(t.send(bytes(1))).rejects.toThrow('closed');
  });

  it('receives the frames that came before the peer closed, then rejects', async () => {
    const [t, ws] = transport();
    ws.peerSend(bytes(1).buffer);
    ws.peerSend(bytes(2).buffer);
    ws.peerClose();
    expect(await t.receive()).toEqual(bytes(1));
    expect(await t.receive()).toEqual(bytes(2));
    await expect(t.receive()).rejects.toThrow('closed');
  });

  it('drops the frames not yet received once closed on this end', async () => {
    const [t, ws] = transport();
    ws.peerSend(bytes(1).buffer);
    t.close();
    await expect(t.receive()).rejects.toThrow('closed');
  });

  it('rejects receives and sends with the close code the peer gave', async () => {
    const [t, ws] = transport();
    const pending = t.receive();
    ws.peerClose(4000);
    await expect(pending).rejects.toMatchObject({ name: 'TransportClosedError', code: 4000 });
    await expect(t.send(bytes(1))).rejects.toMatchObject({ code: 4000 });
  });

  it('rejects pending receives on a close from either end', async () => {
    for (const close of [(t: WebSocketTransport) => t.close(), (_: WebSocketTransport, ws: FakeSocket) => ws.peerClose()]) {
      const [t, ws] = transport();
      const pending = t.receive();
      close(t, ws);
      await expect(pending).rejects.toThrow('closed');
    }
  });

  it('closes the socket on close', async () => {
    const [t, ws] = transport();
    t.close();
    expect(ws.readyState).toBe(WebSocket.CLOSED);
    await expect(t.receive()).rejects.toThrow('closed');
  });

  it('ends on a text message, since frames are binary', async () => {
    const [t, ws] = transport();
    const pending = t.receive();
    ws.peerSend('a frame');
    await expect(pending).rejects.toThrow('closed');
    expect(ws.readyState).toBe(WebSocket.CLOSED);
  });
});

describe('openWebSocket', () => {
  const real = globalThis.WebSocket;
  const withFake = async (fn: () => Promise<void>) => {
    globalThis.WebSocket = Object.assign(FakeSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }) as unknown as typeof WebSocket;
    try {
      await fn();
    } finally {
      globalThis.WebSocket = real;
    }
  };

  it('resolves once the socket is open', () =>
    withFake(async () => {
      const opened = openWebSocket('ws://127.0.0.1:1/channel');
      FakeSocket.last.open();
      const t = await opened;
      await t.send(bytes(1));
      expect(FakeSocket.last.sent).toEqual([bytes(1)]);
    }));

  it('rejects when the socket closes before it opens', () =>
    withFake(async () => {
      const opened = openWebSocket('ws://127.0.0.1:1/channel');
      FakeSocket.last.peerClose();
      await expect(opened).rejects.toThrow('before it opened');
      await expect(opened).rejects.toMatchObject({ code: 1006 });
    }));
});

describe('instance URLs', () => {
  const id = 'q3JxV0d8pR2kM4tY7wNc9A';

  it('name the instance’s endpoints on the origin, over ws or wss as the origin is', () => {
    expect(channelURL(id, 'http://127.0.0.1:4100')).toBe(`ws://127.0.0.1:4100/i/${id}/channel`);
    expect(pairingURL(id, 'https://app.shit.example')).toBe(`wss://app.shit.example/i/${id}/pair/channel`);
    expect(joinURL(id, 'https://app.shit.example')).toBe(`wss://app.shit.example/i/${id}/join/channel`);
  });
});
