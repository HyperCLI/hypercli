// A simulated peer controls proof fragmentation. The integration tests use
// the installed Rust `hyper-proxy --share-stdio` child for the full bridge.
import { connect, createServer, Server, type Socket } from 'node:net';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { HostPublisher, type HostPublisherEvent } from '../src/hosts.js';
import { HelperWorker } from '../src/hosts/helper.js';
import type { Channel } from '../src/hosts/wire.js';
import { AGENT, HANDLE, PORT, REQUEST, SESSION, FakeRelay, awaitEvent, completeHandshake } from './fixtures/host-relay.js';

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

it.each([
  { approval: false, ttl: 30_000, expected: 30_000 },
  { approval: false, ttl: 300_000, expected: 300_000 },
  { approval: false, ttl: 600_000, expected: 300_000 },
  { approval: true, ttl: 30_000, expected: 30_000 },
  // Signed grants expire at whole seconds; the wall clock starts 123 ms into one.
  { approval: true, ttl: 600_000, expected: 299_877 },
])('keeps the claimed helper deadline across opens (approval=$approval, ttl=$ttl)', async ({ approval, ttl, expected }) => {
  const teardown: Array<() => Promise<void>> = [];
  const relay = await FakeRelay.spawn(close => teardown.push(close));
  const events: HostPublisherEvent[] = [];
  const route = vi.fn(async (_leg: Channel, _expiry: number) => {});
  const start = vi.spyOn(HelperWorker, 'start').mockResolvedValue({ route, kill() {} } as unknown as HelperWorker);
  const now = 1_800_000_000_123;
  const wall = vi.spyOn(Date, 'now').mockReturnValue(now);
  const mono = vi.spyOn(performance, 'now').mockReturnValue(10.25);
  try {
    const register = approval ? HostPublisher.registerWithHelper : HostPublisher.registerPublishOnlyWithHelper;
    const dialing = register({ baseUrl: relay.url, host: 'workstation', bearer: 'owner' },
      event => events.push(event), helperPath);
    const publisher = await completeHandshake(relay, dialing, approval, instance => teardown.push(() => instance.close()));
    const send = (frame: Record<string, unknown>) => relay.send(relay.hostSocket, { handle: HANDLE, ...frame });
    const operation = { kind: 'connect', port: PORT } as const;
    const claim = { type: 'claimed', exposure: HANDLE, expires_at_ms: now + ttl };
    if (approval) {
      send({ type: 'request', agent: AGENT, request_id: REQUEST, session_id: SESSION, operation });
      await awaitEvent(events, 'request');
      await publisher.allowOnce(HANDLE);
      const decision = await relay.next('host');
      send({ type: 'choice', choice: 'approved' });
      send({ ...claim, agent: AGENT, operation, attempt: REQUEST, approval: decision.approval });
      expect(await relay.next('host')).toMatchObject({ type: 'claim_result', accepted: true });
    } else {
      const publication = publisher.publish(AGENT, operation);
      const { publisher: id } = await relay.next('host');
      send({ type: 'published', publisher: id, exposure: HANDLE });
      await publication;
      send(claim);
    }
    expect(await awaitEvent(events, 'claimed')).toMatchObject({ expiresAtMs: now + expected });
    // A following ready frame confirms the open was processed, even when denied.
    for (const elapsed of [0.5, expected - 0.25, expected]) {
      mono.mockReturnValue(10.25 + elapsed);
      wall.mockReturnValue(now + Math.floor(elapsed / 2));
      events.length = 0;
      send({ type: 'open', ticket: 'ticket' });
      send({ type: 'ready', port: PORT });
      await awaitEvent(events, 'ready');
    }
    expect(route.mock.calls.map(([, deadline]) => deadline)).toEqual([now + expected, now + expected]);
  } finally {
    mono.mockRestore();
    wall.mockRestore();
    start.mockRestore();
    for (const close of teardown.reverse()) await close();
  }
});

it('rejects invalid helper deadlines before binding or writing', async () => {
  const enqueueWrite = vi.fn(async () => {});
  const worker = { enqueueWrite } as unknown as HelperWorker;
  const listen = vi.spyOn(Server.prototype, 'listen');
  try {
    for (const invalid of [Date.now() + 0.5, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(HelperWorker.prototype.route.call(worker, legDouble().leg, invalid)).rejects.toThrow(RangeError);
      expect(listen).not.toHaveBeenCalled();
    }
    expect(enqueueWrite).not.toHaveBeenCalled();
  } finally {
    for (const server of listen.mock.contexts as Server[]) if (server.listening) server.close();
    listen.mockRestore();
  }
});

it.each(['throw', 'reject'])('releases the listener immediately on helper write failure (%s)', async mode => {
  const worker = { enqueueWrite() {
    const error = new Error('stdin closed');
    if (mode === 'throw') throw error;
    return Promise.reject(error);
  } } as unknown as HelperWorker;
  const listen = vi.spyOn(Server.prototype, 'listen');
  const routed = HelperWorker.prototype.route.call(worker, legDouble().leg, Date.now() + 30_000);
  const listener = listen.mock.contexts[0] as Server;
  listen.mockRestore();
  const result = routed.catch(error => error);
  try {
    await once(listener, 'listening');
    await new Promise(resolve => setImmediate(resolve));
    expect(listener.listening).toBe(false);
    expect(await result).toMatchObject({ message: 'Local stream unavailable' });
  } finally {
    if (listener.listening) listener.close();
  }
});

it('answers a fragmented helper proof only once and preserves subsequent frames', async () => {
  const { leg, outbound } = legDouble();
  // Capture the private stdin record instead of spawning a child. Observe the
  // accepted socket so the first fragment is consumed before sending the rest.
  let deliver!: (record: Buffer) => void;
  const record = new Promise<Buffer>(resolve => { deliver = resolve; });
  const worker = { enqueueWrite: async (bytes: Buffer) => deliver(bytes) } as unknown as HelperWorker;
  const listen = vi.spyOn(Server.prototype, 'listen');
  const expiry = Date.now() + 30_000;
  const routed = HelperWorker.prototype.route.call(worker, leg, expiry);
  const listener = listen.mock.contexts[0] as Server;
  listen.mockRestore();
  const peer = async () => {
    const bytes = await record;
    expect(bytes.length).toBe(42);
    expect(bytes.readBigUInt64BE(34)).toBe(BigInt(expiry));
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
