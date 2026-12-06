import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { VoiceSession, VoiceStreamError } from '../src/voice-session.js';

function sendAudio(ws: ServerSocket, requestId: string, index: number, total: number, payload: string): void {
  const bytes = Buffer.from(payload);
  ws.send(JSON.stringify({
    type: 'audio',
    request_id: requestId,
    seq: index,
    total,
    bytes: bytes.length,
    final: index === total - 1,
  }));
  ws.send(bytes);
}

describe('VoiceSession', () => {
  let server: WebSocketServer | undefined;
  let url: string;
  let received: Array<Record<string, unknown>>;

  function startServer(onMessage: (ws: ServerSocket, message: Record<string, unknown>) => void, acknowledgeCancel = true): Promise<void> {
    return new Promise((resolve) => {
      server = new WebSocketServer({ port: 0 }, () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        url = `ws://127.0.0.1:${port}`;
        resolve();
      });
      server.on('connection', (ws) => {
        ws.on('message', (raw) => {
          const message = JSON.parse(String(raw)) as Record<string, unknown>;
          received.push(message);
          onMessage(ws, message);
          if (acknowledgeCancel && message.type === 'cancel') {
            ws.send(JSON.stringify({ type: 'error', request_id: message.request_id, code: 'cancelled', detail: 'Request cancelled' }));
          }
        });
      });
    });
  }

  beforeEach(() => {
    received = [];
  });

  it('speakClone assembles default PCM without incremental mode when chunks=false', async () => {
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      sendAudio(ws, String(message.request_id), 0, 1, 'assembled');
      ws.send(JSON.stringify({ type: 'done', request_id: message.request_id, total_chunks: 1 }));
    });
    const session = await new VoiceSession({ wsUrl: url, credential: 'offline' }).open();
    try {
      const chunks = [];
      for await (const chunk of session.speakClone({ text: 'test', refAudio: new Uint8Array([1]), chunks: false })) chunks.push(chunk);
      expect(received[0]).toMatchObject({ format: 'pcm', chunks: false });
      expect(received[0].stream_mode).toBeUndefined();
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toMatchObject({ total: 1, final: true });
    } finally { session.close(); }
  });

  it.each(['unknown', 'legacy', 'unnegotiated', 'bad-count', 'missing-count', 'cancel'] as const)('incremental PCM: %s', async mode => {
    let finish: (() => void) | undefined;
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      expect(message.stream_mode).toBe('incremental_pcm');
      const request_id = message.request_id;
      ws.send(JSON.stringify({ type: 'start', request_id, format: 'pcm',
        ...(['legacy', 'unnegotiated'].includes(mode) ? {} : { stream_mode: 'incremental_pcm' }) }));
      ws.send(JSON.stringify({ type: 'audio', request_id, seq: 0, bytes: 2,
        ...(mode === 'legacy' ? { total: 1, final: true } : { total: null }) }));
      ws.send(Buffer.from([1, 0]));
      finish = () => ws.send(JSON.stringify({ type: 'done', request_id,
        ...(mode === 'missing-count' ? {} : { total_chunks: mode === 'bad-count' ? 2 : 1 }) }));
    });
    const session = await new VoiceSession({ wsUrl: url, credential: 'offline' }).open();
    try {
      const stream = session.speakClone({ text: 'test', refAudio: new Uint8Array([1]), format: 'pcm', streamMode: 'incremental_pcm' });
      if (mode === 'unnegotiated') {
        await expect(stream.next()).rejects.toThrow('not negotiated');
        return;
      }
      const first = await stream.next();
      expect(first.value?.total).toBe(mode === 'legacy' ? 1 : null);
      if (mode === 'cancel') {
        await stream.return();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(received.at(-1)?.type).toBe('cancel');
      } else {
        finish!();
        if (mode === 'bad-count' || mode === 'missing-count') await expect(stream.next()).rejects.toThrow(VoiceStreamError);
        else expect((await stream.next()).done).toBe(true);
      }
    } finally { session.close(); }
  });

  it('reopens an explicitly closed established session', async () => {
    await startServer(() => {});
    const session = await new VoiceSession({ wsUrl: url, credential: 'offline' }).open();
    session.close();
    await expect(session.open()).resolves.toBe(session);
    expect(session.state).toBe('idle');
    session.close();
  });

  it('keeps an established session rendering when open is called again', async () => {
    await startServer(() => {});
    const session = await new VoiceSession({ wsUrl: url, credential: 'offline', timeoutMs: 100 }).open();
    const stream = session.speakClone({ text: 'test', refAudio: new Uint8Array([1]) });
    const reading = stream.next();
    await vi.waitFor(() => expect(received.some(message => message.type === 'speak')).toBe(true));
    try {
      expect(session.state).toBe('rendering');
      await expect(session.open()).resolves.toBe(session);
      expect(session.state).toBe('rendering');
    } finally {
      session.close();
      await expect(reading).rejects.toThrow('voice WS closed');
    }
  });

  it('rejects an established pending read when the session closes', async () => {
    await startServer(() => {});
    const session = await new VoiceSession({ wsUrl: url, credential: 'offline', timeoutMs: 100 }).open();
    const stream = session.speakClone({ text: 'test', refAudio: new Uint8Array([1]) });
    const reading = stream.next();
    await vi.waitFor(() => expect(received.some(message => message.type === 'speak')).toBe(true));
    session.close();
    await expect(reading).rejects.toThrow('voice WS closed');
    expect(session.state).toBe('closed');
  });

  it('reports an established browser close without a code as abnormal', async () => {
    const socket = {
      binaryType: '',
      onopen: null as null | (() => void),
      onclose: null as null | ((event: { reason: string }) => void),
      send: vi.fn(),
      close: vi.fn(),
    };
    vi.stubGlobal('localStorage', {});
    vi.stubGlobal('WebSocket', class {
      constructor() { return socket; }
    });
    const session = new VoiceSession({ wsUrl: 'ws://offline.invalid', credential: 'offline' });
    try {
      const opening = session.open();
      socket.onopen!();
      await opening;
      const reading = session.speakClone({ text: 'test', refAudio: new Uint8Array([1]) }).next();
      await vi.waitFor(() => expect(socket.send).toHaveBeenCalledOnce());
      socket.onclose!({ reason: 'transport lost' });
      await expect(reading).rejects.toThrow('voice WS closed (1006): transport lost');
      expect(session.state).toBe('closed');
    } finally {
      session.close();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { cleanup: false, path: 'directly' },
    { cleanup: true, path: 'after cleanup close' },
  ])('retires a failed browser constructor for the next explicit open $path', async ({ cleanup }) => {
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const failure = new Error('connector construction failed');
    let constructed = 0;
    let closeCalls = 0;
    const socket = {
      binaryType: '',
      onopen: null as null | (() => void),
      onmessage: null as null | ((event: { data?: unknown }) => void),
      onerror: null as null | (() => void),
      onclose: null as null | ((event: { code?: number; reason?: string }) => void),
      close() { closeCalls += 1; },
    };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {} });
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: class {
        constructor() {
          constructed += 1;
          if (constructed === 1) throw failure;
          return socket;
        }
      },
    });
    try {
      const session = new VoiceSession({ wsUrl: 'ws://offline.invalid', credential: 'offline' });
      const opening = session.open();
      const sharedOpening = session.open();
      await Promise.all([
        expect(opening).rejects.toBe(failure),
        expect(sharedOpening).rejects.toBe(failure),
      ]);
      if (cleanup) session.close();
      expect(constructed).toBe(1);
      const reopened = session.open();
      await Promise.all([
        expect(reopened).resolves.toBe(session),
        vi.waitFor(() => expect(constructed).toBe(2)).then(() => socket.onopen?.()),
      ]);
      expect(session.state).toBe('idle');
      session.close();
      expect(closeCalls).toBe(1);
    } finally {
      if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
      else Reflect.deleteProperty(globalThis, 'localStorage');
      if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket);
      else Reflect.deleteProperty(globalThis, 'WebSocket');
    }
  });

  it.each(['error', 'close'] as const)('retires a failed browser handshake %s for the next explicit open', async event => {
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const sockets: Array<{
      binaryType: string;
      onopen: null | (() => void);
      onmessage: null | ((event: { data?: unknown }) => void);
      onerror: null | (() => void);
      onclose: null | ((event: { code?: number; reason?: string }) => void);
      close: ReturnType<typeof vi.fn>;
    }> = [];
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {} });
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: class {
        constructor() {
          const socket = {
            binaryType: '',
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            close: vi.fn(),
          };
          sockets.push(socket);
          return socket;
        }
      },
    });
    try {
      const session = new VoiceSession({ wsUrl: 'ws://offline.invalid', credential: 'offline' });
      const opening = session.open();
      const sharedOpening = session.open();
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      if (event === 'error') sockets[0].onerror?.();
      else sockets[0].onclose?.({ code: 1006, reason: 'handshake refused' });
      await expect(opening).rejects.toThrow('voice WS connection failed');
      await expect(sharedOpening).rejects.toThrow('voice WS connection failed');
      expect(sockets).toHaveLength(1);
      const reopened = session.open();
      expect(sockets).toHaveLength(2);
      sockets[1].onopen?.();
      await expect(reopened).resolves.toBe(session);
      expect(session.state).toBe('idle');
      session.close();
      expect(sockets[1].close).toHaveBeenCalledOnce();
    } finally {
      if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
      else Reflect.deleteProperty(globalThis, 'localStorage');
      if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket);
      else Reflect.deleteProperty(globalThis, 'WebSocket');
    }
  });

  it('does not reuse failed-open terminal state after a successful connection closes', async () => {
    await startServer(() => {});
    const failure = new Error('connector construction failed');
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {} });
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: class { constructor() { throw failure; } },
    });
    try {
      const session = new VoiceSession({ wsUrl: url, credential: 'offline' });
      await expect(session.open()).rejects.toBe(failure);
      Reflect.deleteProperty(globalThis, 'localStorage');
      await expect(session.open()).resolves.toBe(session);
      const peer = [...server!.clients][0];
      peer.close(1000, 'natural close');
      await vi.waitFor(() => expect(session.state).toBe('closed'));
      session.close();
      await expect(session.open()).resolves.toBe(session);
      session.close();
    } finally {
      if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
      else Reflect.deleteProperty(globalThis, 'localStorage');
      if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket);
      else Reflect.deleteProperty(globalThis, 'WebSocket');
    }
  });

  it('retires a failed Node connector for the next explicit open', async () => {
    const sockets = new Set<Socket>();
    let connections = 0;
    const httpServer = createServer();
    httpServer.on('connection', socket => {
      connections += 1;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    httpServer.on('upgrade', (_request, socket: Socket) => {
      if (connections === 1) socket.destroy();
      else socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    try {
      const address = httpServer.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback port');
      const session = new VoiceSession({ wsUrl: `ws://127.0.0.1:${address.port}`, credential: 'offline' });
      const opening = session.open();
      const sharedOpening = session.open();
      const first = expect(opening).rejects.toThrow();
      const shared = expect(sharedOpening).rejects.toThrow();
      await Promise.all([first, shared]);
      await vi.waitFor(() => expect(connections).toBe(1));
      const reopening = session.open();
      const second = expect(reopening).rejects.toThrow();
      await vi.waitFor(() => expect(connections).toBe(2));
      await second;
      session.close();
      await vi.waitFor(() => expect(sockets.size).toBe(0));
    } finally {
      for (const socket of sockets) socket.destroy();
      httpServer.closeAllConnections();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
    }
  });

  it('settles a closed old read and keeps its cancellation off a replacement', async () => {
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const sockets: Array<{
      binaryType: string;
      onopen: null | (() => void);
      onmessage: null | ((event: { data?: unknown }) => void);
      onerror: null | (() => void);
      onclose: null | ((event: { code?: number; reason?: string }) => void);
      sent: string[];
      send: (frame: string) => void;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {} });
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: class {
        constructor() {
          const socket = {
            binaryType: '',
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            sent: [] as string[],
            send(frame: string) { socket.sent.push(frame); },
            close: vi.fn(),
          };
          sockets.push(socket);
          return socket;
        }
      },
    });
    try {
      const session = new VoiceSession({ wsUrl: 'ws://offline.invalid', credential: 'offline', timeoutMs: 150 });
      const opening = session.open();
      sockets[0].onopen?.();
      await opening;
      const old = session.speakClone({ text: 'old', refAudio: new Uint8Array([1]), requestId: 'old' });
      const reading = old.next();
      expect(JSON.parse(sockets[0].sent[0])).toMatchObject({ type: 'speak', request_id: 'old' });
      session.close();
      const reopened = session.open();
      sockets[0].onclose?.({ code: 1000, reason: 'old closed' });
      await expect(reading).rejects.toThrow('voice WS closed (1000): connection closed');
      sockets[1].onopen?.();
      await reopened;
      const replacement = session.speakClone({ text: 'new', refAudio: new Uint8Array([1]), requestId: 'old' });
      const next = replacement.next();
      expect(JSON.parse(sockets[1].sent[0])).toMatchObject({ type: 'speak', request_id: 'old' });
      expect(sockets[1].sent.filter(frame => JSON.parse(frame).type === 'cancel')).toEqual([]);
      sockets[1].onmessage?.({ data: JSON.stringify({ type: 'done', request_id: 'old', total_chunks: 0 }) });
      await expect(next).resolves.toMatchObject({ done: true });
      expect(sockets[1].sent.filter(frame => JSON.parse(frame).type === 'cancel')).toEqual([]);
      expect(sockets[1].close).not.toHaveBeenCalled();
      expect(session.state).toBe('idle');
      session.close();
      expect(sockets[0].close).toHaveBeenCalledOnce();
      expect(sockets[1].close).toHaveBeenCalledOnce();
    } finally {
      if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
      else Reflect.deleteProperty(globalThis, 'localStorage');
      if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket);
      else Reflect.deleteProperty(globalThis, 'WebSocket');
    }
  });

  it('closes a stalled Node connector, rejects open once, and ignores late connection events', async () => {
    const sockets = new Set<Socket>();
    const peers = new Set<Socket>();
    let connected!: (socket: Socket) => void;
    const accepted = new Promise<Socket>(resolve => { connected = resolve; });
    const httpServer = createServer();
    httpServer.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    httpServer.on('upgrade', (_request, socket: Socket) => {
      peers.add(socket);
      socket.on('close', () => peers.delete(socket));
      socket.on('end', () => socket.end());
      connected(socket);
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    try {
      const address = httpServer.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback port');
      const session = new VoiceSession({ wsUrl: `ws://127.0.0.1:${address.port}`, credential: 'offline' });
      const opening = session.open();
      const sharedOpening = session.open();
      const peer = await accepted;
      const eof = new Promise<void>(resolve => {
        peer.once('close', resolve);
      });
      session.close();
      session.close();
      await expect(opening).rejects.toMatchObject({
        code: 'closed', detail: 'session closed while opening',
      });
      await expect(sharedOpening).rejects.toMatchObject({
        code: 'closed', detail: 'session closed while opening',
      });
      await expect(session.open()).rejects.toMatchObject({
        code: 'closed', detail: 'session closed while opening',
      });
      await eof;
      expect(session.state).toBe('closed');
      expect(peers.size).toBe(0);
      expect((session as unknown as { opening: { messages: unknown[] } }).opening.messages).toEqual([]);
    } finally {
      for (const socket of peers) socket.destroy();
      for (const socket of sockets) socket.destroy();
      httpServer.closeAllConnections();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
    }
  });

  it('closes before a delayed Node WebSocket module finishes loading', async () => {
    let constructed = 0;
    let closeCalls = 0;
    const listeners = new Map<string, (...args: any[]) => void>();
    class LateSocket {
      on(event: string, listener: (...args: any[]) => void) { listeners.set(event, listener); }
      close() { closeCalls += 1; }
    }
    let releaseModule!: () => void;
    const moduleGate = new Promise<void>(resolve => { releaseModule = resolve; });
    vi.doMock('ws', async () => {
      await moduleGate;
      return { default: class { constructor() { constructed += 1; return new LateSocket(); } } };
    });
    vi.resetModules();
    try {
      const { VoiceSession: LateVoiceSession } = await import('../src/voice-session.js');
      const session = new LateVoiceSession({ wsUrl: 'ws://127.0.0.1:1', credential: 'offline' });
      const opening = session.open();
      session.close();
      await expect(opening).rejects.toMatchObject({
        code: 'closed', detail: 'session closed while opening',
      });
      releaseModule();
      await vi.waitFor(() => expect(constructed).toBe(1));
      expect(closeCalls).toBe(1);
      listeners.get('open')?.();
      listeners.get('message')?.(Buffer.from('late'));
      listeners.get('error')?.(new Error('late error'));
      listeners.get('close')?.(1006, Buffer.from('late close'));
      expect(session.state).toBe('closed');
      expect((session as unknown as { opening: { messages: unknown[] } }).opening.messages).toEqual([]);
      expect(closeCalls).toBe(1);
      session.close();
      expect(closeCalls).toBe(1);
    } finally {
      releaseModule();
      vi.doUnmock('ws');
    }
  });

  it('ignores late browser connector events after pending-open close', async () => {
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    let closeCalls = 0;
    const socket = {
      binaryType: '',
      onopen: null as null | (() => void),
      onmessage: null as null | ((event: { data?: unknown }) => void),
      onerror: null as null | (() => void),
      onclose: null as null | ((event: { code?: number; reason?: string }) => void),
      close() { closeCalls += 1; },
    };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {} });
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: class { constructor() { return socket; } },
    });
    try {
      const session = new VoiceSession({ wsUrl: 'ws://offline.invalid', credential: 'offline' });
      const opening = session.open();
      session.close();
      await expect(opening).rejects.toMatchObject({
        code: 'closed', detail: 'session closed while opening',
      });
      socket.onopen?.();
      socket.onmessage?.({ data: 'late' });
      socket.onerror?.();
      socket.onclose?.({ code: 1006, reason: 'late' });
      expect(session.state).toBe('closed');
      expect((session as unknown as { opening: { messages: unknown[] } }).opening.messages).toEqual([]);
      expect(closeCalls).toBe(1);
    } finally {
      if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
      else Reflect.deleteProperty(globalThis, 'localStorage');
      if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket);
      else Reflect.deleteProperty(globalThis, 'WebSocket');
    }
  });

  afterEach(async () => {
    vi.doUnmock('ws');
    vi.resetModules();
    if (!server) return;
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  it.each([
    ['incremental', 'error'], ['incremental', 'done'], ['legacy', 'error'], ['legacy', 'done'],
  ] as const)('drains queued complete %s pairs through %s before cancellation reuse', async (mode, terminal) => {
    let ready!: () => void;
    const delivered = new Promise<void>(resolve => { ready = resolve; });
    let cancelled!: () => void;
    const cancelReceived = new Promise<void>(resolve => { cancelled = resolve; });
    let settle!: () => void;
    let cancelCount = 0;
    await startServer((ws, message) => {
      const request_id = String(message.request_id);
      if (message.type === 'cancel') {
        if (++cancelCount === 3) cancelled();
        return;
      }
      if (message.type !== 'speak') return;
      const count = request_id === 'old' ? 2 : 1;
      ws.send(JSON.stringify({ type: 'start', request_id, format: 'pcm',
        ...(mode === 'incremental' ? { stream_mode: 'incremental_pcm' } : {}) }));
      for (let seq = 0; seq < count; seq++) {
        ws.send(JSON.stringify({ type: 'audio', request_id, seq, bytes: 2,
          ...(mode === 'incremental' ? { total: null } : { total: count, final: seq === count - 1 }) }));
        ws.send(Buffer.from([seq + 1, 0]));
      }
      if (request_id === 'old') {
        // Pong follows both complete pairs: the second is queued in the SDK.
        ws.once('pong', ready);
        ws.ping();
        settle = () => ws.send(JSON.stringify(terminal === 'error'
          ? { type: 'error', request_id, code: 'cancelled', detail: 'Request cancelled' }
          : { type: 'done', request_id, total_chunks: count }));
      } else ws.send(JSON.stringify({ type: 'done', request_id, total_chunks: count }));
    }, false);
    const session = await new VoiceSession({ wsUrl: url, credential: 'offline', timeoutMs: 2000 }).open();
    const options = { text: 'test', refAudio: new Uint8Array([1]), format: 'pcm',
      ...(mode === 'incremental' ? { streamMode: 'incremental_pcm' as const } : {}) };
    try {
      const old = session.speakClone({ ...options, requestId: 'old' });
      expect((await old.next()).value?.index).toBe(0);
      await delivered;
      await session.cancel('old');
      await session.cancel('old');
      let returned = false;
      const returning = old.return().then(value => { returned = true; return value; });
      await cancelReceived;
      expect(returned).toBe(false);
      expect(session.state).toBe('receiving');
      await expect(session.speakClone({ ...options, requestId: 'premature' }).next()).rejects.toThrow('one request at a time');
      settle();
      await returning;
      expect(session.state).toBe('idle');
      const chunks = [];
      for await (const chunk of session.speakClone({ ...options, requestId: 'new' })) chunks.push(chunk);
      expect(chunks).toHaveLength(1);
      expect(chunks[0].requestId).toBe('new');
      expect([...chunks[0].audio]).toEqual([1, 0]);
      expect(received.filter(message => message.type === 'speak').map(message => message.request_id)).toEqual(['old', 'new']);
    } finally { session.close(); }
  });

  it.each(['incremental', 'legacy'] as const)('preserves a terminal error after partial %s audio and permits reuse', async mode => {
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      const request_id = String(message.request_id);
      ws.send(JSON.stringify({ type: 'start', request_id, format: 'pcm',
        ...(mode === 'incremental' ? { stream_mode: 'incremental_pcm' } : {}) }));
      ws.send(JSON.stringify({ type: 'audio', request_id, seq: 0, bytes: 2,
        ...(mode === 'incremental' ? { total: null } : { total: 1, final: true }) }));
      ws.send(Buffer.from([1, 0]));
      ws.send(JSON.stringify(request_id === 'old'
        ? { type: 'error', request_id, code: '502', detail: 'provider failed after audio' }
        : { type: 'done', request_id, total_chunks: 1 }));
    });
    const session = await new VoiceSession({ wsUrl: url, credential: 'offline' }).open();
    const options = { text: 'test', format: 'pcm',
      ...(mode === 'incremental' ? { streamMode: 'incremental_pcm' as const } : {}) };
    try {
      const old = session.speakClone({ ...options, refAudio: new Uint8Array([1]), requestId: 'old' });
      expect((await old.next()).value?.audio.length).toBe(2);
      await expect(old.next()).rejects.toMatchObject({ code: '502', detail: 'provider failed after audio' });
      expect(session.state).toBe('idle');
      const next = session.speakClone({ ...options, refAudio: new Uint8Array([1]), requestId: 'new' });
      expect((await next.next()).value?.requestId).toBe('new');
      expect((await next.next()).done).toBe(true);
      expect(received.filter(message => message.type === 'cancel')).toHaveLength(0);
    } finally { session.close(); }
  });

  it.each(['timeout', 'malformed'] as const)('retires the socket when cancellation cleanup encounters %s', async mode => {
    await startServer((ws, message) => {
      if (message.type === 'speak') sendAudio(ws, String(message.request_id), 0, 2, 'first');
      if (message.type === 'cancel' && mode === 'malformed') {
        ws.send(JSON.stringify({ type: 'audio', request_id: message.request_id, seq: 1, bytes: 2, total: 2 }));
        ws.send(Buffer.from([1]));
      }
    }, false);
    const session = await new VoiceSession({ wsUrl: url, credential: 'offline', timeoutMs: 100 }).open();
    try {
      const stream = session.speakClone({ text: 'test', refAudio: new Uint8Array([1]) });
      await stream.next();
      await expect(stream.return()).rejects.toMatchObject({ code: mode === 'timeout' ? 'timeout' : 'protocol' });
      expect(session.state).toBe('closed');
      await expect(session.speakClone({ text: 'next', refAudio: new Uint8Array([1]) }).next()).rejects.toThrow('not connected');
    } finally { session.close(); }
  });

  it('yields ordered chunks then completes on done', async () => {
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      const rid = String(message.request_id);
      ws.send(JSON.stringify({ type: 'start', request_id: rid, format: 'mp3' }));
      sendAudio(ws, rid, 0, 2, 'first');
      sendAudio(ws, rid, 1, 2, 'second');
      ws.send(JSON.stringify({ type: 'done', request_id: rid, total_chunks: 2, elapsed: 0.1 }));
    });

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();
    expect(session.state).toBe('idle');

    const chunks = [];
    for await (const chunk of session.speakClone({ text: 'Hello. World.', refAudio: new Uint8Array([1]) })) {
      expect(session.state).toBe('receiving');
      chunks.push(chunk);
    }
    expect(session.state).toBe('idle');
    session.close();

    expect(chunks.map((c) => Buffer.from(c.audio).toString())).toEqual(['first', 'second']);
    expect(chunks.map((c) => c.index)).toEqual([0, 1]);
    expect(chunks[1].final).toBe(true);
    expect(received[0]).toMatchObject({ type: 'speak', op: 'clone', text: 'Hello. World.', ref_audio_base64: 'AQ==', chunks: true });
  });

  it('sends the credential as both ?token= and an Authorization header in Node', async () => {
    const upgrade: { url?: string; authorization?: string } = {};
    await new Promise<void>((resolve) => {
      server = new WebSocketServer({ port: 0 }, () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        url = `ws://127.0.0.1:${port}`;
        resolve();
      });
      server.on('connection', (ws, req) => {
        upgrade.url = req.url;
        upgrade.authorization = req.headers.authorization;
        ws.close(1000);
      });
    });

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();
    session.close();

    expect(upgrade.url).toBe('/voice?token=hyper_api_test');
    expect(upgrade.authorization).toBe('Bearer hyper_api_test');
  });

  it('throws VoiceStreamError on server error', async () => {
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      const rid = String(message.request_id);
      ws.send(JSON.stringify({ type: 'error', request_id: rid, code: '400', detail: 'Unsupported speakers' }));
    });

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();

    const iterate = async () => {
      for await (const _chunk of session.speakClone({ text: 'hello', refAudio: new Uint8Array([1]) })) {
        // no-op
      }
    };
    await expect(iterate()).rejects.toThrowError(VoiceStreamError);
    expect(session.state).toBe('idle');
    session.close();
  });

  it('rejects binary without an audio header', async () => {
    await startServer(() => {});

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();

    try {
      const iterate = async () => {
        for await (const _chunk of session.speakClone({ text: 'hello', refAudio: new Uint8Array([1]) })) {
          // no-op
        }
      };
      const result = expect(iterate()).rejects.toThrow(/binary frame without audio header/);
      await new Promise((resolve) => setTimeout(resolve, 0));
      (session as unknown as {
        enqueue(attempt: { messages: unknown[] }, raw: unknown): void;
        opening: { messages: unknown[] };
      }).enqueue((session as unknown as { opening: { messages: unknown[] } }).opening, new Uint8Array([1, 2, 3]));
      await result;
    } finally {
      session.close();
    }
  });

  it('rejects non-monotonic audio sequence numbers', async () => {
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      sendAudio(ws, String(message.request_id), 1, 2, 'second');
    });

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();

    const iterate = async () => {
      for await (const _chunk of session.speakClone({ text: 'hello', refAudio: new Uint8Array([1]) })) {
        // no-op
      }
    };
    await expect(iterate()).rejects.toThrow(/Unexpected audio sequence/);
    session.close();
  });

  it('rejects done chunk count mismatches', async () => {
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      const rid = String(message.request_id);
      sendAudio(ws, rid, 0, 1, 'only');
      ws.send(JSON.stringify({ type: 'done', request_id: rid, total_chunks: 2, elapsed: 0.1 }));
    });

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();

    const iterate = async () => {
      for await (const _chunk of session.speakClone({ text: 'hello', refAudio: new Uint8Array([1]) })) {
        // no-op
      }
    };
    await expect(iterate()).rejects.toThrow(/Done chunk count mismatch/);
    session.close();
  });

  it('rejects a second speak while a request is in flight', async () => {
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      const rid = String(message.request_id);
      sendAudio(ws, rid, 0, 3, 'first');
      // Never send done — session stays mid-request.
    });

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();

    const iterator = session.speakClone({ text: 'hello', refAudio: new Uint8Array([1]) })[Symbol.asyncIterator]();
    await iterator.next();
    expect(session.state).toBe('receiving');

    const second = session.speakClone({ text: 'again', refAudio: new Uint8Array([1]) })[Symbol.asyncIterator]();
    await expect(second.next()).rejects.toThrow(/one request at a time/);

    await iterator.return?.();
    expect(session.state).toBe('idle');
    session.close();
  });

  it('sends cancel when the consumer breaks early', async () => {
    let cancelSeen: (() => void) | null = null;
    const cancelled = new Promise<void>((resolve) => {
      cancelSeen = resolve;
    });
    await startServer((ws, message) => {
      if (message.type === 'speak') {
        const rid = String(message.request_id);
        sendAudio(ws, rid, 0, 3, 'first');
      } else if (message.type === 'cancel') {
        cancelSeen?.();
      }
    });

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();

    for await (const _chunk of session.speakClone({ text: 'hello', refAudio: new Uint8Array([1]) })) {
      break;
    }
    await cancelled;
    const cancels = received.filter((m) => m.type === 'cancel');
    expect(cancels).toHaveLength(1);
    expect(cancels[0].request_id).toBe(received[0].request_id);
    session.close();
  });

  it('requires open() before speak', async () => {
    const session = new VoiceSession({ wsUrl: 'ws://127.0.0.1:1', credential: 'hyper_api_test' });
    const iterator = session.speakClone({ text: 'hello', refAudio: new Uint8Array([1]) })[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow(/not connected/);
  });

  it('chunks=false yields a single assembled chunk', async () => {
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      expect(message.chunks).toBe(false);
      const rid = String(message.request_id);
      ws.send(JSON.stringify({ type: 'start', request_id: rid, format: 'mp3' }));
      sendAudio(ws, rid, 0, 1, 'assembled-file');
      ws.send(JSON.stringify({ type: 'done', request_id: rid, total_chunks: 1, elapsed: 0.1 }));
    });

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();

    const chunks = [];
    for await (const chunk of session.speakClone({ text: 'hello', refAudio: new Uint8Array([1]), chunks: false })) {
      chunks.push(chunk);
    }
    session.close();

    expect(chunks).toHaveLength(1);
    expect(Buffer.from(chunks[0].audio).toString()).toBe('assembled-file');
    expect(chunks[0].final).toBe(true);
  });
  it('speakClone sends op=clone with reference audio', async () => {
    await startServer((ws, message) => {
      if (message.type !== 'speak') return;
      const rid = String(message.request_id);
      sendAudio(ws, rid, 0, 1, 'cloned-audio');
      ws.send(JSON.stringify({ type: 'done', request_id: rid, total_chunks: 1, elapsed: 0.1 }));
    });

    const session = new VoiceSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();

    const chunks = [];
    for await (const chunk of session.speakClone({
      text: 'clone me',
      refAudio: new Uint8Array(Buffer.from('reference-audio')),
    })) {
      chunks.push(chunk);
    }
    session.close();

    expect(Buffer.from(chunks[0].audio).toString()).toBe('cloned-audio');
    expect(received[0]).toMatchObject({
      type: 'speak',
      op: 'clone',
      ref_audio_base64: Buffer.from('reference-audio').toString('base64'),
      x_vector_only: true,
    });
    expect(received[0]).not.toHaveProperty('voice');
  });

});
