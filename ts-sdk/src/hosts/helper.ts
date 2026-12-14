/**
 * Private parent/helper transport for owner-published host access.
 *
 * The helper is the installed Rust `hyper-proxy` binary run with
 * `--share-stdio`; the publisher never re-implements it. Only the publisher
 * can authenticate a relay leg, so the bridge below ferries each paired relay
 * leg across a authenticated loopback rendezvous: the parent writes fixed-size
 * records on the helper's stdin, the helper dials back, both sides verify a
 * random token before any byte flows, and the loopback link carries raw
 * WebSocket frames (no HTTP upgrade) exactly as the Rust parent does.
 *
 * No bearer, relay URL, host proof or relay ticket ever crosses this boundary.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { createServer, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { Channel } from './wire.js';
import type { PreparedOperation } from './approval.js';

const MAX_RESOURCE_BYTES = 256 * 1024;
const RENDEZVOUS_RECORD_BYTES = 42;
const STREAM_LIMIT_BYTES = 65536;
const HANDSHAKE_MS = 5000;

/**
 * One helper child, started for one exposure. The parent owns its stdin;
 * closing or exiting it retires the child's whole process group.
 */
export class HelperWorker {
  private writes: Promise<void> = Promise.resolve();
  private exited = false;

  private constructor(
    private readonly child: ChildProcessByStdio<Writable, Readable, null>,
    readonly exposure: string,
    private readonly onExit: (exposure: string) => void,
  ) {
    this.child.once('exit', () => this.retire());
    this.child.once('error', () => this.retire());
    this.child.stdout.on('data', () => { /* ready byte consumed at start */ });
    this.child.stdin.on('error', () => { /* exit watcher retires the group */ });
  }

  /**
   * Start `helperPath` with one prepared operation. Resolves after the child
   * accepted the configuration byte, or rejects with the spawn failure (the
   * child is killed first, and approval state must stay with the caller).
   */
  static async start(
    helperPath: string,
    prepared: PreparedOperation,
    exposure: string,
    onExit: (exposure: string) => void,
  ): Promise<HelperWorker> {
    const payload = Buffer.from(JSON.stringify(prepared), 'utf-8');
    if (payload.length > MAX_RESOURCE_BYTES) throw new Error('Share configuration is too large');
    const child = spawn(helperPath, ['--share-stdio'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        TEMP: process.env.TEMP,
        SystemRoot: process.env.SystemRoot,
        RUST_LOG: process.env.RUST_LOG,
      },
    });
    const worker = new HelperWorker(child, exposure, onExit);
    try {
      await worker.handshake(payload);
    } catch (error) {
      worker.kill();
      throw error;
    }
    return worker;
  }

  private async handshake(payload: Buffer): Promise<void> {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length, 0);
    const written = writeAll(this.child.stdin, Buffer.concat([header, payload]));
    const ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) resolve();
        else reject(new Error('Helper worker is not ready'));
      };
      const timer = setTimeout(() => finish(false), HANDSHAKE_MS);
      this.child.once('error', () => finish(false));
      this.child.once('exit', () => finish(false));
      this.child.stdout.once('data', (chunk: Buffer) => finish(chunk.length >= 1 && chunk[0] === 1));
    });
    await Promise.all([written, ready]);
  }

  /**
   * Bridge one paired relay leg into the helper over an authenticated
   * loopback rendezvous, mirroring the Rust `ProxyInput::route`.
   */
  async route(leg: Channel, expiryMs: number): Promise<void> {
    if (!Number.isSafeInteger(expiryMs) || expiryMs < 0) throw new RangeError('Invalid helper deadline');
    const token = randomUUID();
    const parentProof = randomUUID();
    const record = Buffer.alloc(RENDEZVOUS_RECORD_BYTES);
    record.set(Buffer.from(token.replace(/-/g, ''), 'hex'), 2);
    record.set(Buffer.from(parentProof.replace(/-/g, ''), 'hex'), 18);
    record.writeBigUInt64BE(BigInt(expiryMs), 34);
    const proof = Buffer.alloc(16);
    const listener = createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const served = new Promise<Socket>((resolve, reject) => {
      let accepted: Socket | undefined;
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        listener.off('connection', authenticate);
        listener.off('error', fail);
        if (listener.listening) listener.close();
        accepted?.off('data', onProof);
        accepted?.off('error', fail);
        accepted?.off('close', fail);
      };
      const fail = () => {
        if (settled) return;
        cleanup();
        accepted?.destroy();
        reject(new Error('Local stream unavailable'));
      };
      let received = 0;
      function onProof(this: Socket, chunk: Buffer) {
        const copied = chunk.copy(proof, received);
        received += copied;
        if (received < proof.length) return;
        if (!proof.equals(record.subarray(2, 18)) || Date.now() >= expiryMs) return fail();

        // Hand the socket to the frame reader exactly once, including any
        // framed bytes that shared the last chunk of the proof.
        this.pause();
        cleanup();
        if (copied < chunk.length) this.unshift(chunk.subarray(copied));
        resolve(this);
      }
      function authenticate(socket: Socket) {
        accepted = socket;
        listener.close();
        socket.once('error', fail);
        socket.once('close', fail);
        socket.on('data', onProof);
      }
      const timer = setTimeout(fail, HANDSHAKE_MS);
      listener.once('error', fail);
      listener.once('connection', authenticate);
      try {
        const port = (listener.address() as { port: number }).port;
        record.writeUInt16BE(port, 0);
        this.enqueueWrite(record).catch(fail);
      } catch {
        fail();
      }
    });
    const stream = await served;
    try {
      stream.setNoDelay(true);
      stream.write(record.subarray(18, 34));
      await pump(leg, stream);
    } finally {
      stream.destroy();
    }
  }

  /** Serialize helper stdin writes; every rendezvous record is a fixed frame. */
  private enqueueWrite(chunk: Buffer): Promise<void> {
    const pending = this.writes.then(() => writeAll(this.child.stdin, chunk));
    this.writes = pending.then(() => undefined, () => undefined);
    return pending;
  }

  kill(): void {
    this.retire();
  }

  /** Retire the child's whole process group, reporting the exit once. */
  private retire(): void {
    if (this.exited) return;
    this.exited = true;
    if (process.platform !== 'win32' && this.child.pid) {
      try { process.kill(-this.child.pid, 'SIGKILL'); } catch { /* already gone */ }
    } else {
      try { this.child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    this.child.stdin.destroy();
    this.onExit(this.exposure);
  }
}

async function writeAll(stream: Writable, bytes: Buffer): Promise<void> {
  if (stream.destroyed) throw new Error('Helper worker stdin is closed');
  await new Promise<void>((resolve, reject) => stream.write(bytes, err => (err ? reject(err) : resolve())));
}

const EMPTY = Buffer.alloc(0);

/** Encode one WebSocket binary message (server role: unmasked). */
function encodeFrame(payload: Buffer): Buffer {
  const length = payload.length;
  if (length < 126) {
    const frame = Buffer.alloc(2 + length);
    frame[0] = 0x82;
    frame[1] = length;
    payload.copy(frame, 2);
    return frame;
  }
  if (length < 65536) {
    const frame = Buffer.alloc(4 + length);
    frame[0] = 0x82;
    frame[1] = 126;
    frame.writeUInt16BE(length, 2);
    payload.copy(frame, 4);
    return frame;
  }
  const frame = Buffer.alloc(10 + length);
  frame[0] = 0x82;
  frame[1] = 127;
  frame.writeBigUInt64BE(BigInt(length), 2);
  payload.copy(frame, 10);
  return frame;
}

/**
 * Relay the paired leg both directions preserving message boundaries. The
 * helper (client role) masks its frames; the parent (server role) replies
 * unmasked. Ping/pong/close frames close the bridge like the Rust pumps.
 */
async function pump(leg: Channel, stream: Socket): Promise<void> {
  let pending: Buffer = EMPTY;
  const toRelayClosed = (async () => {
    // Keep a single reader across sends so backpressure cannot lose a chunk.
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        const parsed = parseFrame(pending);
        if (!parsed) break;
        const [message, rest] = parsed;
        if (message === null) return;
        pending = rest;
        await leg.send(message);
      }
    }
  })();

  const toHelper = (async () => {
    for (;;) {
      const bytes = await leg.binary();
      await new Promise<void>((resolve, reject) => stream.write(encodeFrame(bytes), err => (err ? reject(err) : resolve())));
    }
  })();

  await Promise.race([toRelayClosed, toHelper]);
  stream.destroy();
  leg.close();
}

/** Return [payload, leftover] once a full frame is buffered, else null. */
function parseFrame(buffer: Buffer): [Buffer, Buffer] | [null, Buffer] | null {
  while (buffer.length >= 2) {
    const opcode = buffer[0] & 0x0f;
    const masked = (buffer[1] & 0x80) !== 0;
    const length7 = buffer[1] & 0x7f;
    let offset = 2;
    let length = length7;
    if (length7 === 126) {
      if (buffer.length < 4) return null;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length7 === 127) {
      if (buffer.length < 10) return null;
      length = Number(buffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (length > STREAM_LIMIT_BYTES) throw new Error('Helper stream frame is too large');
    const maskLength = masked ? 4 : 0;
    if (buffer.length < offset + maskLength + length) return null;
    const maskKey = masked ? buffer.subarray(offset, offset + 4) : undefined;
    const payloadStart = offset + maskLength;
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + length));
    if (maskKey) {
      for (let index = 0; index < payload.length; index += 1) payload[index] ^= maskKey[index & 3];
    }
    buffer = Buffer.from(buffer.subarray(payloadStart + length));
    // Ping/pong frames are noise on this private bridge; skip and keep parsing.
    if (opcode === 0x9 || opcode === 0xA) continue;
    // Close frames and unexpected opcodes end the bridge like the Rust pumps.
    if (opcode === 0x8) return [null, buffer];
    if (opcode !== 0x2) throw new Error('Helper stream sent an unexpected frame');
    return [payload, buffer];
  }
  return null;
}
