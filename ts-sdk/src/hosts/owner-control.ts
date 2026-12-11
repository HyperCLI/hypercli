/**
 * Same-user local control endpoint for an embedded or foreground publisher.
 * Mirrors the Rust SDK's `OwnerControl`: a length-prefixed JSON protocol on a
 * per-user Unix socket, sharing the endpoint name with the `hyper-proxy`
 * `requests`/`allow` CLI surface.
 *
 * Each frame is a 4-byte big-endian length followed by compact JSON, matching
 * the Rust endpoint exactly. The public TS shape uses camelCase; the wire keys
 * remain snake_case so the Rust CLI and this SDK interoperate against one
 * publisher.
 */
import { createServer, connect, type Socket } from 'node:net';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { HostResource } from './operation.js';

/** One prepared request as reviewed locally. Pass `id` verbatim to `allow`. */
export interface PendingApproval {
  id: string;
  requestId: string;
  agent: string;
  sessionId: string;
  operation: HostResource;
}

export interface OwnerControlHandlers {
  /** Snapshot of the currently reviewed (prepared, undecided) requests. */
  requests(): Promise<PendingApproval[]>;
  /** Approve exactly one review id; resolves only on the relay owner choice. */
  allow(id: string): Promise<void>;
}

const REQUEST_LIMIT_BYTES = 256;
const REPLY_LIMIT_BYTES = 8 * 1024 * 1024;
const EXCHANGE_TIMEOUT_MS = 5000;
/** The OS sticky directory the Rust endpoint also pins to. */
const ROOT_DIR = '/tmp';

function isUuidLike(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
}

function pendingFromWire(value: Record<string, unknown>): PendingApproval {
  if (!isUuidLike(value.id) || !isUuidLike(value.request_id) || !isUuidLike(value.agent)
    || !isUuidLike(value.session_id) || !value.operation || typeof value.operation !== 'object') {
    throw new Error('Invalid pending approval');
  }
  return {
    id: value.id as string,
    requestId: value.request_id as string,
    agent: value.agent as string,
    sessionId: value.session_id as string,
    operation: value.operation as HostResource,
  };
}

function pendingToWire(pending: PendingApproval): Record<string, unknown> {
  return { id: pending.id, request_id: pending.requestId, agent: pending.agent, session_id: pending.sessionId, operation: pending.operation };
}

async function writeFrame(socket: Socket, value: unknown): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(value), 'utf-8');
  if (bytes.length > REPLY_LIMIT_BYTES) throw new Error('Reply is too large');
  const frame = Buffer.alloc(4 + bytes.length);
  frame.writeUInt32BE(bytes.length, 0);
  bytes.copy(frame, 4);
  await new Promise<void>((resolve, reject) => socket.write(frame, err => (err ? reject(err) : resolve())));
}

function readFrame(socket: Socket, limit: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const fail = (error: Error) => { cleanup(); socket.destroy(); reject(error); };
    const cleanup = () => { socket.removeListener('data', onData); socket.removeListener('error', onError); socket.removeListener('close', onClose); };
    let received = 0;
    let header: number | null = null;
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (header === null) {
        if (received < 4) return;
        const combined = Buffer.concat(chunks);
        header = combined.readUInt32BE(0);
        if (header > limit) { fail(new Error('Control frame is too large')); return; }
      }
      if (received >= 4 + header) {
        const combined = Buffer.concat(chunks).subarray(4, 4 + header);
        const value = JSON.parse(combined.toString('utf-8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) { fail(new Error('Invalid control frame')); return; }
        cleanup();
        resolve(value as Record<string, unknown>);
      }
    };
    const onError = (error: Error) => fail(error);
    const onClose = () => fail(new Error('Control socket closed'));
    socket.on('data', onData);
    socket.on('error', onError);
    socket.once('close', onClose);
  });
}

function unixUserRoot(): string {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    throw new Error('Owner control is available on Unix in the Node SDK; use the Rust SDK on Windows');
  }
  return `${ROOT_DIR}/hypercli-owner-${process.getuid()}`;
}

/** Directory birth enforces the same-user boundary (0700, current uid). */
function secureDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch { /* platform modes */ }
  const meta = lstatSync(path);
  const ownerAllowed = meta.uid === process.getuid?.();
  const modeAllowed = (meta.mode & 0o077) === 0;
  if (!meta.isDirectory() || !ownerAllowed || !modeAllowed) {
    throw new Error(`Unsafe publisher directory: ${path}`);
  }
}

export class OwnerControl {
  private constructor(readonly instance: string) {}

  /** The endpoint shared with the owner CLI (default: the nil instance). */
  static default(): OwnerControl {
    return new OwnerControl('00000000-0000-0000-0000-000000000000');
  }

  /** A distinct endpoint namespace for independent publishers
   * (`HYPER_OWNER_CONTROL_INSTANCE` in the CLI). */
  static named(instance: string): OwnerControl {
    if (!isUuidLike(instance)) throw new Error('Owner control instances are UUIDs');
    return new OwnerControl(instance.toLowerCase());
  }

  private get socketPath(): string {
    secureDirectory(`${unixUserRoot()}/${this.instance.replace(/-/g, '')}`);
    return `${unixUserRoot()}/${this.instance.replace(/-/g, '')}/control`;
  }

  /** The publisher's currently pending, prepared operations. */
  async requests(): Promise<PendingApproval[]> {
    const socket = await this.dial();
    try {
      await writeFrame(socket, { command: 'requests' });
      const reply = await withDeadline(() => readFrame(socket, REPLY_LIMIT_BYTES));
      if (reply.result !== 'requests' || !Array.isArray(reply.requests)) throw new Error('Unavailable');
      return (reply.requests as Array<Record<string, unknown>>).map(pendingFromWire);
    } finally { socket.destroy(); }
  }

  async allow(id: string): Promise<void> {
    if (!isUuidLike(id)) throw new Error('Review ids are UUIDs');
    const socket = await this.dial();
    try {
      await writeFrame(socket, { command: 'allow', id });
      const reply = await withDeadline(() => readFrame(socket, REPLY_LIMIT_BYTES));
      if (reply.result !== 'approved') throw new Error('Unavailable');
    } finally { socket.destroy(); }
  }

  private async dial(): Promise<Socket> {
    if (process.platform === 'win32') {
      throw new Error('Owner control is available on Unix in the Node SDK; use the Rust SDK on Windows');
    }
    const path = this.socketPath;
    return new Promise((resolve, reject) => {
      const socket = connect(path);
      const fail = (error: Error) => { socket.destroy(); reject(error); };
      socket.once('connect', () => { socket.removeListener('error', fail); resolve(socket); });
      socket.once('error', fail);
    });
  }

  /** Serve `hyper-proxy requests`/`allow` style clients for one publisher.
   * Binds asynchronously: a live publisher owning the endpoint rejects. */
  async serve(handlers: OwnerControlHandlers): Promise<{ close(): void }> {
    if (process.platform === 'win32') {
      throw new Error('Serving the owner control endpoint is available on Unix in the Node SDK; use the Rust SDK on Windows');
    }
    const path = this.socketPath;
    // The endpoint file must be a current-user socket; anything else is unsafe.
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw new Error(`Unsafe publisher socket: ${path}`);
      // A live listener keeps the endpoint; only dead socket files are stale.
      // (rs reconciles with an flock on the instance directory; Node probes.)
      if (await socketAlive(path)) throw new Error(`Publisher endpoint already served: ${path}`);
      unlinkSync(path);
    }
    const sockets = new Set<Socket>();
    const server = createServer(socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.setTimeout(EXCHANGE_TIMEOUT_MS);
      socket.once('timeout', () => socket.destroy());
      void (async () => {
        try {
          const command = await withDeadline(() => readFrame(socket, REQUEST_LIMIT_BYTES));
          if (command.command === 'requests') {
            await writeFrame(socket, { result: 'requests', requests: (await handlers.requests()).map(pendingToWire) });
          } else if (command.command === 'allow' && isUuidLike(command.id)) {
            try {
              await handlers.allow(command.id);
              await writeFrame(socket, { result: 'approved' });
            } catch {
              await writeFrame(socket, { result: 'unavailable' });
            }
          } else {
            await writeFrame(socket, { result: 'unavailable' });
          }
        } catch {
          socket.destroy();
        }
      })();
    });
    server.once('close', () => { try { unlinkSync(path); } catch { /* already removed */ } });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.close(() => undefined);
        for (const socket of sockets) socket.destroy();
        reject(error);
      };
      server.once('error', onError);
      server.listen(path, () => {
        server.removeListener('error', onError);
        server.once('error', () => { server.close(); });
        resolve();
      });
    });
    return {
      close() {
        server.close(() => undefined);
        for (const socket of sockets) socket.destroy();
      },
    };
  }
}

async function withDeadline<T>(run: () => Promise<T>, timeout = EXCHANGE_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Owner control exchange timed out')), timeout);
    run().then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/** Whether a local socket path answers: live listeners keep their endpoint. */
function socketAlive(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect(path);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
  });
}
