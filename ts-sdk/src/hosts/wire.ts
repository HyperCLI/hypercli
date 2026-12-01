import { once } from 'node:events';
import type { Socket } from 'node:net';
import WebSocket from 'ws';

export class HostUnavailableError extends Error {
  constructor() { super('Host resource unavailable'); this.name = 'HostUnavailableError'; }
}

export interface RelayOptions { baseUrl: string | URL; bearer: string }
type Hello = Record<string, unknown>;
type Frame = { data: Buffer; binary: boolean };

/** Single reader; preserve WebSocket message boundaries and bound unsolicited data. */
export class Channel {
  private readonly ws: WebSocket;
  private readonly queue: Frame[] = [];
  private bytes = 0;
  private wake?: () => void;
  private error?: Error;
  readonly closed: Promise<void>;

  constructor(options: RelayOptions, channel: 'control' | 'streams', hello: Hello) {
    const url = new URL(options.baseUrl);
    if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' &&
      ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) {
      throw new Error('Host relay requires WSS or a loopback test endpoint');
    }
    if (!options.bearer || url.username || url.password || url.search || url.hash) {
      throw new Error('Invalid host relay configuration');
    }
    url.pathname = `${url.pathname.replace(/\/$/, '')}/hosts/${channel}`;
    this.ws = new WebSocket(url, { maxPayload: 65536, handshakeTimeout: 5000, perMessageDeflate: false });
    this.closed = new Promise(resolve => this.ws.once('close', (code) => {
      this.error = code === 1008 ? new HostUnavailableError() : new Error('Host transport closed');
      this.wake?.();
      resolve();
    }));
    this.ws.on('error', () => this.close());
    this.ws.once('open', () => {
      void this.send({ ...hello, bearer: options.bearer }).catch(() => this.close());
    });
    this.ws.on('message', (data: Buffer, binary) => {
      if (this.bytes + data.length > 1024 * 1024 || this.queue.length >= 256) return this.close();
      this.queue.push({ data, binary });
      this.bytes += data.length;
      this.wake?.();
    });
  }

  close() { this.ws.terminate(); }
  get connected() { return this.ws.readyState === WebSocket.OPEN; }
  async next(ms?: number): Promise<Frame> {
    if (!this.queue.length && !this.error) {
      const timer = ms === undefined ? undefined : setTimeout(() => this.close(), ms);
      try { await new Promise<void>(resolve => { this.wake = resolve; }); }
      finally { clearTimeout(timer); this.wake = undefined; }
    }
    const frame = this.queue.shift();
    if (!frame) throw this.error ?? new Error('Missing relay frame');
    this.bytes -= frame.data.length;
    return frame;
  }
  async event(ms?: number): Promise<Record<string, unknown>> {
    const frame = await this.next(ms);
    if (frame.binary) throw new Error('Expected host control message');
    const value = JSON.parse(frame.data.toString());
    if (!value || typeof value !== 'object' || typeof value.type !== 'string') throw new Error('Invalid control message');
    return value;
  }
  async binary(): Promise<Buffer> {
    const frame = await this.next();
    if (!frame.binary) throw new Error('Expected binary stream frame');
    return frame.data;
  }
  async paired() {
    const frame = await this.next(11000);
    if (frame.binary || frame.data.toString() !== 'ready') throw new Error('Host stream was not paired');
  }
  async send(value: Buffer | Hello): Promise<void> {
    await new Promise<void>((resolve, reject) => this.ws.send(
      Buffer.isBuffer(value) ? value : JSON.stringify(value), err => err ? reject(err) : resolve()));
  }
}

export function text(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Missing relay field');
  return value;
}

/** One reader for a long-lived control socket. Pongs acknowledge pings in send order. */
export class Control {
  readonly ended: Promise<never>;
  private readonly pongs: Array<{ resolve(): void; reject(e: Error): void }> = [];
  constructor(readonly channel: Channel, onEvent: (frame: Record<string, unknown>) => void) {
    const timer = setInterval(() => { void this.barrier().catch(() => channel.close()); }, 5000);
    this.ended = (async (): Promise<never> => {
      try {
        for (;;) {
          const frame = await channel.event(20000);
          if (frame.type === 'pong') this.pongs.shift()?.resolve();
          else onEvent(frame);
        }
      } finally {
        channel.close();
        clearInterval(timer);
        for (const waiter of this.pongs.splice(0)) waiter.reject(new Error('Host control closed'));
      }
    })();
    void this.ended.catch(() => {});
  }
  barrier(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.pongs.push({ resolve, reject });
      void this.channel.send({ type: 'ping' }).catch(err => { reject(err); this.channel.close(); });
    });
  }
}

export function port(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new RangeError('Invalid TCP port');
  return value;
}

export async function sendBytes(channel: Channel, bytes: Buffer, tag?: number) {
  for (let i = 0; i < bytes.length; i += 32768) {
    const piece = bytes.subarray(i, i + 32768);
    await channel.send(tag === undefined ? piece : Buffer.concat([Buffer.from([tag]), piece]));
  }
}

export async function bridge(socket: Socket, channel: Channel) {
  // Each direction has its own EOF; an upload half-close still permits a reply.
  const upload = async () => {
    for await (const bytes of socket.iterator({ destroyOnReturn: false })) await sendBytes(channel, bytes);
    await channel.send(Buffer.alloc(0));
  };
  const download = async () => {
    for (;;) {
      const bytes = await channel.binary();
      if (!bytes.length) {
        socket.end();
        if (!socket.writableFinished) await once(socket, 'finish');
        return;
      }
      await new Promise<void>((resolve, reject) => socket.write(bytes, err => err ? reject(err) : resolve()));
    }
  };
  const reset = () => channel.close();
  socket.on('error', reset);
  try { await Promise.all([upload(), download()]); }
  finally { channel.close(); socket.destroy(); socket.off('error', reset); }
}
