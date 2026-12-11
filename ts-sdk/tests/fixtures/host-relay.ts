// Shared offline relay fixture for the owner-side host-access tests. Frames
// are exact copies of the product relay contract; pings can be held so tests
// can prove event ordering against the relay acknowledgement.
import { once } from 'node:events';
import { WebSocket, WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { expect } from 'vitest';
import type { HostPublisher, HostPublisherEvent } from '../../src/hosts.js';

export const AGENT = '470a6379-999d-4108-98ce-4016e4c34cf6';
export const SESSION = '22222222-2222-4222-8222-222222222222';
export const REQUEST = '170c172b-f301-4c71-8590-61ae780efbb6';
export const HANDLE = 'beb1354b-18d8-47d1-9717-a822b15ab66a';
export const PORT = 5173;

export type Frame = Record<string, any>;

export class FakeRelay {
  readonly inbox: { host: Frame[]; runtime: Frame[] } = { host: [], runtime: [] };
  private sockets: ServerSocket[] = [];
  private waiter?: () => void;
  private pendingAck: { count: number } | null = null;
  private readonly server = new WebSocketServer({ host: '127.0.0.1', port: 0 });

  /** `onSpawn` collects the teardown so each test file owns its afterEach. */
  static async spawn(onSpawn?: (teardown: () => Promise<void>) => void): Promise<FakeRelay> {
    const relay = new FakeRelay();
    relay.server.on('connection', socket => {
      // The publisher's control socket connects first; later sockets are asks.
      const bucket = relay.sockets.length === 0 ? 'host' : 'runtime';
      socket.on('message', raw => {
        const frame = JSON.parse(raw.toString());
        relay.inbox[bucket].push(frame);
        if (frame.type === 'ping') {
          // Held acks prove a closed event waits for its withdrawal acknowledgement.
          if (relay.pendingAck) relay.pendingAck.count += 1;
          else socket.send(JSON.stringify({ type: 'pong' }));
        }
        relay.waiter?.();
        relay.waiter = undefined;
      });
      relay.sockets.push(socket);
    });
    await once(relay.server, 'listening');
    onSpawn?.(() => new Promise<void>(resolve => {
      relay.server.clients.forEach(client => client.terminate());
      relay.server.close(() => resolve());
    }));
    return relay;
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/ws`;
  }

  get hostSocket(): ServerSocket { return this.sockets[0]; }

  get runtimeSocket(): ServerSocket { return this.sockets[1]; }

  /** Hold the NEXT ack ping's pong; releaseAck() answers like the product relay. */
  holdNextAck(): void { this.pendingAck = { count: 0 }; }

  releaseAck(): void {
    const held = this.pendingAck;
    this.pendingAck = null;
    if (held) for (let index = 0; index < held.count; index += 1) {
      this.hostSocket.send(JSON.stringify({ type: 'pong' }));
    }
  }

  send(socket: ServerSocket, frame: Frame) { socket.send(JSON.stringify(frame)); }

  async next(bucket: 'host' | 'runtime'): Promise<Frame> {
    const inbox = this.inbox[bucket];
    for (;;) {
      const frame = inbox.shift();
      if (frame) return frame;
      await new Promise<void>(resolve => { this.waiter = resolve; });
    }
  }
}

/** Dial a publisher through a fresh relay and complete the host handshake. */
export async function completeHandshake(
  relay: FakeRelay,
  dialing: Promise<HostPublisher>,
  accepts: boolean,
  onPublisher?: (publisher: HostPublisher) => void,
): Promise<HostPublisher> {
  expect(await relay.next('host')).toEqual({
    name: 'workstation', accepts_requests: accepts, role: 'host', bearer: 'owner',
  });
  relay.send(relay.hostSocket, { type: 'advertised', host_proof: 'proof' });
  const publisher = await dialing;
  onPublisher?.(publisher);
  return publisher;
}

/** The runtime's authenticated ask arrives on a second control socket. */
export function runtimeAsk(relay: FakeRelay): void {
  const runtime = new WebSocket(relay.url);
  runtime.on('open', () => runtime.send(JSON.stringify({
    type: 'ask', name: 'workstation', session_id: SESSION, request_id: REQUEST,
    operation: { kind: 'connect', port: PORT }, role: 'runtime', bearer: 'runtime', proof: 'runtime-proof',
  })));
  void (async () => {
    const ask = await relay.next('runtime');
    expect(ask.type).toBe('ask');
    relay.send(relay.hostSocket, {
      type: 'request', handle: HANDLE, request_id: REQUEST, agent: AGENT,
      session_id: SESSION, operation: { kind: 'connect', port: PORT },
    });
  })();
}

/** Poll until a publisher event of the requested type was emitted. */
export async function awaitEvent(events: HostPublisherEvent[], type: HostPublisherEvent['type']): Promise<HostPublisherEvent> {
  for (;;) {
    const found = events.find(event => event.type === type);
    if (found) return found;
    await new Promise(resolve => setImmediate(resolve));
  }
}
