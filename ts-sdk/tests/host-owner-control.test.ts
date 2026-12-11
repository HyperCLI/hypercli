// Peers of rs-sdk host_access/owner_control.rs: the same-user local endpoint
// speaks the exact wire frames the Rust `hyper-proxy requests`/`allow` CLI
// uses, so the Rust CLI and this SDK interoperate against one publisher.
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { HostPublisher, OwnerControl, type HostPublisherEvent, type PendingApproval } from '../src/hosts.js';
import { FakeRelay, completeHandshake, runtimeAsk, awaitEvent } from './fixtures/host-relay.js';

const relays: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of relays.splice(0).reverse()) await close(); });

function freshEndpoint(): OwnerControl {
  // Unique per run: endpoints live in the shared /tmp owner directory.
  return OwnerControl.named(randomUUID());
}

const noHandlers = { requests: async () => [] as PendingApproval[], allow: async () => {} };

it('serves requests and allow exactly like the local owner CLI', async () => {
  const endpoint = freshEndpoint();
  const review: PendingApproval = {
    id: randomUUID(),
    requestId: randomUUID(),
    agent: randomUUID(),
    sessionId: randomUUID(),
    operation: { kind: 'connect', port: 5173 },
  };
  const decisions: string[] = [];
  const server = await endpoint.serve({
    requests: async () => [review],
    allow: async id => { decisions.push(id); },
  });
  try {
    const listed = await new OwnerControl(endpoint.instance).requests();
    expect(listed).toEqual([review]);
    await new OwnerControl(endpoint.instance).allow(review.id);
    expect(decisions).toEqual([review.id]);
  } finally {
    server.close();
  }
  await expect(new OwnerControl(endpoint.instance).requests()).rejects.toThrow();
});

it('refuses colliding listeners and recovers the endpoint after close', async () => {
  const endpoint = freshEndpoint();
  const first = await endpoint.serve(noHandlers);
  try {
    // A live publisher owns the endpoint; a second server must not take it.
    await expect(endpoint.serve(noHandlers)).rejects.toThrow();
    // The same-user client path is unaffected by the collision.
    await expect(new OwnerControl(endpoint.instance).requests()).resolves.toEqual([]);
  } finally {
    first.close();
  }
  await expect(endpoint.serve(noHandlers)).resolves.toBeTypeOf('object');
});

it('routes a local owner allow through the publisher and the relay choice', async () => {
  const relay = await FakeRelay.spawn(teardown => relays.push(teardown));
  const events: HostPublisherEvent[] = [];
  const endpoint = freshEndpoint();
  const publisher = await completeHandshake(relay, HostPublisher.registerWithRequests(
    { baseUrl: relay.url, host: 'workstation', bearer: 'owner' }, event => events.push(event)), true,
    instance => relays.push(async () => { await instance.close(); }));
  await publisher.enableOwnerControl(endpoint);
  runtimeAsk(relay);
  const noticeEvent = await awaitEvent(events, 'request');
  const handle = (noticeEvent as { type: 'request'; notice: { handle: string } }).notice.handle;

  const listed = await endpoint.requests();
  expect(listed).toHaveLength(1);
  expect(listed[0].operation).toEqual({ kind: 'connect', port: 5173 });

  // The local allow resolves only once the relay reports its owner choice.
  const approving = endpoint.allow(listed[0].id);
  const allow = await relay.next('host');
  expect(allow).toMatchObject({ type: 'allow', handle });
  expect(typeof allow.approval).toBe('string');
  relay.send(relay.hostSocket, { type: 'choice', handle, choice: 'approved' });
  await approving;
  expect(await awaitEvent(events, 'owner_choice')).toEqual({ type: 'owner_choice', handle, choice: 'approved' });
}, 10000);

it('keeps named instances isolated in the per-user directory', async () => {
  const endpoint = freshEndpoint();
  const other = freshEndpoint();
  const server = await endpoint.serve(noHandlers);
  try {
    await expect(other.serve(noHandlers)).resolves.toBeTypeOf('object');
  } finally {
    server.close();
  }
});

it('closes the endpoint with the publisher', async () => {
  const relay = await FakeRelay.spawn(teardown => relays.push(teardown));
  const events: HostPublisherEvent[] = [];
  const endpoint = freshEndpoint();
  const publisher = await completeHandshake(relay, HostPublisher.registerWithRequests(
    { baseUrl: relay.url, host: 'workstation', bearer: 'owner' }, event => events.push(event)), true);
  await publisher.enableOwnerControl(endpoint);
  await expect(endpoint.requests()).resolves.toEqual([]);
  await publisher.close();
  await expect(endpoint.requests()).rejects.toThrow();
}, 10000);
