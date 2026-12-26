import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionsAPI, SubagentTranscript, type SubagentObserver } from '../src/browser.js';
import { subagentFrame } from '../src/subagent-wire.js';

const fixture = JSON.parse(readFileSync(new URL('../../rs-sdk/tests/fixtures/subagent-observation.json', import.meta.url), 'utf8'));
const { requests, responses, events, errors, unsafeUpdates, invalid, updates } = fixture;
const http = { base: 'https://control.example/prefix/agents', credential: 'fixture', get: vi.fn() };
const sessions = new SessionsAPI(http);

class Socket extends globalThis.EventTarget {
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  constructor(readonly url: string) {
    super();
    sockets.push(this);
    queueMicrotask(() => this.receive({ type: 'ready' }));
  }
  send(payload: string) { this.sent.push(JSON.parse(payload)); }
  receive(frame: unknown) {
    this.dispatchEvent(new globalThis.MessageEvent('message', { data: JSON.stringify(frame) }));
  }
  reply(frame: object, index = this.sent.length - 1) {
    this.receive({ ...frame, requestId: this.sent[index].requestId });
  }
  close(code = 1000) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new globalThis.Event('close'), { code }));
  }
}

const sockets: Socket[] = [];
let socket: Socket;
let reader: SubagentObserver;
beforeEach(async () => {
  vi.stubGlobal('WebSocket', Socket);
  reader = await sessions.openSubagentObserver('dm1', 'ivy');
  socket = sockets[0];
});
afterEach(() => {
  reader?.close();
  sockets.length = 0;
  vi.unstubAllGlobals();
});

it('matches positive and negative messages from the Rust wire fixture', () => {
  for (const frame of [...responses, ...events, ...errors]) expect(subagentFrame(frame)).toEqual(frame);
  for (const frame of invalid) expect(() => subagentFrame(frame)).toThrow('invalid_request');
});

it('allows a verified live arrival only for a listed child on a complete page', () => {
  const page = { type: 'subagentListResult', requestId: 'l', items: [{ childId: 'c1' }], hasMore: false };
  expect(subagentFrame({ ...page, coverage: 'partial' })).toMatchObject({ coverage: 'partial' });
  const live = { ...page, arrivalChildId: 'c1' };
  expect(subagentFrame(live)).toEqual(live);
  expect(() => subagentFrame({ ...live, coverage: 'partial' })).toThrow('invalid_request');
  expect(() => subagentFrame({ ...live, arrivalChildId: 'other' })).toThrow('invalid_request');
});

it('does not send observer commands to a configured ACP endpoint', async () => {
  const wrong = new SessionsAPI(http, 'wss://control.example/ws/acp');
  await expect(wrong.openSubagentObserver('dm1', 'ivy')).rejects.toThrow('invalid_request');
  expect(sockets).toHaveLength(1);
});

it('rejects pre-acknowledgement events without delivering them', async () => {
  const listener = { onEvent: vi.fn(), onError: vi.fn() };
  const pending = reader.subscribe('c7', listener);
  socket.receive(events[0]);
  socket.reply(responses[2]);
  await expect(pending).rejects.toThrow('resync_required');
  expect(listener.onEvent).not.toHaveBeenCalled();
});

it('rejects an acknowledgement at a different position and releases its watch', async () => {
  const pending = reader.subscribe('c7', { after: 'k1', onEvent: vi.fn(), onError: vi.fn() });
  socket.reply(responses[2]);
  await expect(pending).rejects.toThrow('resync_required');
  expect(socket.sent.at(-1)).toMatchObject({ type: 'subagentUnsubscribe', subscriptionId: 'watch' });
  socket.reply(responses[5]);
});

it('closes one observer on scope change, leaving another connection using the same watch ID untouched', async () => {
  const controller = new AbortController();
  const other = await sessions.openSubagentObserver('dm2', 'ivy', { signal: controller.signal });
  const first = { onEvent: vi.fn(), onError: vi.fn() };
  const second = { onEvent: vi.fn(), onError: vi.fn() };
  const subscriptions = [reader.subscribe('c7', first), other.subscribe('c7', second)];
  for (const connection of sockets) connection.reply(responses[2]);
  await Promise.all(subscriptions);
  controller.abort();
  for (const connection of sockets) connection.receive(events[0]);
  expect(second.onEvent).not.toHaveBeenCalled();
  expect(first.onEvent).toHaveBeenCalledOnce();
  expect(sockets.map(connection => connection.readyState)).toEqual([1, 3]);
});

it('rejects an out-of-scope Tail and refuses to mix historical snapshots', async () => {
  const tail = reader.tail('c7', { runId: 'r1' });
  socket.reply(responses[3]);
  await expect(tail).rejects.toThrow('resync_required');
  const view = new SubagentTranscript(responses[1]);
  view.mergeTail(responses[3]);
  expect(() => view.mergeTail({ ...responses[4], asOf: 'k10' })).toThrow('resync_required');
});

it('uses only five product operations and preserves k4 status while merging k5 Tail, live and older pages', async () => {
  expect(socket.url).toBe('wss://control.example/prefix/ws?mode=observe&token=fixture');
  expect(socket.sent).toEqual([]);
  const list = reader.list();
  const read = reader.read('c7');
  socket.reply(responses[1]);
  socket.reply(responses[0], 0);
  expect((await list).items).toEqual(responses[0].items);
  const view = new SubagentTranscript(await read);
  const onError = vi.fn();
  const subscribing = reader.subscribe('c7', { transcript: view, onEvent: vi.fn(), onError });
  socket.reply(responses[2]);
  const watch = await subscribing;
  const tail = reader.tail('c7', { limit: 20 });
  socket.receive(events[0]);
  socket.receive(events[1]);
  socket.reply(responses[3]);
  const newest = await tail;
  view.mergeTail(newest);
  expect(view.snapshot()).toMatchObject({ position: 'k5', currentRunId: 'r2', coverage: 'partial' });
  expect(view.snapshot().runs.find(run => run.runId === 'r2')?.activity).toBe('Finishing');
  const older = reader.tail('c7', { cursor: newest.nextCursor ?? undefined });
  for (const i of [2, 3, 3, 4, 5]) socket.receive(events[i]);
  socket.reply(responses[4]);
  view.mergeTail(await older);
  const snapshot = view.snapshot();
  expect(snapshot.position).toBe('k9');
  expect(snapshot.currentRunId).toBe('r2');
  expect(snapshot.runs).toEqual(expect.arrayContaining([
    expect.objectContaining({ runId: 'r2', stopReason: 'end_turn', resultPreview: 'Timer done.' }),
    expect.objectContaining({ runId: 'r1', stopReason: 'error' }),
    expect.objectContaining({ runId: 'r0', stopReason: 'cancelled' }),
  ]));
  expect(snapshot.items.map(row => row.acp.params.update)).toEqual([
    responses[4].items[0].acp.params.update,
    { sessionUpdate: 'tool_call', title: 'Wait', status: 'completed', toolCallId: 't1' },
    { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'Timer done.' } },
  ]);
  expect(onError).not.toHaveBeenCalled();
  const stop = reader.unsubscribe(watch.subscriptionId);
  socket.reply(responses[5]);
  await stop;
  const historical = reader.tail('c7', { runId: 'r0' });
  socket.reply(responses[6]);
  expect((await historical).coverage).toBe('unavailable');
  expect(socket.sent).toEqual(requests.map((frame: object) => ({ ...frame, requestId: expect.any(String) })));
  expect(new Set(socket.sent.map(x => x.requestId)).size).toBe(requests.length);
  expect(http.get).not.toHaveBeenCalled();
});

it('pages List and Read without registering a watch or accepting arbitrary options', async () => {
  const options = { cursor: 'older', limit: 5, type: 'subagentStop', prompt: 'ignored', sessionId: 'other' };
  const list = reader.list(options);
  const read = reader.read('c7', options);
  expect(socket.sent).toEqual([0, 1].map(i => ({ ...requests[i], cursor: 'older', limit: 5, requestId: expect.any(String) })));
  socket.reply(responses[0], 0);
  socket.reply(responses[1]);
  await Promise.all([list, read]);
});

it('registers on acknowledgement and fences a released watch without affecting a sibling', async () => {
  const a = { onEvent: vi.fn(), onError: vi.fn(), after: 'k3' };
  const b = { onEvent: vi.fn(), onError: vi.fn() };
  const pending = reader.subscribe('c7', a);
  const sibling = reader.subscribe('c8', b);
  socket.reply({ ...responses[2], subscriptionId: 'other' });
  socket.reply(responses[2], 0);
  socket.receive(events[0]);
  expect(a.onEvent).toHaveBeenCalledTimes(1);
  expect(b.onEvent).not.toHaveBeenCalled();
  await Promise.all([pending, sibling]);
  const unsub = reader.unsubscribe('watch');
  socket.receive(events[1]);
  socket.reply(responses[5]);
  await unsub;
  socket.receive(events[2]);
  socket.receive({ ...events[0], subscriptionId: 'other' });
  expect(a.onEvent).toHaveBeenCalledTimes(1);
  expect(b.onEvent).toHaveBeenCalledTimes(1);
  expect(b.onError).not.toHaveBeenCalled();
});

it('reports a correlated legacy refusal as unsupported and keeps independent calls separate', async () => {
  const old = reader.list();
  const expired = reader.read('c7');
  socket.reply(errors[0]);
  socket.reply({ type: 'sessionSubscriptionError', sessionId: 'dm1', message: 'Unknown session subscription command' }, 0);
  await expect(old).rejects.toMatchObject({ code: 'unsupported' });
  await expect(expired).rejects.toMatchObject({ code: 'resync_required' });
});

it('settles pending reads and subscriptions if the connection closes before acknowledgement', async () => {
  const pending = [reader.list(), reader.subscribe('c7', { onEvent: vi.fn(), onError: vi.fn() })];
  socket.close();
  await Promise.all(pending.map(p => expect(p).rejects.toMatchObject({ code: 'unavailable' })));
  await expect(reader.list()).rejects.toMatchObject({ code: 'unavailable' });
});

it('fails before ready on a rejected connection and does not reopen it', async () => {
  vi.stubGlobal('WebSocket', class extends Socket {
    receive() { this.close(4403); }
  });
  await expect(sessions.openSubagentObserver('dm1', 'ivy')).rejects.toThrow('denied');
  expect(sockets).toHaveLength(2);
  expect(sockets[1].sent).toEqual([]);
});

it('rejects a reply for the wrong operation or child', async () => {
  const read = reader.read('c7');
  socket.reply({ ...responses[1], childId: 'c8' });
  await expect(read).rejects.toThrow();
  const list = reader.list();
  socket.reply(responses[3]);
  await expect(list).rejects.toThrow();
});

it('invalidates a revoked view and never delivers later data', async () => {
  const transcript = new SubagentTranscript(responses[1]);
  transcript.mergeTail(responses[3]);
  const handler = { transcript, onEvent: vi.fn(), onError: vi.fn() };
  const sub = reader.subscribe('c7', handler);
  socket.reply(responses[2]);
  await sub;
  const stale = reader.tail('c7');
  socket.receive(errors[2]);
  socket.reply(responses[3]);
  await expect(stale).rejects.toThrow('revoked');
  socket.receive(events[0]);
  expect(handler.onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'revoked' }));
  expect(handler.onEvent).not.toHaveBeenCalled();
  expect(() => transcript.snapshot()).toThrow('revoked');
  expect(() => transcript.mergeTail(responses[4])).toThrow('revoked');
});

it.each(['revoked', 'denied'])('rejects unwatched work and releases a late Subscribe after Read is %s', async code => {
  const listener = { transcript: new SubagentTranscript(responses[1]), onEvent: vi.fn(), onError: vi.fn() };
  const pending = [reader.read('c7'), reader.tail('c7'), reader.subscribe('c7', listener)];
  const sibling = reader.read('c8');
  socket.reply({ type: 'subagentError', code }, 0);
  socket.reply(responses[3], 1);
  socket.reply(responses[2], 2);
  socket.receive(events[0]);
  socket.reply({ ...responses[1], childId: 'c8' }, 3);
  await Promise.all(pending.map(p => expect(p).rejects.toMatchObject({ code })));
  await expect(sibling).resolves.toMatchObject({ childId: 'c8' });
  expect(listener.onEvent).not.toHaveBeenCalled();
  expect(() => listener.transcript.snapshot()).toThrow(code);
  expect(socket.sent.at(-1)).toMatchObject({ type: 'subagentUnsubscribe', subscriptionId: 'watch' });
  socket.reply(responses[5]);
});

it.each(['revoked', 'denied'])('withdraws every matching view before %s callbacks on this connection', async code => {
  const other = await sessions.openSubagentObserver('dm1', 'ivy');
  const second = { transcript: new SubagentTranscript(responses[1]), onEvent: vi.fn(), onError: vi.fn() };
  const first = { onEvent: vi.fn(), onError: vi.fn(() => {
    socket.receive({ ...events[0], subscriptionId: 'second' });
    return second.transcript.snapshot();
  }) };
  const sibling = { onEvent: vi.fn(), onError: vi.fn() };
  const independent = { onEvent: vi.fn(), onError: vi.fn() };
  const pending = [reader.subscribe('c7', first), reader.subscribe('c7', second),
    reader.subscribe('c8', sibling), other.subscribe('c7', independent)];
  socket.reply(responses[2], 0);
  socket.reply({ ...responses[2], subscriptionId: 'second' }, 1);
  socket.reply({ ...responses[2], subscriptionId: 'sibling' }, 2);
  sockets[1].reply(responses[2]);
  await Promise.all(pending);
  socket.receive({ type: 'subagentError', subscriptionId: 'watch', code });
  socket.receive({ ...events[0], subscriptionId: 'sibling' });
  sockets[1].receive(events[0]);
  expect(first.onError.mock.results[0]).toMatchObject({ type: 'throw', value: { code } });
  expect(second.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code }));
  expect(second.onEvent).not.toHaveBeenCalled();
  expect(sibling.onEvent).toHaveBeenCalledOnce();
  expect(independent.onEvent).toHaveBeenCalledOnce();
  other.close();
});

it.each(['revoked', 'denied'])('withdraws cached state when a request is %s and isolates other children', async code => {
  const transcript = new SubagentTranscript(responses[1]);
  const onError = vi.fn();
  const pending = reader.subscribe('c7', { transcript, onEvent: vi.fn(), onError });
  socket.reply(responses[2]);
  await pending;
  const sibling = reader.read('c8');
  const tail = reader.tail('c7');
  socket.reply({ type: 'subagentError', code });
  socket.reply({ ...responses[1], childId: 'c8' }, 1);
  await expect(tail).rejects.toThrow(code);
  await expect(sibling).resolves.toMatchObject({ childId: 'c8' });
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code }));
  expect(() => transcript.snapshot()).toThrow(code);
});

it.each(['revoked', 'denied'])('keeps %s Unsubscribe local and applies the same List error observer-wide', async code => {
  const sibling = { transcript: new SubagentTranscript(responses[1]), onEvent: vi.fn(), onError: vi.fn() };
  const transcript = new SubagentTranscript({ ...responses[1], childId: 'c8' });
  const pending = [reader.subscribe('c8', { transcript, onEvent: vi.fn(), onError: vi.fn() }), reader.subscribe('c7', sibling)];
  socket.reply(responses[2], 0);
  socket.reply({ ...responses[2], subscriptionId: 'sibling' });
  await Promise.all(pending);
  const release = reader.unsubscribe('watch');
  socket.reply({ type: 'subagentError', code });
  await expect(release).rejects.toThrow(code);
  expect(() => transcript.snapshot()).toThrow(code);
  socket.receive({ ...events[0], subscriptionId: 'sibling' });
  expect(sibling.onEvent).toHaveBeenCalledOnce();
  const read = reader.read('c9');
  const list = reader.list();
  socket.reply({ type: 'subagentError', code });
  socket.reply({ ...responses[1], childId: 'c9' }, 3);
  await expect(list).rejects.toThrow(code);
  await expect(read).rejects.toThrow(code);
  expect(() => sibling.transcript.snapshot()).toThrow(code);
});

it('bounds events while Tail is in flight and forbids resume with an incomplete cache', async () => {
  const transcript = new SubagentTranscript(responses[1]);
  const onError = vi.fn();
  const pending = reader.subscribe('c7', { transcript, onEvent: vi.fn(), onError });
  socket.reply(responses[2]);
  await pending;
  for (let k = 3; k < 1030; k++) {
    socket.receive({ ...events[0], previousPosition: 'k' + k, position: 'k' + (k + 1) });
  }
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'resync_required' }));
  expect(() => transcript.position).toThrow('resync_required');
});

it('never exposes unsafe live frames through a watch', async () => {
  const listener = { onEvent: vi.fn(), onError: vi.fn(), after: 'k3' };
  const pending = reader.subscribe('c7', listener);
  socket.reply(responses[2]);
  await pending;
  const unsafe = structuredClone(events[1]);
  unsafe.previousPosition = 'k3';
  unsafe.item.acp.params.update = unsafeUpdates[2];
  socket.receive(unsafe);
  expect(listener.onEvent).not.toHaveBeenCalled();
  expect(listener.onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_request' }));
});

it.each(['gap', 'server', 'missing base', 'patch gap', 'conflicting sequence', 'wrong child'])('requests resync on %s', async mode => {
  const transcript = new SubagentTranscript(responses[1]);
  const page = structuredClone(responses[3]);
  const stream = structuredClone(events);
  if (mode === 'missing base') page.items.pop();
  if (mode === 'patch gap') stream[2].item.revision = 4;
  if (mode === 'conflicting sequence') stream[1].item.itemId = 'other';
  if (mode === 'wrong child') stream[1].item.acp.params.sessionId = 'c8';
  transcript.mergeTail(page);
  const onError = vi.fn();
  const pending = reader.subscribe('c7', { transcript, onEvent: vi.fn(), onError });
  socket.reply(responses[2]);
  await pending;
  if (mode === 'server') socket.receive(errors[1]);
  if (mode === 'gap') stream.shift();
  for (const frame of stream) socket.receive(frame);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'resync_required' }));
  expect(() => transcript.snapshot()).toThrow('resync_required');
});

it('rejects unsafe payloads and malformed pages before exposure', async () => {
  for (const update of unsafeUpdates) {
    const tail = reader.tail('c7');
    const page = structuredClone(responses[3]);
    page.items[0].acp.params.update = update;
    socket.reply(page);
    await expect(tail).rejects.toThrow('invalid_request');
  }
  for (const frame of [invalid[0], invalid[4], { ...responses[0], hasMore: true }]) {
    const result = frame.type === 'subagentListResult' ? reader.list() : reader.read('c7');
    socket.reply(frame);
    await expect(result).rejects.toThrow('invalid_request');
  }
});

it('retains directed endpoints and replaces a newer plan', async () => {
  const view = new SubagentTranscript(responses[1]);
  const items = updates.map((update: object, i: number) => ({
    seq: i + 1, itemId: i < 2 ? 'directed' : 'plan', revision: i % 2 + 1, runId: 'r2',
    acp: { type: 'session/update', params: { sessionId: 'c7', update } },
  })).reverse();
  const tail = reader.tail('c7');
  socket.reply({ ...responses[4], items });
  view.mergeTail(await tail);
  expect(view.snapshot().items.map(row => row.acp.params.update)).toEqual([
    { ...updates[0], content: [{ type: 'text', text: 'Ready' }, { type: 'text', text: '.' }] }, updates[3],
  ]);
});
