import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserHyperCLI, SessionsAPI, SubagentTranscript, type SubagentObserver } from '../src/browser.js';
import { HyperCLI } from '../src/client.js';
import { connectSubagentObserver } from '../src/subagents.js';
import { subagentFrame } from '../src/subagent-wire.js';

const fixture = JSON.parse(readFileSync(new URL('../../rs-sdk/tests/fixtures/subagent-observation.json', import.meta.url), 'utf8'));
const history = JSON.parse(readFileSync(new URL('../../rs-sdk/tests/fixtures/subagent-history.json', import.meta.url), 'utf8'));
const { requests, responses, events, errors, unsafeUpdates, invalid, updates } = fixture;
const http = { base: 'https://control.example/prefix/agents', credential: 'fixture', get: vi.fn() };
const sessions = new SessionsAPI(http);
const proof = { loginToken: 'signed.in.human' };

let handshake = fixture.ready;
class Socket extends globalThis.EventTarget {
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  constructor(readonly url: string) {
    super();
    sockets.push(this);
    queueMicrotask(() => this.receive(new URL(url).searchParams.has('subagentStream') ? handshake : { type: 'ready' }));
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
  reader = await sessions.openSubagentObserver('dm1', proof);
  socket = sockets[0];
});
afterEach(() => {
  handshake = fixture.ready;
  reader?.close();
  sockets.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('negotiates history, pins the first Tail and merges independent older pages', async () => {
  handshake = history.ready;
  const observer = await sessions.openSubagentObserver('dm1', proof);
  const wire = sockets[1];
  expect(observer.history).toBe(true);
  expect(new URL(wire.url).searchParams.getAll('subagentHistory')).toEqual(['1']);
  const read = observer.read('c7');
  wire.reply(history.read);
  const view = new SubagentTranscript(await read);
  const watch = observer.subscribe('c7', { transcript: view, onEvent: vi.fn(), onError: vi.fn() });
  wire.reply(responses[2]);
  await watch;
  for (const event of history.events) wire.receive(event);
  const tail = observer.tail('c7');
  wire.reply(history.tail);
  view.mergeTail(await tail);
  expect(view.snapshot().items.map(i => i.itemId)).toEqual(['a', 'b', 'z']);
  const runs = observer.read('c7', { cursor: 'runs' });
  wire.reply(history.prior);
  view.mergeRead(await runs);
  const items = observer.tail('c7', { cursor: 'items' });
  wire.reply(history.older);
  view.mergeTail(await items);
  expect(view.snapshot()).toMatchObject({ currentRunId: 'r2', position: 'k6',
    runs: [{ runId: 'r1', stopReason: 'error' }, { runId: 'r2', assignment: history.read.assignment }],
    items: [{ phase: 'progress' }, { order: 11, exitCode: 0, result: 'Checks passed' },
      { action: { kind: 'file' } }, { phase: 'final' }] });
  observer.close();
});

it('rejects expanded records on an unacknowledged socket', async () => {
  expect(reader.history).toBe(false);
  const read = reader.read('c7');
  socket.reply(history.read);
  await expect(read).rejects.toThrow('invalid_request');
});

it('retains a classified action across a sparse completion and rejects terminal regression', () => {
  const view = new SubagentTranscript(history.read);
  view.mergeTail(history.tail);
  view.mergeTail(history.older);
  const event = structuredClone(history.events[0]);
  delete event.item.action;
  view.apply(event);
  expect(view.snapshot().items[1]).toMatchObject({ action: { kind: 'command' }, exitCode: 0 });
  expect(() => view.apply({ ...event, previousPosition: 'k4', position: 'k5',
    item: { ...history.older.items[0], seq: 14, revision: 6 } })).toThrow('resync_required');
});

it.each(history.badAcks)('rejects a malformed history acknowledgement %j', async subagentHistory => {
  handshake = { ...fixture.ready, subagentHistory };
  await expect(sessions.openSubagentObserver('dm2')).rejects.toThrow('unsupported');
  expect(sockets[1].sent).toEqual([]);
});

it('gates all expanded shapes and validates typed outcomes', () => {
  for (const frame of [history.read, history.prior, history.tail, history.older, ...history.events]) {
    expect(() => subagentFrame(frame)).toThrow('invalid_request');
    expect(subagentFrame(frame, true)).toEqual(frame);
  }
  const command = history.events[0].item;
  for (const fields of history.invalidCommandFields) {
    expect(() => subagentFrame({ ...history.tail, items: [{ ...command, ...fields }] }, true)).toThrow('invalid_request');
  }
  const running = history.older.items[0];
  for (const frame of [responses[1], { ...history.read, assignment: { parentSessionId: 'dm1', extra: 1 } },
    { ...history.tail, items: [{ ...running, result: 'Too early' }] },
    { ...history.events[2], item: { ...history.events[2].item, action: command.action } }]) {
    expect(() => subagentFrame(frame, true)).toThrow('invalid_request');
  }
});

it('invalidates conflicting ordered cuts and prevents a late run from rewinding current', () => {
  for (const mismatch of ['cut', 'coverage', 'slot', 'revision', 'current', 'run']) {
    const view = new SubagentTranscript(history.read);
    view.mergeTail(history.tail);
    expect(() => {
      if (mismatch === 'cut') return view.mergeTail({ ...history.older, asOf: 'other' });
      if (mismatch === 'coverage') return view.mergeTail({ ...history.older, coverage: 'partial' });
      if (mismatch === 'run') return view.mergeRead({ ...history.prior, order: 20 });
      if (mismatch === 'slot') return view.apply({ ...history.events[0], item: { ...history.events[0].item, order: 12 } });
      view.apply(history.events[0]);
      if (mismatch === 'current') return view.apply({ ...history.events[1], currentRunId: 'r1' });
      view.mergeTail({ ...history.older, items: [{ ...history.older.items[0], order: 9 }] });
    }).toThrow('resync_required');
    expect(() => view.snapshot()).toThrow('resync_required');
  }
});

it('rejects an agent argument before opening a socket', async () => {
  // @ts-expect-error JavaScript callers cannot pass a legacy selector either.
  await expect(sessions.openSubagentObserver('dm1', 'ivy', proof)).rejects.toThrow('invalid_request');
  // @ts-expect-error The transport accepts only an abort signal after the session.
  await expect(connectSubagentObserver(new URL(socket.url), 'dm1', 'ivy')).rejects.toThrow('invalid_request');
  expect(sockets).toHaveLength(1);
});

it.each(fixture.unsupportedReady)('requires the current stream before sending commands on %j', async ready => {
  handshake = ready;
  await expect(sessions.openSubagentObserver('dm2')).rejects.toThrow('unsupported');
  expect(sockets).toHaveLength(2);
  expect(sockets[1].readyState).toBe(3);
  expect(sockets[1].sent).toEqual([]);
  const list = reader.list();
  expect(socket.sent[0]).toEqual({ ...requests[0], requestId: expect.any(String) });
  socket.reply(responses[0]);
  await expect(list).resolves.toMatchObject({ items: responses[0].items });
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
  await expect(wrong.openSubagentObserver('dm1', proof)).rejects.toThrow('invalid_request');
  expect(sockets).toHaveLength(1);
});

it('keeps the selected DM in commands and removes stale selectors from a custom viewer URL', async () => {
  const endpoint = 'wss://control.example/prefix/ws?route=a&agent_id=one&agent_id=two&agentId=three' +
    '&session_id=old&session_id=older&sessionId=other&side=runtime&backend_session_id=old&backendSessionId=other' +
    '&route=b&flag=&mode=client&mode=runtime&token=old&token=older&subagentStream=0&subagentStream=2';
  const observer = await new SessionsAPI(http, endpoint).openSubagentObserver('dm1', proof);
  const wire = sockets.at(-1)!;
  const list = observer.list();
  wire.reply(responses[0]);
  await list;
  observer.close();
  expect(wire.sent).toEqual([{ ...requests[0], requestId: expect.any(String) }]);
  expect(wire.url).toBe('wss://control.example/prefix/ws?route=a&route=b&flag=&mode=observe&token=signed.in.human&subagentStream=1&subagentHistory=1');
});

it('rejects empty or malformed credentials without substituting another credential', async () => {
  for (const loginToken of ['', 'a. b.c', 'a.b.c\n']) {
    await expect(sessions.openSubagentObserver('dm1', { loginToken })).rejects.toThrow('denied');
  }
  expect(sockets).toHaveLength(1);
});

it('uses the session credential by default and respects explicit credentials on Node and browser', async () => {
  const options = { apiUrl: 'https://control.example', agentsApiBaseUrl: http.base, agentApiKey: 'agent-key' };
  const node = new HyperCLI({ ...options, apiKey: 'machine', agentsWsUrl: 'wss://control.example/prefix/ws?token=stale' });
  const browser = new BrowserHyperCLI({ ...options, token: 'browser' });
  for (const [client, normal] of [[node, 'machine'], [browser, 'agent-key']] as const) {
    for (const options of [undefined, { signal: new AbortController().signal }, proof, { loginToken: 'explicit-key' }]) {
      const observer = await client.sessions.openSubagentObserver('dm1', options);
      const url = new URL(sockets[sockets.length - 1].url);
      expect(url.searchParams.getAll('token')).toEqual([options?.loginToken ?? normal]);
      expect(url.searchParams.get('mode')).toBe('observe');
      observer.close();
    }
    const controller = new AbortController();
    const sub = client.sessions.subscribe('dm1', vi.fn(), { signal: controller.signal });
    await vi.waitFor(() => expect(sockets.at(-1)?.sent[0]?.type).toBe('sessionSubscribe'));
    expect(new URL(sockets[sockets.length - 1].url).searchParams.get('token')).toBe(normal);
    controller.abort();
    await sub;
  }
});

it.each(['startedAt', 'endedAt'])('validates %s on current runs, older pages and live statuses', field => {
  for (const stamp of ['bad', '2025-02-29T11:00:00Z', '2024-01-01T24:00:00Z', '2024-01-01T00:00:00',
    '0000-01-01T00:00:00Z', '2024-01-01t00:00:00z', '2024-01-01T08:30:00+24:00', '2024-01-01T08:30:60Z']) {
    expect(() => subagentFrame({ ...responses[1], [field]: stamp })).toThrow('invalid_request');
    expect(() => subagentFrame({ ...responses[1], previousRuns: [{ ...responses[1].previousRuns[0], [field]: stamp }] })).toThrow('invalid_request');
    expect(() => subagentFrame({ ...events[0], status: { ...events[0].status, [field]: stamp } })).toThrow('invalid_request');
  }
  for (const stamp of [null, '2024-02-29T01:02:03.123456Z', '2024-03-01T01:02:03-05:30']) {
    expect(subagentFrame({ ...responses[1], [field]: stamp })).toMatchObject({ [field]: stamp });
  }
});

it('rejects a malformed Read and resyncs a malformed live timestamp only on its own watch', async () => {
  const view = new SubagentTranscript(responses[1]);
  const affected = { transcript: view, onEvent: vi.fn(), onError: vi.fn() };
  const sibling = { onEvent: vi.fn(), onError: vi.fn() };
  const pending = [reader.subscribe('c7', affected), reader.subscribe('c8', sibling)];
  socket.reply(responses[2], 0);
  socket.reply({ ...responses[2], subscriptionId: 'other' });
  await Promise.all(pending);
  const page = reader.read('c7');
  socket.reply({ ...responses[1], endedAt: '2025-02-29T11:00:00Z' });
  await expect(page).rejects.toThrow('invalid_request');
  socket.receive({ ...events[0], status: { ...events[0].status, startedAt: 'bad' } });
  expect(affected.onEvent).not.toHaveBeenCalled();
  expect(affected.onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'resync_required' }));
  expect(() => view.snapshot()).toThrow('resync_required');
  expect(socket.sent.at(-1)).toMatchObject({ type: 'subagentUnsubscribe', subscriptionId: 'watch' });
  socket.reply(responses[5]);
  socket.receive({ ...events[0], subscriptionId: 'other' });
  expect(sibling.onEvent).toHaveBeenCalledOnce();
  expect(sibling.onError).not.toHaveBeenCalled();
});

it('discards the full transcript on a mismatched status page', () => {
  const view = new SubagentTranscript(responses[1]);
  view.mergeTail(responses[3]);
  expect(() => view.mergeRead({ ...responses[1], asOf: 'other' })).toThrow('resync_required');
  expect(() => view.snapshot()).toThrow('resync_required');
  expect(() => view.position).toThrow('resync_required');
});

it('isolates retained items and runs from mutations to the original pages', () => {
  const read = structuredClone(responses[1]);
  const page = structuredClone(responses[3]);
  const view = new SubagentTranscript(read);
  view.mergeTail(page);
  const before = view.snapshot();
  page.items[0].acp.params.update.content.text = 'changed';
  read.previousRuns[0].state = 'idle';
  expect(view.snapshot()).toEqual(before);
  view.mergeTail(responses[3]);
  expect(view.snapshot()).toEqual(before);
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
  const other = await sessions.openSubagentObserver('dm2', { ...proof, signal: controller.signal });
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

it('preserves k4 status while merging k5 Tail, live and older pages', async () => {
  expect(socket.url).toBe('wss://control.example/prefix/ws?mode=observe&token=signed.in.human&subagentStream=1&subagentHistory=1');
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

it('rejects non-observer replies and keeps independent calls separate', async () => {
  const old = reader.list();
  const expired = reader.read('c7');
  socket.reply(errors[0]);
  socket.reply({ type: 'sessionSubscriptionError', sessionId: 'dm1', message: 'Unknown session subscription command' }, 0);
  await Promise.all([
    expect(old).rejects.toMatchObject({ code: 'invalid_request' }),
    expect(expired).rejects.toMatchObject({ code: 'resync_required' }),
  ]);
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
  await expect(sessions.openSubagentObserver('dm1', proof)).rejects.toThrow('denied');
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
  const other = await sessions.openSubagentObserver('dm1', proof);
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

it.each(['denied', 'revoked'])('withdraws a collapsed view and a new watch before callbacks on late %s', async code => {
  vi.useFakeTimers();
  const old = new SubagentTranscript(responses[1]);
  old.mergeTail(responses[3]);
  const watch = reader.subscribe('c7', { transcript: old, onError: vi.fn(), onEvent: vi.fn() });
  socket.reply(responses[2]);
  await watch;
  const expired = reader.read('c7');
  const stop = reader.unsubscribe('watch');
  socket.reply(responses[5]);
  await stop;
  vi.advanceTimersByTime(10_000);
  await expect(expired).rejects.toThrow('unavailable');
  expect(old.snapshot().items).toHaveLength(2);
  const current = new SubagentTranscript(responses[1]);
  const onError = vi.fn(() => old.snapshot());
  const next = reader.subscribe('c7', { transcript: current, onError, onEvent: vi.fn() });
  socket.reply({ ...responses[2], subscriptionId: 'again' });
  await next;
  const tail = reader.tail('c7');
  const sibling = reader.read('c8');
  socket.reply({ type: 'subagentError', code }, 1);
  socket.reply(responses[3], 4);
  socket.reply({ ...responses[1], childId: 'c8' });
  await expect(tail).rejects.toThrow(code);
  await expect(sibling).resolves.toMatchObject({ childId: 'c8' });
  expect(onError.mock.results[0]).toMatchObject({ type: 'throw', value: { code } });
  expect(() => current.snapshot()).toThrow(code);
  expect(() => old.snapshot()).toThrow(code);
});

it.each(['tail', 'list', 'close'])('withdraws the held view after successful unsubscribe on %s denial', async cause => {
  const transcript = new SubagentTranscript(responses[1]);
  const watch = reader.subscribe('c7', { transcript, onEvent: vi.fn(), onError: vi.fn() });
  socket.reply(responses[2]);
  await watch;
  const stop = reader.unsubscribe('watch');
  socket.reply(responses[5]);
  await stop;
  if (cause === 'close') socket.close(4403);
  else {
    const request = cause === 'list' ? reader.list() : reader.tail('c7');
    socket.reply({ type: 'subagentError', code: 'denied' });
    await expect(request).rejects.toThrow('denied');
  }
  expect(() => transcript.snapshot()).toThrow('denied');
});

it('keeps a late Unsubscribe denial local to the released view', async () => {
  vi.useFakeTimers();
  const first = new SubagentTranscript(responses[1]);
  const second = new SubagentTranscript(responses[1]);
  const start = reader.subscribe('c7', { transcript: first, onEvent: vi.fn(), onError: vi.fn() });
  socket.reply(responses[2]);
  await start;
  const released = reader.unsubscribe('watch');
  vi.advanceTimersByTime(10_000);
  await expect(released).rejects.toThrow('unavailable');
  const follow = reader.subscribe('c7', { transcript: second, onEvent: vi.fn(), onError: vi.fn() });
  socket.reply({ ...responses[2], subscriptionId: 'again' });
  await follow;
  socket.reply({ type: 'subagentError', code: 'denied' }, 1);
  expect(() => first.snapshot()).toThrow('denied');
  expect(second.position).toBe('k3');
});

it('honors a late List denial for every child even when no watch remains', async () => {
  vi.useFakeTimers();
  const views = ['c7', 'c8'].map(childId => new SubagentTranscript({ ...responses[1], childId }));
  for (const transcript of views) {
    const subscriptionId = transcript.childId;
    const watch = reader.subscribe(transcript.childId, { transcript, onEvent: vi.fn(), onError: vi.fn() });
    socket.reply({ ...responses[2], subscriptionId });
    await watch;
    const stop = reader.unsubscribe(subscriptionId);
    socket.reply({ ...responses[5], subscriptionId });
    await stop;
  }
  const lost = reader.onAccessLost = vi.fn();
  const list = reader.list();
  vi.advanceTimersByTime(10_000);
  await expect(list).rejects.toThrow('unavailable');
  socket.reply({ type: 'subagentError', code: 'denied' });
  expect(lost).toHaveBeenCalledExactlyOnceWith(undefined);
  for (const view of views) expect(() => view.snapshot()).toThrow('denied');
});

it('releases a timed-out Subscribe even with a full set of later callers', async () => {
  vi.useFakeTimers();
  const first = reader.subscribe('c7', { onEvent: vi.fn(), onError: vi.fn() });
  vi.advanceTimersByTime(10_000);
  await expect(first).rejects.toThrow('unavailable');
  const pending = Array.from({ length: 8 }, () => reader.read('c7'));
  socket.reply(responses[2], 0);
  const sent = socket.sent.at(-1);
  for (let i = 1; i <= 8; i++) socket.reply(responses[1], i);
  await Promise.all(pending);
  expect(sent).toMatchObject({ type: 'subagentUnsubscribe', subscriptionId: 'watch' });
  socket.reply(responses[5]);
});

it('keeps unresolved scopes bounded, retains the oldest and consumes a reply only once', async () => {
  vi.useFakeTimers();
  const view = new SubagentTranscript(responses[1]);
  const first = reader.subscribe('c7', { transcript: view, onEvent: vi.fn(), onError: vi.fn() });
  vi.advanceTimersByTime(10_000);
  await expect(first).rejects.toThrow('unavailable');
  for (let i = 1; i < 64; i++) {
    const page = reader.read('c8');
    vi.advanceTimersByTime(10_000);
    await expect(page).rejects.toThrow('unavailable');
  }
  const excess = reader.list();
  vi.advanceTimersByTime(10_000);
  await expect(excess).rejects.toThrow('unavailable');
  expect(socket.sent).toHaveLength(64);
  socket.reply({ type: 'subagentError', code: 'denied' }, 0);
  expect(() => view.snapshot()).toThrow('denied');
  const fresh = reader.read('c7');
  socket.reply({ type: 'subagentError', code: 'denied' }, 0);
  socket.reply(responses[1]);
  await expect(fresh).resolves.toMatchObject({ childId: 'c7' });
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
  expect(listener.onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'resync_required' }));
  expect(socket.sent.at(-1)).toMatchObject({ type: 'subagentUnsubscribe', subscriptionId: 'watch' });
  socket.reply(responses[5]);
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

it('negotiates a bounded roster independently from selected history and fences gaps', async () => {
  const handlers = { onEvent: vi.fn(), onError: vi.fn() };
  const watching = reader.subscribeRoster(handlers);
  expect(socket.sent[0]).toEqual({ type: 'subagentRoster', sessionId: 'dm1', requestId: expect.any(String) });
  socket.reply(responses[2]);
  socket.receive(fixture.roster);
  await watching;
  expect(handlers.onEvent).toHaveBeenCalledWith(fixture.roster);
  socket.receive({ ...fixture.roster, previousPosition: 'missing', position: 'k6' });
  expect(handlers.onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'resync_required' }));
  expect(socket.sent.at(-1)?.type).toBe('subagentUnsubscribe');
  for (const roster of [[...fixture.roster.roster].reverse(), [...fixture.roster.roster, ...fixture.roster.roster],
    [{ ...fixture.roster.roster[0], raw: {} }]]) {
    expect(() => subagentFrame({ ...fixture.roster, roster })).toThrow('invalid_request');
  }
});

it.each(['pending', 'empty', 'live', 'released'])('fences the %s roster and descendant watches on child denial', async stage => {
  const roster = { onEvent: vi.fn(), onError: vi.fn() };
  const branch = { onEvent: vi.fn(), onError: vi.fn() };
  const independent = { onEvent: vi.fn(), onError: vi.fn() };
  const baseline = { ...fixture.roster, roster: [...fixture.roster.roster, { childId: 'c9', state: 'idle' }] };
  const pending = reader.subscribeRoster(roster);
  if (stage !== 'pending') {
    socket.reply(responses[2]);
    await pending;
    if (stage !== 'empty') socket.receive(baseline);
    if (stage === 'released') {
      const release = reader.unsubscribe('watch');
      socket.reply(responses[5]);
      await release;
    }
  }
  for (const [id, handler] of [['c8', branch], ['c9', independent]] as const) {
    const ack = reader.subscribe(id, handler);
    socket.reply({ ...responses[2], subscriptionId: id });
    await ack;
  }
  const refusal = reader.read('c7');
  socket.reply({ type: 'subagentError', code: 'denied' });
  await expect(refusal).rejects.toThrow('denied');
  if (stage === 'pending') {
    await expect(pending).rejects.toThrow('denied');
    socket.reply(responses[2], 0);
  }
  roster.onEvent.mockClear();
  socket.receive({ ...baseline, previousPosition: 'k4', position: 'k5' });
  for (const id of ['c8', 'c9']) socket.receive({ ...events[0], subscriptionId: id });
  expect(roster.onEvent).not.toHaveBeenCalled();
  expect(branch.onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'denied' }));
  expect(branch.onEvent).not.toHaveBeenCalled();
  expect(independent.onEvent).toHaveBeenCalledTimes(['live', 'released'].includes(stage) ? 1 : 0);
});
