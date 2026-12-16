import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserJobs } from '../src/browser-jobs.js';
import { JobSocketCloseError } from '../src/browser.js';
import type { HTTPClient } from '../src/http.js';

class FakeBrowserWebSocket {
  readonly listeners: Record<string, Array<(event: any) => void>> = {};
  closed = false;

  constructor(readonly url: string, readonly protocols?: string | string[]) {}

  addEventListener(type: string, listener: (event: any) => void): void {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener];
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter((candidate) => candidate !== listener);
  }

  emit(type: string, event: any = {}): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

function fakeJobsHttp(): HTTPClient {
  return {
    base: 'https://api.hypercli.com',
    credential: 'fixture-key',
    get: vi.fn(),
    post: vi.fn(),
  } as unknown as HTTPClient;
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition did not become true');
}

describe('browser job log stream', () => {
  const sockets: FakeBrowserWebSocket[] = [];

  afterEach(() => {
    sockets.length = 0;
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, 'WebSocket');
  });

  function installSocket(): void {
    class TestWebSocket extends FakeBrowserWebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    }
    vi.stubGlobal('WebSocket', TestWebSocket);
  }

  it('queues an early authoritative snapshot before live events on one bearer UUID dial', async () => {
    installSocket();
    const http = fakeJobsHttp();
    const jobs = new BrowserJobs(http);
    const stream = jobs.logsStream('job-1');
    const first = stream.next();
    await waitUntil(() => sockets.length === 1);
    const socket = sockets[0]!;

    // Deliberately deliver before open and before the first read settles. The
    // listener installed at dial time must retain this snapshot.
    socket.emit('message', { data: JSON.stringify({ event: 'log_snapshot', logs: 'one\ntwo' }) });
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ event: 'log', log: 'three' }) });

    await expect(first).resolves.toEqual({ done: false, value: { type: 'snapshot', logs: 'one\ntwo' } });
    await expect(stream.next()).resolves.toEqual({ done: false, value: { type: 'log', log: 'three' } });
    expect(socket.url).toBe('wss://api.hypercli.com/orchestra/ws/logs/job-1?token=fixture-key');
    expect(socket.protocols).toBeUndefined();
    expect(http.get).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();

    await stream.return(undefined);
    expect(socket.closed).toBe(true);
    expect(sockets).toHaveLength(1); // no reconnect in the SDK
  });

  it('rejects malformed known frames and closes the socket', async () => {
    installSocket();
    const jobs = new BrowserJobs(fakeJobsHttp());
    const stream = jobs.logsStream('job-1');
    const first = stream.next();
    await waitUntil(() => sockets.length === 1);
    const socket = sockets[0]!;
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ event: 'log_snapshot', logs: 42 }) });

    await expect(first).rejects.toThrow('log_snapshot.logs must be a string');
    expect(socket.closed).toBe(true);
  });

  it('propagates a post-open error', async () => {
    installSocket();
    const jobs = new BrowserJobs(fakeJobsHttp());
    const stream = jobs.logsStream('job-1');
    const first = stream.next();
    await waitUntil(() => sockets.length === 1);
    const socket = sockets[0]!;
    socket.emit('open');
    socket.emit('error');

    await expect(first).rejects.toThrow('WebSocket connection failed');
    expect(socket.closed).toBe(true);
  });

  it('preserves Director close codes and reasons on a pre-open refusal', async () => {
    installSocket();
    const jobs = new BrowserJobs(fakeJobsHttp());
    const stream = jobs.logsStream('job-1');
    const first = stream.next();
    await waitUntil(() => sockets.length === 1);
    const socket = sockets[0]!;
    socket.emit('error');
    socket.emit('close', { code: 4403, reason: 'Invalid credential: denied' });

    const error = await first.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(JobSocketCloseError);
    expect(error).toMatchObject({
      name: 'JobSocketCloseError',
      code: 4403,
      reason: 'Invalid credential: denied',
    });
    expect(socket.closed).toBe(true);
  });

  it('ends cleanly after queued events when Director closes', async () => {
    installSocket();
    const jobs = new BrowserJobs(fakeJobsHttp());
    const stream = jobs.logsStream('job-1');
    const first = stream.next();
    await waitUntil(() => sockets.length === 1);
    const socket = sockets[0]!;
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ event: 'log_snapshot', logs: 'current' }) });
    socket.close();

    await expect(first).resolves.toEqual({ done: false, value: { type: 'snapshot', logs: 'current' } });
    await expect(stream.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it('aborts a pending read, closes the socket, and does not dial again', async () => {
    installSocket();
    const controller = new AbortController();
    const jobs = new BrowserJobs(fakeJobsHttp());
    const stream = jobs.logsStream('job-1', { signal: controller.signal });
    const first = stream.next();
    await waitUntil(() => sockets.length === 1);
    const socket = sockets[0]!;
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ event: 'log_snapshot', logs: 'current' }) });
    await expect(first).resolves.toEqual({ done: false, value: { type: 'snapshot', logs: 'current' } });

    const pending = stream.next();
    controller.abort();
    await expect(pending).resolves.toEqual({ done: true, value: undefined });
    await stream.return(undefined);
    expect(socket.closed).toBe(true);
    expect(sockets).toHaveLength(1);
  });
});
