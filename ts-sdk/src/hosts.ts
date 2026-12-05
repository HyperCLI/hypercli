/** Foreground Node endpoints. Credentials are supplied by their respective principals. */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createConnection, createServer, type Socket } from 'node:net';
import { CleanupError, prepare, type HostResource } from './hosts/operation.js';
import { bridge, Channel, Control, HostUnavailableError, port, sendBytes, text, type RelayOptions } from './hosts/wire.js';

import { ConnectApprovals, type ConnectGrant, type ApprovedHostConnect, type HostConnectRequest, type RuntimeOptions } from './hosts/interactive.js';
export type { ApprovedHostConnect, HostConnectChoice, HostConnectRequest } from './hosts/interactive.js';
export { HostUnavailableError };
export type { HostResource, RelayOptions };
export interface Publication { exposure: string; close(): Promise<void> }
/** close waits for local teardown. Unexpected loss of control rejects; it is not a host stop receipt. */
export interface HostForward { address: string; readonly closed: Promise<void>; close(): Promise<void> }
export interface HostExecResult { stdout: Buffer; stderr: Buffer; exitCode: number }
export class HostExecError extends Error {
  constructor(readonly reason: 'launch_failed' | 'timed_out' | 'stopped' | 'unknown') {
    super(`Host exec: ${reason}`); this.name = 'HostExecError';
  }
}

interface Offer {
  resource: Awaited<ReturnType<typeof prepare>>;
  expires: number;
  spent: boolean;
  active: Map<Channel, Promise<void>>;
  cleanupError?: CleanupError;
  fence: AbortController;
}
async function stop(offer: Offer) {
  offer.fence.abort();
  for (const leg of offer.active.keys()) leg.close();
  await Promise.all(offer.active.values());
  if (offer.cleanupError) throw offer.cleanupError;
}

export class HostPublisher {
  private readonly control: Control;
  private readonly offers = new Map<string, Offer>();
  private readonly pending = new Map<string, { offer: Offer; resolve(id: string): void; reject(error: Error): void }>();
  private readonly cleanup: Promise<void>;
  private closing = false;
  private cleanupError?: CleanupError;
  private readonly retiring = new Set<Promise<unknown>>();
  private constructor(private options: RelayOptions, channel: Channel, private proof: string) {
    this.control = new Control(channel, frame => this.handle(frame));
    this.cleanup = this.control.ended.catch(() => {}).then(async () => {
      for (const entry of this.pending.values()) entry.reject(new Error('Publisher disconnected'));
      this.pending.clear();
      await Promise.all([...this.offers.values()].map(stop));
      await Promise.all(this.retiring);
      if (this.cleanupError) throw this.cleanupError;
      this.offers.clear();
    });
    void this.cleanup.catch(() => {});
  }
  static async register(options: RelayOptions & { host: string }): Promise<HostPublisher> {
    const config = { ...options, baseUrl: String(options.baseUrl) };
    const channel = new Channel(config, 'control', { role: 'host', name: config.host, accepts_requests: false });
    try {
      const hello = await channel.event(5000);
      if (hello.type !== 'advertised') throw new Error('Host not registered');
      return new HostPublisher(config, channel, text(hello.host_proof));
    } catch (e) { channel.close(); throw e; }
  }
  async publish(agent: string, operation: HostResource): Promise<Publication> {
    const resource = await prepare(operation);
    if (this.offers.size + this.pending.size >= 16) throw new Error('Publication limit reached');
    const offer: Offer = { resource, expires: 0, spent: false, active: new Map(), fence: new AbortController() };
    const publisher = randomUUID();
    const timer = setTimeout(() => this.control.channel.close(), 5000);
    try {
      const exposure = await new Promise<string>((resolve, reject) => {
        this.pending.set(publisher, { offer, resolve, reject });
        void this.control.channel.send({ type: 'publish', agent, publisher, operation: resource.wire }).catch(reject);
      });
      let closing: Promise<void> | undefined;
      return { exposure, close: () => closing ??= this.withdraw(exposure, offer) };
    } finally { this.pending.delete(publisher); clearTimeout(timer); }
  }
  private async withdraw(id: string, offer: Offer) {
    await stop(offer);
    this.offers.delete(id);
    // Even an already-consumed offer gets a relay acknowledgement. A lost
    // control socket cannot certify withdrawal.
    await this.control.channel.send({ type: 'withdraw', exposure: id });
    await this.control.barrier();
  }
  private handle(frame: Record<string, unknown>) {
    if (frame.type === 'unavailable' && typeof frame.publisher === 'string') {
      this.pending.get(frame.publisher)?.reject(new HostUnavailableError());
      this.pending.delete(frame.publisher);
      return;
    }
    if (frame.type === 'published') {
      const pending = this.pending.get(text(frame.publisher));
      const id = text(frame.exposure);
      if (!pending || this.offers.has(id)) throw new Error('Unexpected publication receipt');
      this.offers.set(id, pending.offer);
      this.pending.delete(text(frame.publisher));
      pending.resolve(id);
      return;
    }
    if (frame.type === 'request') {
      void this.control.channel.send({ type: 'decline', handle: frame.handle }).catch(() => this.control.channel.close());
      return;
    }
    if (typeof frame.handle !== 'string') return;
    const offer = this.offers.get(frame.handle);
    if (!offer || offer.fence.signal.aborted) return;
    if (frame.type === 'claimed') {
      if (frame.exposure !== frame.handle || !Number.isSafeInteger(frame.expires_at_ms) || offer.expires) {
        throw new Error('Invalid host claim');
      }
      offer.expires = performance.now() + Math.min(300000, Number(frame.expires_at_ms) - Date.now());
    } else if (frame.type === 'closed' || frame.type === 'stop') {
      this.offers.delete(frame.handle);
      const done = stop(offer).catch(err => { this.cleanupError = err; });
      this.retiring.add(done);
      void done.finally(() => this.retiring.delete(done));
    } else if (frame.type === 'open' && performance.now() < offer.expires && !offer.spent && offer.active.size < 16) {
      const leg = new Channel(this.options, 'streams', { role: 'host', host_proof: this.proof, ticket: text(frame.ticket) });
      offer.spent = !!offer.resource.run;
      const task = this.serve(offer, leg).catch(err => {
        if (err instanceof CleanupError) offer.cleanupError = err;
      }).finally(() => { leg.close(); offer.active.delete(leg); });
      offer.active.set(leg, task);
    }
  }
  private async serve(offer: Offer, leg: Channel) {
    await leg.paired();
    offer.fence.signal.throwIfAborted();
    if (performance.now() >= offer.expires) throw new HostUnavailableError();
    const local = new AbortController();
    const abort = () => local.abort();
    offer.fence.signal.addEventListener('abort', abort, { once: true });
    void leg.closed.then(abort);
    const deadline = setTimeout(abort, offer.expires - performance.now());
    try {
      if (offer.resource.run) await offer.resource.run(leg, local.signal);
      else {
        const socket = createConnection({ host: '127.0.0.1', port: offer.resource.target, allowHalfOpen: true, signal: local.signal });
        await bridge(socket, leg);
      }
    } finally { clearTimeout(deadline); offer.fence.signal.removeEventListener('abort', abort); }
  }
  /** Close this local publisher and await its local legs; not a remote receipt. */
  get closed(): Promise<void> {
    return this.cleanup.then(() => {
      if (!this.closing) throw new Error('Publisher control disconnected');
    });
  }
  async close() {
    this.closing = true;
    this.control.channel.close();
    await this.cleanup;
  }
}

export async function listHosts(options: RelayOptions & { proof?: string }): Promise<{handle: string; accepts_requests: boolean | null}[]> {
  const identity = options.proof === undefined ? { role: 'host' } : { role: 'runtime', proof: options.proof };
  const channel = new Channel(options, 'control', { ...identity, type: 'list' });
  try {
    const frame = await channel.event(5000);
    if (frame.type !== 'hosts') throw new Error('Invalid host list response');
    if (Array.isArray(frame.hosts)) return frame.hosts.map(row => {
      if (!row || typeof row.handle !== 'string' || (row.accepts_requests !== null && typeof row.accepts_requests !== 'boolean')) {
        throw new Error('Invalid host presence');
      }
      return { handle: row.handle, accepts_requests: row.accepts_requests };
    });
    if (!Array.isArray(frame.names)) throw new Error('Missing host list');
    return frame.names.map(name => ({ handle: text(name), accepts_requests: null }));
  } finally { channel.close(); }
}

export class HostRuntime {
  readonly #approvals = new ConnectApprovals();
  readonly #options: RuntimeOptions;
  constructor(options: RuntimeOptions) {
    if (!options.proof) throw new Error('Missing runtime proof');
    this.#options = { ...options, baseUrl: String(options.baseUrl) };
  }
  private socket(channel: 'streams' | 'control', fields: Record<string, unknown>, approval?: ConnectGrant) {
    return new Channel(this.#options, channel, { role: 'runtime', proof: this.#options.proof, ...fields }, approval);
  }
  requestConnect(request: HostConnectRequest) {
    return this.#approvals.ask(request, hello => this.socket('control', hello));
  }
  private async claim(selector: Record<string, unknown>, approval?: ConnectGrant) {
    const channel = this.socket('control', { request_id: randomUUID(), ...selector }, approval);
    try {
      const frame = await channel.event(5000);
      if (frame.type === 'unavailable') throw new HostUnavailableError();
      if (frame.type !== 'approved' || !frame.operation || typeof frame.operation !== 'object') throw new Error('Invalid claim response');
      return { channel, op: frame.operation as Record<string, unknown> };
    } catch (err) { channel.close(); throw err; }
  }
  async connect(request: { host: string; port: number; localPort?: number }): Promise<HostForward> {
    const target = port(request.port);
    const local = request.localPort === undefined ? 0 : port(request.localPort);
    return this.forward(target, local, { name: request.host, operation: { kind: 'connect', port: target } });
  }
  async connectApproved(choice: ApprovedHostConnect, localPort?: number): Promise<HostForward> {
    const local = localPort === undefined ? 0 : port(localPort);
    const { target, selector, approval } = this.#approvals.take(choice);
    return this.forward(target, local, selector, approval);
  }
  private async forward(target: number, local: number, selector: Record<string, unknown>, approval?: ConnectGrant): Promise<HostForward> {
    const { channel, op } = await this.claim(selector, approval);
    const clients = new Map<string, Socket>();
    const legs = new Set<Channel>();
    const server = createServer({ allowHalfOpen: true }, socket => {
      if (clients.size >= 16) { socket.destroy(); return; }
      const id = randomUUID();
      clients.set(id, socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => clients.delete(id));
      void channel.send({ type: 'open', client_id: id }).catch(() => socket.destroy());
    });
    const control = new Control(channel, frame => {
      if (frame.type !== 'open') throw new Error('Unexpected forward event');
      const socket = clients.get(text(frame.client_id));
      if (!socket) return;
      const leg = this.socket('streams', { ticket: text(frame.ticket) });
      legs.add(leg);
      void leg.paired().then(() => bridge(socket, leg)).catch(() => socket.destroy())
        .finally(() => { leg.close(); legs.delete(leg); });
    });
    const cleanup = control.ended.catch(() => {}).then(async () => {
      for (const socket of clients.values()) socket.destroy();
      for (const leg of legs) leg.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    try {
      if (op.kind !== 'connect' || op.port !== target) throw new Error('Unexpected published port');
      server.listen({ host: '127.0.0.1', port: local });
      await once(server, 'listening');
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Missing bound endpoint');
      await channel.send({ type: 'ready', port: addr.port });
      let closing: Promise<void> | undefined;
      const close = async () => {
        const connected = channel.connected;
        channel.close();
        await cleanup;
        if (!connected) throw new Error('Forward control disconnected');
      };
      return {
        address: `${addr.address}:${addr.port}`,
        get closed() {
          return cleanup.then(() => {
            if (!closing) throw new Error('Forward control disconnected');
          });
        },
        close: () => closing ??= close(),
      };
    } catch (err) { channel.close(); await cleanup; throw err; }
  }
  async exec(request: { exposure: string; stdin?: Uint8Array }): Promise<HostExecResult> {
    const { channel, op } = await this.claim({
      exposure: request.exposure, kind: request.stdin === undefined ? 'exec' : 'exec_with_stdin',
    });
    let leg: Channel | undefined;
    try {
      if (op.kind !== 'exec' || (request.stdin !== undefined && op.piped_stdin !== true)) throw new Error('Input not published');
      const seconds = op.timeout ?? 30;
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 300) throw new Error('Invalid exec timeout');
      const id = randomUUID();
      await channel.send({ type: 'open', client_id: id });
      const open = await channel.event(5000);
      if (open.type !== 'open' || open.client_id !== id) throw new Error('Unexpected exec stream');
      const stream = leg = this.socket('streams', { ticket: text(open.ticket) });
      const control = new Control(channel, () => { throw new Error('Unexpected exec control event'); });
      const deadline = setTimeout(() => stream.close(), (seconds + 12) * 1000);
      try {
        await stream.paired();
        const input = async () => {
          if (request.stdin) await sendBytes(stream, Buffer.from(request.stdin), 73);
          await stream.send(Buffer.from('F'));
        };
        const [, result] = await Promise.race([
          Promise.all([input(), readResult(stream)]), control.ended,
        ]);
        return result;
      } finally { clearTimeout(deadline); }
    } finally { leg?.close(); channel.close(); }
  }
}

async function readResult(stream: Channel): Promise<HostExecResult> {
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  let size = 0;
  for (;;) {
    const frame = await stream.binary();
    if (frame[0] === 88 && frame.length === 5) return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode: frame.readInt32BE(1) };
    if (frame[0] === 90 && frame.length === 2) {
      const reasons = { L: 'launch_failed', T: 'timed_out', S: 'stopped', U: 'unknown' } as const;
      const reason = reasons[String.fromCharCode(frame[1]) as keyof typeof reasons];
      if (reason) throw new HostExecError(reason);
    }
    if (frame[0] !== 79 && frame[0] !== 69) throw new Error('Invalid exec output');
    size += frame.length - 1;
    if (size > 256 * 1024) throw new Error('Exec output limit exceeded');
    if (frame.length > 1) (frame[0] === 79 ? stdout : stderr).push(frame.subarray(1));
  }
}
