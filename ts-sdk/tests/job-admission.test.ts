/**
 * Every job client socket dial mints an admission ticket; the legacy job_key is only the fallback.
 *
 * Director admits `Sec-WebSocket-Protocol: job-ticket, <ticket>` (never a URL credential).
 * Deployments that issue no ticket yet are dialed exactly as before.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APIError } from '../src/errors.js';
import { BrowserJobs } from '../src/browser-jobs.js';
import { HyperCLI } from '../src/client.js';
import type { HTTPClient } from '../src/http.js';
import { jobFromDict } from '../src/job-codecs.js';
import { Jobs } from '../src/jobs.js';
import { LogStream, streamLogs } from '../src/logs.js';

const wsMock = vi.hoisted(() => {
  class MockWebSocket {
    static instances: MockWebSocket[] = [];
    readonly handlers: Record<string, Array<(...args: any[]) => void>> = {};
    closed = false;

    constructor(readonly url: string, readonly protocols?: string | string[]) {
      MockWebSocket.instances.push(this);
      // Like a real socket: it opens, or Director refuses the upgrade with an
      // HTTP status, on a later tick.
      queueMicrotask(() => {
        if (state.refuseAll || (state.refuseTicketed && protocols?.length)) {
          this.emit('error', new Error('Unexpected server response: 403'));
          this.close();
        } else {
          this.emit('open');
        }
      });
    }

    on(event: string, handler: (...args: any[]) => void): this {
      this.handlers[event] = [...(this.handlers[event] ?? []), handler];
      return this;
    }

    once(event: string, handler: (...args: any[]) => void): this {
      const wrapped = (...args: any[]) => {
        this.off(event, wrapped);
        handler(...args);
      };
      return this.on(event, wrapped);
    }

    off(event: string, handler: (...args: any[]) => void): this {
      this.handlers[event] = (this.handlers[event] ?? []).filter((candidate) => candidate !== handler);
      return this;
    }

    emit(event: string, ...args: any[]): void {
      for (const handler of this.handlers[event] ?? []) handler(...args);
    }

    close(): void {
      this.closed = true;
      this.emit('close');
    }
  }
  // refuseTicketed: Director predates tickets or lacks its keys. refuseAll: nothing is admitted.
  const state = { refuseTicketed: false, refuseAll: false };
  return { MockWebSocket, ...state, state };
});

vi.mock('ws', () => ({ default: wsMock.MockWebSocket }));

class FakeBrowserWebSocket {
  static instances: FakeBrowserWebSocket[] = [];
  // refuseTicketed: Director predates tickets or lacks its keys. refuseAll: nothing is admitted.
  static refuseTicketed = false;
  static refuseAll = false;
  readonly handlers: Record<string, Array<(event: any) => void>> = {};
  closed = false;

  constructor(readonly url: string, readonly protocols?: string | string[]) {
    FakeBrowserWebSocket.instances.push(this);
    // A browser socket opens, or fails before opening, on a later tick.
    queueMicrotask(() => {
      if (
        FakeBrowserWebSocket.refuseAll
        || (FakeBrowserWebSocket.refuseTicketed && protocols?.length)
      ) {
        this.emit('error');
        this.emit('close', { code: 1006 });
      } else {
        this.emit('open');
      }
    });
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    this.handlers[type] = [...(this.handlers[type] ?? []), listener];
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.handlers[type] = (this.handlers[type] ?? []).filter((candidate) => candidate !== listener);
  }

  emit(type: string, event: any = {}): void {
    for (const listener of this.handlers[type] ?? []) listener(event);
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }
}

const JOB = {
  job_id: 'job-1', job_key: 'job-key-123', state: 'running', gpu_type: 'l40s', gpu_count: 1, region: 'oh',
  interruptible: true, price_per_hour: 1.2, price_per_second: 1.2 / 3600, docker_image: 'nvidia/cuda', runtime: 120,
};
const TICKET = 'header.payload.signature';
const BASE = 'wss://api.hypercli.com/orchestra/ws';
const SERVER_WS = 'wss://director.example.test/orchestra/ws';
const SOCKET_PATH: Record<string, string> = { shell: 'shell', metrics: 'metrics/jobs', lifecycle: 'lifecycle', logs: 'logs' };
const LEGACY: Record<string, string> = {
  shell: `${BASE}/shell/job-1?token=job-key-123&shell=%2Fbin%2Fbash`,
  metrics: `${BASE}/metrics/jobs/job-key-123?interval=5`,
  lifecycle: `${BASE}/lifecycle/job-key-123`,
  logs: `${BASE}/logs/job-key-123`,
};
const TICKETED: Record<string, string> = {
  shell: `${SERVER_WS}/shell/job-1`,
  metrics: `${SERVER_WS}/metrics/jobs/job-1?interval=5`, // the client's own interval rides along
  lifecycle: `${SERVER_WS}/lifecycle/job-1`, logs: `${SERVER_WS}/logs/job-1`,
};
const FRAME: Record<string, string> = {
  metrics: JSON.stringify({
    event: 'metrics_snapshot', data: { gpus: [], system: { cpu_percent: 1, cpu_cores: 1, memory_used_mb: 1, memory_limit_mb: 2 } },
  }),
  lifecycle: JSON.stringify({ event: 'job_lifecycle_tick', job_id: 'job-1', state: 'running' }),
  logs: JSON.stringify({ event: 'log', log: 'later\n' }),
};

type Answer = (purpose: string, shell?: string) => unknown;

function ticketBody(purpose: string): Record<string, unknown> {
  return { job_id: 'job-1', ticket: TICKET, expires_at: '2026-12-15T12:05:00Z', ws_url: `${SERVER_WS}/${SOCKET_PATH[purpose]}/job-1` };
}

type FakeHTTP = HTTPClient & { calls: unknown[][]; mints(): unknown[][]; jobFetches(): unknown[][] };

function http(answer: Answer = ticketBody, job: Record<string, unknown> = JOB): FakeHTTP {
  const calls: unknown[][] = [];
  const client = {
    base: 'https://api.hypercli.com', // browser-jobs reads the public getter
    baseUrl: 'https://api.hypercli.com', // the Jobs doubles in this suite hand-build the private field
    calls,
    get: vi.fn(async (path: string) => {
      calls.push(['get', path]);
      return path.endsWith('/logs') ? { logs: 'earlier\n' } : { ...job };
    }),
    post: vi.fn(async (path: string, body: { purpose: string; shell?: string }) => {
      calls.push(['post', path, body]);
      expect(path).toBe('/api/jobs/job-1/ticket');
      return answer(body.purpose, body.shell);
    }),
  };
  const fake = client as unknown as FakeHTTP;
  fake.mints = () => calls.filter((call) => call[0] === 'post');
  fake.jobFetches = () => calls.filter((call) => call[0] === 'get' && call[1] === '/api/jobs/job-1');
  return fake;
}

type Site = 'shell' | 'metrics' | 'lifecycle' | 'logs';
const NODE_SITES: Site[] = ['shell', 'metrics', 'lifecycle'];
const BROWSER_SITES: Site[] = ['metrics', 'lifecycle'];

async function dialNode(site: Site, client: FakeHTTP): Promise<void> {
  const jobs = new Jobs(client);
  if (site === 'shell') {
    const opened = jobs.shellConnect('job-1');
    await settled();
    wsMock.MockWebSocket.instances.at(-1)?.emit('open');
    await opened;
    return;
  }
  const stream = site === 'metrics' ? jobs.metricsStream('job-1') : jobs.lifecycleStream('job-1');
  const next = stream.next();
  await settled();
  wsMock.MockWebSocket.instances.at(-1)?.emit('message', Buffer.from(FRAME[site]));
  await next;
  await stream.return(undefined);
}

async function dialBrowser(site: Site, client: FakeHTTP): Promise<void> {
  const jobs = new BrowserJobs(client);
  const stream = site === 'metrics' ? jobs.metricsStream('job-1') : jobs.lifecycleStream('job-1');
  const next = stream.next();
  await settled();
  FakeBrowserWebSocket.instances.at(-1)?.emit('message', { data: FRAME[site] });
  await next;
  await stream.return(undefined);
}

async function settled(): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  wsMock.MockWebSocket.instances = [];
  wsMock.state.refuseTicketed = false;
  wsMock.state.refuseAll = false;
  FakeBrowserWebSocket.instances = [];
  FakeBrowserWebSocket.refuseTicketed = false;
  FakeBrowserWebSocket.refuseAll = false;
});

// --- the public mint -----------------------------------------------------------------------

describe('job admission tickets', () => {
  it('posts the purpose and, for a shell, the shell it will run', async () => {
    const client = http();
    const ticket = await new Jobs(client).ticket('job-1', 'shell', '/bin/zsh');
    expect(client.post).toHaveBeenCalledWith('/api/jobs/job-1/ticket', { purpose: 'shell', shell: '/bin/zsh' });
    expect(ticket).toEqual({
      jobId: 'job-1', ticket: TICKET, expiresAt: '2026-12-15T12:05:00Z', wsUrl: `${SERVER_WS}/shell/job-1`,
    });
    await new Jobs(client).ticket('job-1', 'logs');
    expect(client.post).toHaveBeenLastCalledWith('/api/jobs/job-1/ticket', { purpose: 'logs' });
  });

  it('is offered by the browser client too', async () => {
    const client = http();
    const ticket = await new BrowserJobs(client).ticket('job-1', 'lifecycle');
    expect(client.post).toHaveBeenCalledWith('/api/jobs/job-1/ticket', { purpose: 'lifecycle' });
    expect(ticket.ticket).toBe(TICKET);
  });

  // --- every dial mints once and presents the ticket only as the subprotocol ---------------

  it.each(NODE_SITES)('node %s: mints one ticket and dials the server URL with it as the subprotocol', async (site) => {
    const client = http();
    await dialNode(site, client);
    const body = site === 'shell' ? { purpose: 'shell', shell: '/bin/bash' } : { purpose: site };
    expect(client.mints()).toEqual([['post', '/api/jobs/job-1/ticket', body]]);
    expect(client.jobFetches()).toEqual([]); // a ticket needs no job lookup
    expect(wsMock.MockWebSocket.instances.map((socket) => [socket.url, socket.protocols])).toEqual([
      [TICKETED[site], ['job-ticket', TICKET]],
    ]);
  });

  it.each(BROWSER_SITES)('browser %s: mints one ticket and requests it as the subprotocol', async (site) => {
    vi.stubGlobal('WebSocket', FakeBrowserWebSocket);
    const client = http();
    await dialBrowser(site, client);
    expect(client.mints()).toEqual([['post', '/api/jobs/job-1/ticket', { purpose: site }]]);
    expect(client.jobFetches()).toEqual([]);
    expect(FakeBrowserWebSocket.instances.map((socket) => [socket.url, socket.protocols])).toEqual([
      [TICKETED[site], ['job-ticket', TICKET]],
    ]);
  });

  it('mints again on every redial', async () => {
    vi.stubGlobal('WebSocket', FakeBrowserWebSocket);
    const client = http();
    for (let dial = 0; dial < 3; dial += 1) {
      await dialNode('lifecycle', client);
      await dialBrowser('lifecycle', client);
    }
    expect(client.mints()).toHaveLength(6);
    expect(wsMock.MockWebSocket.instances).toHaveLength(3);
    expect(FakeBrowserWebSocket.instances).toHaveLength(3);
  });

  it('never puts the ticket or the job_key in a ticketed URL', async () => {
    const client = http();
    for (const site of NODE_SITES) await dialNode(site, client);
    expect(wsMock.MockWebSocket.instances.every(({ url }) => !url.includes(TICKET) && !url.includes('job-key-123'))).toBe(true);
  });

  // --- LogStream and streamLogs: a ticket per dial, on the client's own base (F9) -----------

  function hyperCli(apiUrl = 'https://client.example.test/api') {
    const client = new HyperCLI({ apiKey: 'fixture-key', apiUrl });
    const ticket = vi.spyOn(client.jobs, 'ticket');
    const get = vi.spyOn(client.jobs, 'get').mockResolvedValue(jobFromDict(JOB));
    vi.spyOn(client.jobs, 'logs').mockResolvedValue('earlier\n');
    return { client, ticket, get };
  }

  it.each([
    ['https://director.example.test/orchestra/ws/logs/job-1', 'wss://client.example.test/orchestra/ws/logs/job-1'],
    ['wss://director.example.test/orchestra/ws/logs/job-1', 'wss://director.example.test/orchestra/ws/logs/job-1'],
    ['not a url', 'wss://client.example.test/orchestra/ws/logs/job-1'],
    [null, 'wss://client.example.test/orchestra/ws/logs/job-1'],
  ])('LogStream mints once and dials %s (never the global config base)', async (wsUrl, expectedUrl) => {
    vi.stubEnv('HYPER_API_BASE', 'https://global-config.example.test'); // must not win over the client
    const { client, ticket, get } = hyperCli();
    ticket.mockResolvedValue({ jobId: 'job-1', ticket: TICKET, expiresAt: null, wsUrl });
    const stream = new LogStream(client, 'job-1', undefined, false);
    const opened = stream.connect();
    await settled();
    expect(ticket).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(wsMock.MockWebSocket.instances.map((socket) => [socket.url, socket.protocols])).toEqual([
      [expectedUrl, ['job-ticket', TICKET]],
    ]);
    wsMock.MockWebSocket.instances[0]?.emit('open');
    await opened;
    await stream.close();
  });

  it('LogStream falls back to the job_key on the client base when no ticket is issued', async () => {
    vi.stubEnv('HYPER_API_BASE', 'https://global-config.example.test');
    const { client, ticket } = hyperCli();
    ticket.mockRejectedValue(new APIError(503, 'admission tickets not configured'));
    const stream = new LogStream(client, 'job-1');
    const opened = stream.connect();
    await settled();
    expect(ticket).toHaveBeenCalledTimes(1);
    expect(wsMock.MockWebSocket.instances.map((socket) => [socket.url, socket.protocols])).toEqual([
      ['wss://client.example.test/orchestra/ws/logs/job-key-123', undefined],
    ]);
    wsMock.MockWebSocket.instances[0]?.emit('open');
    await opened;
    await stream.close();
  });

  it('a job_key handed to LogStream is the fallback, not a shortcut past the mint', async () => {
    const { client, ticket, get } = hyperCli();
    ticket.mockRejectedValue(new APIError(404, 'Not Found'));
    const stream = new LogStream(client, 'job-1', 'handed-over-key');
    const opened = stream.connect();
    await settled();
    expect(ticket).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(wsMock.MockWebSocket.instances[0]?.url).toBe('wss://client.example.test/orchestra/ws/logs/handed-over-key');
    wsMock.MockWebSocket.instances[0]?.emit('open');
    await opened;
    await stream.close();
  });

  it('streamLogs mints once per dial', async () => {
    const { client, ticket } = hyperCli();
    ticket.mockResolvedValue({ jobId: 'job-1', ticket: TICKET, expiresAt: null, wsUrl: null });
    const lines: string[] = [];
    const streaming = streamLogs(client, 'job-1', (line) => lines.push(line), { pollStateInterval: 5 });
    await settled();
    expect(ticket).toHaveBeenCalledTimes(1);
    const socket = wsMock.MockWebSocket.instances[0];
    expect([socket?.url, socket?.protocols]).toEqual([
      'wss://client.example.test/orchestra/ws/logs/job-1', ['job-ticket', TICKET],
    ]);
    socket?.emit('open');
    await settled(); // the stream attaches its readers once connect() resolves
    socket?.emit('message', Buffer.from(FRAME.logs));
    await settled();
    socket?.close();
    await streaming;
    expect(lines).toEqual(['earlier', 'later', 'earlier']); // initial fetch, the live line, the final fetch
  });

  // --- without a ticket the legacy job_key dials exactly as before ---------------------------

  const REFUSALS: Record<string, Answer> = {
    route_missing: () => { throw new APIError(404, 'Not Found'); },
    not_configured: () => { throw new APIError(503, 'admission tickets not configured'); },
    no_grant: () => { throw new APIError(403, 'Access denied'); },
    malformed: () => ({}),
    blank_ticket: () => ({ ...ticketBody('logs'), ticket: '' }),
  };

  it.each(Object.entries(REFUSALS))('node sites fall back to the job_key URL when the mint %s', async (_, answer) => {
    for (const site of NODE_SITES) {
      wsMock.MockWebSocket.instances = [];
      const client = http(answer);
      await dialNode(site, client);
      expect(client.mints()).toHaveLength(1);
      expect(client.jobFetches()).toEqual([['get', '/api/jobs/job-1']]);
      expect(wsMock.MockWebSocket.instances.map((socket) => [socket.url, socket.protocols])).toEqual([[LEGACY[site], undefined]]);
    }
  });

  it.each(Object.entries(REFUSALS))('browser sites fall back to the job_key URL when the mint %s', async (_, answer) => {
    vi.stubGlobal('WebSocket', FakeBrowserWebSocket);
    for (const site of BROWSER_SITES) {
      FakeBrowserWebSocket.instances = [];
      const client = http(answer);
      await dialBrowser(site, client);
      expect(client.mints()).toHaveLength(1);
      expect(FakeBrowserWebSocket.instances.map((socket) => [socket.url, socket.protocols])).toEqual([[LEGACY[site], undefined]]);
    }
  });

  it.each(['https://director.example.test/orchestra/ws/lifecycle/job-1', '', 'not a url', null])(
    'an unusable ws_url (%s) still dials by ticket on the client base', async (wsUrl) => {
      const client = http((purpose) => ({ ...ticketBody(purpose), ws_url: wsUrl }));
      await dialNode('lifecycle', client);
      expect(wsMock.MockWebSocket.instances.map((socket) => [socket.url, socket.protocols])).toEqual([
        [`${BASE}/lifecycle/job-1`, ['job-ticket', TICKET]],
      ]);
      expect(client.jobFetches()).toEqual([]);
    });

  it('keeps the interval query on a ticketed metrics dial', async () => {
    const client = http();
    const jobs = new Jobs(client);
    const stream = jobs.metricsStream('job-1', { interval: 7 });
    const next = stream.next();
    await settled();
    wsMock.MockWebSocket.instances.at(-1)?.emit('message', Buffer.from(FRAME.metrics));
    await next;
    await stream.return(undefined);
    expect(wsMock.MockWebSocket.instances[0]?.url).toBe(`${SERVER_WS}/metrics/jobs/job-1?interval=7`);
  });

  // --- a ticketed dial refused at the handshake is retried once by job_key -----------------

  const PROTOCOL = ['job-ticket', TICKET];
  const CLIENT_BASE: Record<string, string> = {
    shell: `${BASE}/shell/job-1`,
    metrics: `${BASE}/metrics/jobs/job-1?interval=5`,
    lifecycle: `${BASE}/lifecycle/job-1`,
    logs: `${BASE}/logs/job-1`,
  };
  const nodeDials = () => wsMock.MockWebSocket.instances.map((socket) => [socket.url, socket.protocols]);
  const browserDials = () => FakeBrowserWebSocket.instances.map((socket) => [socket.url, socket.protocols]);
  const quietWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  // Observe a stream's outcome from the start: a refused dial rejects before
  // the frames are due, and an unobserved rejection would be reported as an error.
  // The caller re-throws once it awaits the outcome.
  const settle = <T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  async function streamNodeOnce(site: 'shell' | 'metrics' | 'lifecycle', client: FakeHTTP): Promise<unknown[]> {
    const jobs = new Jobs(client);
    if (site === 'shell') {
      await (await jobs.shellConnect('job-1')).close();
      return ['opened'];
    }
    const stream = site === 'metrics' ? jobs.metricsStream('job-1') : jobs.lifecycleStream('job-1');
    const next = settle(stream.next());
    await settled();
    wsMock.MockWebSocket.instances.at(-1)?.emit('message', Buffer.from(FRAME[site]));
    const outcome = await next;
    if (!outcome.ok) throw outcome.error;
    await stream.return(undefined);
    return [outcome.value];
  }

  async function streamBrowserOnce(site: 'metrics' | 'lifecycle', client: FakeHTTP): Promise<unknown[]> {
    vi.stubGlobal('WebSocket', FakeBrowserWebSocket);
    const jobs = new BrowserJobs(client);
    const stream = site === 'metrics' ? jobs.metricsStream('job-1') : jobs.lifecycleStream('job-1');
    const next = settle(stream.next());
    await settled();
    FakeBrowserWebSocket.instances.at(-1)?.emit('message', { data: FRAME[site] });
    const outcome = await next;
    if (!outcome.ok) throw outcome.error;
    await stream.return(undefined);
    return [outcome.value];
  }

  async function streamLogStreamOnce(client: HyperCLI): Promise<string[]> {
    const stream = new LogStream(client, 'job-1', undefined, false);
    await stream.connect();
    const iterator = stream[Symbol.asyncIterator]();
    const next = iterator.next();
    await settled();
    wsMock.MockWebSocket.instances.at(-1)?.emit('message', Buffer.from(FRAME.logs));
    const { value } = await next;
    await stream.close();
    return [value];
  }

  it.each(NODE_SITES)('node %s: a ticketed dial refused at the handshake is retried once by job_key', async (site) => {
    wsMock.state.refuseTicketed = true;
    const warned = quietWarn();
    const client = http();
    expect(await streamNodeOnce(site, client)).toHaveLength(1); // the stream works, over the legacy dial
    expect(client.mints()).toHaveLength(1); // one ticket for this dial
    expect(client.jobFetches()).toEqual([['get', '/api/jobs/job-1']]); // the key was read once, for the retry
    expect(nodeDials()).toEqual([[TICKETED[site], PROTOCOL], [LEGACY[site], undefined]]);
    expect(warned).toHaveBeenCalledTimes(1);
    const line = String(warned.mock.calls[0][0]);
    expect(line).toContain('refused');
    expect(line).not.toContain(TICKET);
    expect(line).not.toContain('job-key-123');
  });

  it.each(BROWSER_SITES)('browser %s: a ticketed dial refused at the handshake is retried once by job_key', async (site) => {
    vi.stubGlobal('WebSocket', FakeBrowserWebSocket);
    FakeBrowserWebSocket.refuseTicketed = true;
    const warned = quietWarn();
    const client = http();
    expect(await streamBrowserOnce(site, client)).toHaveLength(1);
    expect(client.mints()).toHaveLength(1);
    expect(client.jobFetches()).toEqual([['get', '/api/jobs/job-1']]);
    expect(browserDials()).toEqual([[TICKETED[site], PROTOCOL], [LEGACY[site], undefined]]);
    expect(warned).toHaveBeenCalledTimes(1);
    expect(String(warned.mock.calls[0][0])).not.toContain(TICKET);
  });

  it('LogStream: a ticketed dial refused at the handshake is retried once by job_key', async () => {
    wsMock.state.refuseTicketed = true;
    const warned = quietWarn();
    const { client, ticket, get } = hyperCli();
    ticket.mockResolvedValue({ jobId: 'job-1', ticket: TICKET, expiresAt: null, wsUrl: null });
    expect(await streamLogStreamOnce(client)).toEqual(['later']);
    expect(ticket).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1); // the key was read once, for the retry
    expect(nodeDials()).toEqual([
      ['wss://client.example.test/orchestra/ws/logs/job-1', PROTOCOL],
      ['wss://client.example.test/orchestra/ws/logs/job-key-123', undefined],
    ]);
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it.each(NODE_SITES)('node %s: without a job key the refusal surfaces, with nothing to retry', async (site) => {
    wsMock.state.refuseTicketed = true;
    const warned = quietWarn();
    const client = http(undefined, { ...JOB, job_key: '' });
    await expect(streamNodeOnce(site, client)).rejects.toThrow(/403/);
    expect(nodeDials()).toEqual([[TICKETED[site], PROTOCOL]]);
    expect(warned).not.toHaveBeenCalled();
  });

  it('the legacy retry is never retried again', async () => {
    wsMock.state.refuseAll = true;
    const warned = quietWarn();
    await expect(streamNodeOnce('lifecycle', http())).rejects.toThrow(/403/);
    expect(nodeDials()).toEqual([[TICKETED.lifecycle, PROTOCOL], [LEGACY.lifecycle, undefined]]);
    expect(warned).toHaveBeenCalledTimes(1);
  });

  // --- a ticket never rides a plaintext ws:// URL -------------------------------------------

  const PLAIN = (site: Site) => TICKETED[site].replace('wss://', 'ws://');
  const plainTicket = (site: Site): Answer => (purpose) => ({ ...ticketBody(purpose), ws_url: PLAIN(site) });

  it.each(NODE_SITES)('node %s: a ticket never rides a plaintext ws:// URL', async (site) => {
    const client = http(plainTicket(site));
    await dialNode(site, client);
    expect(nodeDials()).toEqual([[CLIENT_BASE[site], PROTOCOL]]); // the client's own TLS base
    expect(client.jobFetches()).toEqual([]); // still by ticket
  });

  it.each(BROWSER_SITES)('browser %s: a ticket never rides a plaintext ws:// URL', async (site) => {
    vi.stubGlobal('WebSocket', FakeBrowserWebSocket);
    const client = http(plainTicket(site));
    await dialBrowser(site, client);
    expect(browserDials()).toEqual([[CLIENT_BASE[site], PROTOCOL]]);
    expect(client.jobFetches()).toEqual([]);
  });

  it('LogStream: a ticket never rides a plaintext ws:// URL', async () => {
    const { client, ticket } = hyperCli();
    ticket.mockResolvedValue({ jobId: 'job-1', ticket: TICKET, expiresAt: null, wsUrl: 'ws://director.example.test/orchestra/ws/logs/job-1' });
    expect(await streamLogStreamOnce(client)).toEqual(['later']);
    expect(nodeDials()).toEqual([['wss://client.example.test/orchestra/ws/logs/job-1', PROTOCOL]]);
  });

  it.each([...NODE_SITES, ...BROWSER_SITES])('%s: only a client configured for plain http may dial ws', async (site) => {
    const browser = BROWSER_SITES.includes(site as 'metrics');
    if (browser) vi.stubGlobal('WebSocket', FakeBrowserWebSocket);
    const client = Object.assign(http(plainTicket(site)), { base: 'http://localhost:8000', baseUrl: 'http://localhost:8000' });
    if (browser) await dialBrowser(site, client);
    else await dialNode(site, client);
    const dials = browser ? browserDials() : nodeDials();
    expect(dials).toEqual([[PLAIN(site), PROTOCOL]]);
  });

  it('LogStream: only a client configured for plain http may dial ws', async () => {
    const { client, ticket } = hyperCli('http://client.example.test/api');
    ticket.mockResolvedValue({ jobId: 'job-1', ticket: TICKET, expiresAt: null, wsUrl: 'ws://director.example.test/orchestra/ws/logs/job-1' });
    expect(await streamLogStreamOnce(client)).toEqual(['later']);
    expect(nodeDials()).toEqual([['ws://director.example.test/orchestra/ws/logs/job-1', PROTOCOL]]);
  });
});
