// The helper transport against the REAL Rust `hyper-proxy --share-stdio`
// child: resource handshake, rendezvous records, authenticated loopback and
// raw WebSocket framing interoperate with the shipped protocol, not a mock.
import { connect, createServer, Server, type Socket } from 'node:net';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { HelperWorker } from '../src/hosts/helper.js';
import type { Channel } from '../src/hosts/wire.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const helperPath = join(root, 'target/debug/hyper-proxy');
const hasHelper = existsSync(helperPath);

/** Minimal relay-leg double: binary frames both directions through the pump. */
function legDouble(...fromRelay: Buffer[]) {
  const toRelay: Buffer[] = [];
  let close!: () => void;
  const closed = new Promise<void>(resolve => { close = resolve; });
  return {
    leg: {
      send: async (bytes: Buffer) => { toRelay.push(Buffer.from(bytes)); },
      binary: async () => {
        const next = fromRelay.shift();
        if (next !== undefined) return next;
        await closed;
        throw new Error('Host transport closed');
      },
      close,
    } as unknown as Channel,
    outbound: toRelay,
  };
}

it('answers a fragmented helper proof only once and preserves subsequent frames', async () => {
  const { leg, outbound } = legDouble();
  // Capture the private stdin record instead of spawning a child. Observe the
  // accepted socket so the first fragment is consumed before sending the rest.
  let deliver!: (record: Buffer) => void;
  const record = new Promise<Buffer>(resolve => { deliver = resolve; });
  const worker = { enqueueWrite: async (bytes: Buffer) => deliver(bytes) } as unknown as HelperWorker;
  const listen = vi.spyOn(Server.prototype, 'listen');
  const routed = HelperWorker.prototype.route.call(worker, leg, Date.now() + 30_000);
  const listener = listen.mock.contexts[0] as Server;
  listen.mockRestore();
  const peer = async () => {
    const bytes = await record;
    const accepted = once(listener, 'connection');
    const socket = connect(bytes.readUInt16BE(0), '127.0.0.1');
    const replies: Buffer[] = [];
    socket.on('data', chunk => replies.push(chunk));
    try {
      const [parent] = await accepted as [Socket];
      const first = once(parent, 'data');
      socket.write(bytes.subarray(2, 9));
      await first;
      // Masked binary frames with a zero mask, then a masked close.
      const frame = Buffer.from([0x82, 0x81, 0, 0, 0, 0, 42]);
      const proof = once(socket, 'data');
      socket.write(Buffer.concat([bytes.subarray(9, 18), frame]));
      await proof;
      const ended = once(socket, 'end');
      socket.write(Buffer.concat([frame, Buffer.from([0x88, 0x80, 0, 0, 0, 0])]));
      await ended;
      expect(Buffer.concat(replies)).toEqual(bytes.subarray(18, 34));
    } finally {
      socket.destroy();
    }
  };
  try {
    await Promise.all([routed, peer()]);
    expect(outbound).toEqual([Buffer.from([42]), Buffer.from([42])]);
  } finally {
    leg.close();
  }
});

it.skipIf(!hasHelper)('bridges a published port through the installed hyper-proxy child', async () => {
  // Reply only after the relay's empty frame has half-closed the TCP upload.
  const errors: Error[] = [];
  const echoServer = createServer(socket => {
    const chunks: Buffer[] = [];
    socket.on('data', data => chunks.push(data));
    socket.on('end', () => socket.end(Buffer.concat(chunks).reverse()));
    socket.on('error', error => errors.push(error));
  });
  echoServer.listen(0, '127.0.0.1');
  await once(echoServer, 'listening');
  const echoPort = (echoServer.address() as { port: number }).port;

  const exits: string[] = [];
  const worker = await HelperWorker.start(helperPath, { kind: 'connect', port: echoPort }, 'exposure-connect',
    exposure => exits.push(exposure));
  const payload = Buffer.from([0, 255, 42, 9]);
  const { leg, outbound } = legDouble(payload, Buffer.alloc(0));
  try {
    await worker.route(leg, Date.now() + 30_000);
    expect(errors).toEqual([]);
    expect(exits).toEqual([]);
    expect(outbound.at(-1)).toEqual(Buffer.alloc(0));
    expect(outbound.slice(0, -1).every(frame => frame.length > 0)).toBe(true);
    expect(Buffer.concat(outbound)).toEqual(Buffer.from(payload).reverse());
  } finally {
    echoServer.close();
    leg.close();
    worker.kill();
  }
}, 8000);

it.skipIf(!hasHelper)('kills the helper group when retired and reports the exit once', async () => {
  const exits: string[] = [];
  const worker = await HelperWorker.start(helperPath, { kind: 'connect', port: 1 }, 'exposure-exit',
    exposure => exits.push(exposure));
  worker.kill();
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(exits).toEqual(['exposure-exit']);
  worker.kill();
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(exits).toEqual(['exposure-exit']);
}, 10000);
