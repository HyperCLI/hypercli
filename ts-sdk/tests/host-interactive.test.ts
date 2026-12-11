// Owner-side parity peers of rs-sdk/tests/host_interactive.rs, offline over a
// local WebSocket relay fixture. Identity comes from the authenticated
// connection; frames are exact copies of the product relay contract.
import { afterEach, expect, it } from 'vitest';
import { HostPublisher, prepareOperation, type HostPublisherEvent, type HostRequestNotice } from '../src/hosts.js';
import { AGENT, HANDLE, REQUEST, SESSION, FakeRelay, completeHandshake, runtimeAsk, awaitEvent } from './fixtures/host-relay.js';

const relays: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of relays.splice(0).reverse()) await close(); });

function startRelay(): Promise<FakeRelay> {
  return FakeRelay.spawn(teardown => relays.push(teardown));
}

it('ask/allow delivers the choice, claim verdicts and close events', async () => {
  const relay = await startRelay();
  const events: HostPublisherEvent[] = [];
  const publisher = await completeHandshake(relay, HostPublisher.registerWithRequests(
    { baseUrl: relay.url, host: 'workstation', bearer: 'owner' }, event => events.push(event)), true,
    instance => relays.push(async () => { await instance.close(); }));
  runtimeAsk(relay);

  const noticeEvent = await awaitEvent(events, 'request');
  const notice = (noticeEvent as { type: 'request'; notice: HostRequestNotice }).notice;
  expect(notice).toEqual({ handle: HANDLE, requestId: REQUEST, agent: AGENT, sessionId: SESSION, operation: { kind: 'connect', port: 5173 } });

  await expect(publisher.allowOnce(notice.handle)).resolves.toBeUndefined();
  const decision = await relay.next('host');
  expect(decision.type).toBe('allow');
  expect(decision.handle).toBe(HANDLE);
  expect(typeof decision.approval).toBe('string');

  relay.send(relay.hostSocket, { type: 'choice', handle: HANDLE, choice: 'approved' });
  relay.send(relay.runtimeSocket, {
    type: 'choice', choice: 'approved', approval: decision.approval, ttl_ms: 300000,
    request_id: REQUEST, exposure: HANDLE,
  });
  const ownerChoice = await awaitEvent(events, 'owner_choice');
  expect(ownerChoice).toEqual({ type: 'owner_choice', handle: HANDLE, choice: 'approved' });

  // Claim verdicts echo the request attempt; only the exact, signed claim passes once.
  const expiresAtMs = 4_000_000_000_000;
  const claim = { type: 'claimed', handle: HANDLE, exposure: HANDLE, expires_at_ms: expiresAtMs,
    agent: AGENT, attempt: REQUEST, approval: decision.approval, operation: { kind: 'connect', port: 5173 } };
  const sendClaim = (frame: Record<string, unknown>) => relay.hostSocket.send(JSON.stringify(frame));
  for (const invalid of [
    { ...claim, agent: HANDLE },
    { ...claim, operation: { kind: 'connect', port: 1 } },
    { ...claim, approval: null },
    { ...claim, approval: 'invalid' },
  ]) {
    sendClaim(invalid);
    expect(await relay.next('host')).toMatchObject({ type: 'claim_result', handle: HANDLE, attempt: REQUEST, accepted: false });
  }
  sendClaim(claim);
  expect(await relay.next('host')).toMatchObject({ type: 'claim_result', handle: HANDLE, attempt: REQUEST, accepted: true });
  sendClaim(claim);
  expect(await relay.next('host')).toMatchObject({ type: 'claim_result', handle: HANDLE, attempt: REQUEST, accepted: false });

  const claimed = await awaitEvent(events, 'claimed') as { type: 'claimed'; handle: string; exposure: string; expiresAtMs: number };
  expect(claimed).toMatchObject({ handle: HANDLE, exposure: HANDLE });
  expect(claimed.expiresAtMs).toBeLessThan(expiresAtMs);

  relay.send(relay.hostSocket, { type: 'ready', handle: HANDLE, port: 41001 });
  relay.send(relay.hostSocket, { type: 'closed', handle: HANDLE, state: 'closed' });
  expect(await awaitEvent(events, 'closed')).toEqual({ type: 'closed', handle: HANDLE, state: 'closed' });
  expect(events.find(event => event.type === 'ready')).toEqual({ type: 'ready', handle: HANDLE, port: 41001 });
}, 10000);

it('keeps the decline default when no interactive events are installed', async () => {
  const relay = await startRelay();
  const publisher = await completeHandshake(relay, HostPublisher.register(
    { baseUrl: relay.url, host: 'workstation', bearer: 'owner' }), false,
    instance => relays.push(async () => { await instance.close(); }));
  relay.send(relay.hostSocket, {
    type: 'request', handle: HANDLE, request_id: REQUEST, agent: AGENT,
    session_id: SESSION, operation: { kind: 'connect', port: 5173 },
  });
  expect(await relay.next('host')).toEqual({ type: 'decline', handle: HANDLE });
}, 10000);

it('declines interactively by handle and reports the owner choice', async () => {
  const relay = await startRelay();
  const events: HostPublisherEvent[] = [];
  const publisher = await completeHandshake(relay, HostPublisher.registerWithRequests(
    { baseUrl: relay.url, host: 'workstation', bearer: 'owner' }, event => events.push(event)), true,
    instance => relays.push(async () => { await instance.close(); }));
  runtimeAsk(relay);
  const noticeEvent = await awaitEvent(events, 'request');
  const handle = (noticeEvent as { type: 'request'; notice: HostRequestNotice }).notice.handle;
  await publisher.decline(handle);
  expect(await relay.next('host')).toEqual({ type: 'decline', handle: HANDLE });
  relay.send(relay.hostSocket, { type: 'choice', handle: HANDLE, choice: 'declined' });
  expect(await awaitEvent(events, 'owner_choice')).toEqual({ type: 'owner_choice', handle: HANDLE, choice: 'declined' });
}, 10000);

it('stopping an approved unclaimed offer withdraws first and closes only after the relay ack', async () => {
  const relay = await startRelay();
  const events: HostPublisherEvent[] = [];
  const publisher = await completeHandshake(relay, HostPublisher.registerWithRequests(
    { baseUrl: relay.url, host: 'workstation', bearer: 'owner' }, event => events.push(event)), true,
    instance => relays.push(async () => { await instance.close(); }));
  runtimeAsk(relay);
  const noticeEvent = await awaitEvent(events, 'request');
  const notice = (noticeEvent as { type: 'request'; notice: HostRequestNotice }).notice;
  await publisher.allowOnce(notice.handle);
  expect((await relay.next('host'))).toMatchObject({ type: 'allow', handle: HANDLE });
  relay.send(relay.hostSocket, { type: 'choice', handle: HANDLE, choice: 'approved' });
  await awaitEvent(events, 'owner_choice');

  relay.holdNextAck();
  const stopping = publisher.stop(HANDLE);
  expect(await relay.next('host')).toEqual({ type: 'withdraw', exposure: HANDLE });
  expect(await relay.next('host')).toEqual({ type: 'ping' });
  await new Promise(resolve => setTimeout(resolve, 25));
  expect(events.filter(event => event.type === 'closed')).toHaveLength(0);
  relay.releaseAck();
  await stopping;
  expect(events.find(event => event.type === 'closed')).toEqual({ type: 'closed', handle: HANDLE, state: 'stopped' });
}, 10000);

it('helper launch failures preserve the approval and report closure after the ack', async () => {
  const relay = await startRelay();
  const events: HostPublisherEvent[] = [];
  const publisher = await completeHandshake(relay, HostPublisher.registerWithHelper(
    { baseUrl: relay.url, host: 'workstation', bearer: 'owner' },
    event => events.push(event),
    '/nonexistent/hyper-proxy-helper'), true,
    instance => relays.push(async () => { await instance.close(); }));
  runtimeAsk(relay);
  const noticeEvent = await awaitEvent(events, 'request');
  const notice = (noticeEvent as { type: 'request'; notice: HostRequestNotice }).notice;
  await publisher.allowOnce(notice.handle);
  expect(await relay.next('host')).toMatchObject({ type: 'allow', handle: HANDLE });

  relay.holdNextAck();
  relay.send(relay.hostSocket, { type: 'choice', handle: HANDLE, choice: 'approved' });
  expect(await awaitEvent(events, 'owner_choice'))
    .toEqual({ type: 'owner_choice', handle: HANDLE, choice: 'approved' });

  expect(await relay.next('host')).toEqual({ type: 'withdraw', exposure: HANDLE });
  expect(await relay.next('host')).toEqual({ type: 'ping' });
  expect(events.filter(event => event.type === 'closed')).toHaveLength(0);
  relay.releaseAck();
  expect(await awaitEvent(events, 'closed'))
    .toEqual({ type: 'closed', handle: HANDLE, state: 'unavailable' });
}, 10000);

it('prepareOperation anchors relative directories without probing them', () => {
  const reviewed = prepareOperation({ kind: 'exec', argv: ['python', '-c', 'print(1)'] });
  expect(reviewed.kind).toBe('exec');
  if (reviewed.kind !== 'exec') throw new Error('unreachable');
  expect(reviewed.cwd).toBe(process.cwd());
  expect(reviewed.timeoutSeconds).toBe(30);
  // A nonexistent literal directory still reviews cleanly.
  const missing = prepareOperation({ kind: 'exec', argv: ['ls'], cwd: '/definitely/not/here' });
  expect(missing.cwd).toBe('/definitely/not/here');
  expect(() => prepareOperation({ kind: 'exec', argv: [''] })).toThrow(/invalid exec request/);
  expect(() => prepareOperation({ kind: 'exec', argv: ['sleep'], timeoutSeconds: 301 })).toThrow(/invalid exec request/);
  expect(() => prepareOperation({ kind: 'exec', argv: ['sleep'], cwd: '\0' })).toThrow(/invalid exec request/);
  expect(prepareOperation({ kind: 'connect', port: 5173 })).toEqual({ kind: 'connect', port: 5173 });
});
