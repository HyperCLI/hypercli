// The helper transport against the REAL Rust `hyper-proxy --share-stdio`
// child: resource handshake, rendezvous records, authenticated loopback and
// raw WebSocket framing interoperate with the shipped protocol, not a mock.
import { createServer, type Socket } from 'node:net';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { HelperWorker } from '../src/hosts/helper.js';
import type { Channel } from '../src/hosts/wire.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const helperPath = join(root, 'target/debug/hyper-proxy');
const hasHelper = existsSync(helperPath);

/** Minimal relay-leg double: binary frames both directions through the pump. */
function legDouble() {
  const toRelay: Buffer[] = [];
  const fromRelay: Array<Error | Buffer> = [];
  let closed = false;
  return {
    leg: {
      send: async (bytes: Buffer) => { toRelay.push(Buffer.from(bytes)); },
      binary: async () => {
        for (;;) {
          const next = fromRelay.shift();
          if (next === undefined) {
            if (closed) throw new Error('Host transport closed');
            await new Promise<void>(resolve => {
              fromRelay.push.length; // queue wake via polling below
              setTimeout(resolve, 5);
            });
            continue;
          }
          if (next instanceof Error) throw next;
          return next;
        }
      },
      close: () => { closed = true; },
    } as unknown as Channel,
    /** Frames the relay would forward down to the child. */
    inbound(bytes: Buffer) { fromRelay.push(Buffer.from(bytes)); },
    /** Frames the child produced toward the relay. */
    outbound(): Buffer[] { return toRelay; },
  };
}

it.skipIf(!hasHelper)('bridges a published port through the installed hyper-proxy child', async () => {
  // A live per-chunk echo service behind the published port: every frame the
  // child relays comes straight back reversed, exercising both directions.
  const echoServer = createServer(socket => {
    socket.on('data', data => socket.write(Buffer.from([...data].reverse())));
    socket.on('error', () => socket.destroy());
  });
  echoServer.listen(0, '127.0.0.1');
  await once(echoServer, 'listening');
  const echoPort = (echoServer.address() as { port: number }).port;

  const exits: string[] = [];
  const worker = await HelperWorker.start(helperPath, { kind: 'connect', port: echoPort }, 'exposure-connect',
    exposure => exits.push(exposure));
  const { leg, inbound, outbound } = legDouble();
  try {
    const routed = worker.route(leg, Date.now() + 30_000);

    // Push one frame; the child relays it to the echo port, which reflects it
    // back reversed through the same bridge to the relay leg.
    const payload = Buffer.from([0, 255, 42, 9]);
    inbound(payload);
    const reply = await waitForFrame(outbound, 8000);
    expect(reply).toEqual(Buffer.from([...payload].reverse()));
    await routed;
  } finally {
    echoServer.close();
    leg.close();
    worker.kill();
  }
}, 20000);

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

function waitForFrame(queue: () => Buffer[], timeout: number): Promise<Buffer> {
  const deadline = Date.now() + timeout;
  const give = (reason: string) => Object.assign(new Error(reason), { give: true });
  return (async () => {
    for (;;) {
      const frame = queue().shift();
      if (frame) return frame;
      if (Date.now() > deadline) throw give('the helper sent no frame');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  })();
}
