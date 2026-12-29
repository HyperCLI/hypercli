import { roomPeer } from './room-peer.js';
/**
 * Room model-selector helpers (src/room-config.ts): composition of the pooled
 * client's existing primitives, honest refusal handling, and catalog flow. The
 * loopback peer mirrors the Backend's managed-lane room surface (mono
 * agents/backend commit d027afeeb): `session/resume` and
 * `session/set_config_option` serve the model selector, `session/prompt` and
 * `session/close` answer the room guard's -32602, and `session/cancel` is a
 * notification the guard refuses server-side — no reply frame exists for it.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { CodingAgentAcpClient, type CodingAgentAcpConnectOptions, CodingAgentAcpRequestError, CodingAgentAcpUnavailableError } from '../src/acp.js';
import { SessionsAPI, type AcpSessionNativeConfig } from '../src/sessions.js';
import { getRoomModel, resumeRoomSession, setRoomModel } from '../src/room-config.js';
import { discoverSessionModel, setSessionModel } from '../src/index.js';

const ROOM_SESSION = 'b7a3d1e2-4f50-4c6a-9d2b-8c1f0a5e6d7b';
const AGENT_A = '3f6c9a20-1b4d-4e5f-8a7c-2d0e9f1b3a45';
const AGENT_B = '8d1f2b34-56a7-48b9-9c01-d23e4f5a6b7c';
const OWNER = '81c2f4e6-7a8b-49c0-b1d2-3e4f5a6b7c8d';

/** The catalog the native peer confirms on resume; the switch moves its current value. */
const CATALOG = [{ id: 'native-model-selector', category: 'model', name: 'Model', type: 'select',
  currentValue: 'first', options: [{ value: 'first', name: 'First' }, { value: 'next', name: 'Next' }] }];
const SWITCHED = [{ ...CATALOG[0], currentValue: 'next' }];

type Frame = { jsonrpc: string; id?: number | string; method?: string; params?: unknown };

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

/** Managed-lane peer for one room child: the model-selector surface stays; direct turns answer the guard. */
async function roomLane(options: {
  agent?: string;
  direct?: boolean;
  setupOptions?: Pick<CodingAgentAcpConnectOptions, 'mcpServers' | 'resolveSessionSetup'>;
  reply?: (frame: Frame, notify: (options: unknown[], sessionId?: string) => void) => unknown;
} = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.clients.forEach(s => s.terminate()); server.close(() => resolve()); }));
  const sockets: WebSocket[] = [], frames: Frame[] = [];
  let catalog = CATALOG;
  server.on('connection', socket => {
    sockets.push(socket);
    socket.on('message', async bytes => {
      const frame: Frame = JSON.parse(bytes.toString());
      frames.push(frame);
      // A notification has no reply frame — the room guard's cancel refusal
      // cannot reach the client over the wire, and none is fabricated.
      if (frame.id === undefined) return;
      const reply = (payload: { result?: unknown; error?: unknown }) =>
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...payload }));
      if (frame.method === 'initialize') {
        return reply({ result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, list: {} } } } });
      }
      const result = await options.reply?.(frame, (configOptions, sessionId = ROOM_SESSION) =>
        socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'config_option_update', configOptions },
        } })));
      if (result !== undefined) return reply({ result });
      switch (frame.method) {
        case 'session/list': return reply({ result: { sessions: [{ sessionId: ROOM_SESSION, cwd: '/room/child' }] } });
        case 'session/resume': return reply({ result: { configOptions: catalog } });
        case 'session/set_config_option':
          catalog = SWITCHED;
          return reply({ result: { configOptions: SWITCHED } });
        // The room guard: a room child's turns belong to the room path only.
        case 'session/prompt':
          return reply({ error: { code: -32602, message: 'Room sessions take input through the room' } });
        case 'session/close':
          return reply({ error: { code: -32602, message: 'Room sessions close through the room only' } });
        default: return reply({ result: {} });
      }
    });
  });
  const path = options.direct ? '/ws' : '/ws/acp';
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}?agent_id=${options.agent ?? AGENT_A}`;
  const client = await CodingAgentAcpClient.connect({ url, token: 'room-key' }, {
    transport: options.direct ? 'direct' : 'proxy', cwd: '/wrong-default',
    ...options.setupOptions,
  });
  cleanup.push(() => client.close());
  return { client, frames, sockets, calls: (method: string) => frames.filter(f => f.method === method) };
}

/** Session-detail row for the REST read, mirroring backend `SessionStateDetail.participants`. */
function detailRow(nativeConfig: AcpSessionNativeConfig | null, agentId = AGENT_A, secondAgent = false) {
  return {
    id: ROOM_SESSION,
    participants: [
      { kind: 'agent', participant_id: agentId, internal_session_id: 'native-9f2e', cursor_pos: 14, native_config: nativeConfig },
      ...(secondAgent ? [{ kind: 'agent', participant_id: AGENT_B, internal_session_id: 'native-b1', cursor_pos: 9, native_config: null }] : []),
      { kind: 'user', participant_id: OWNER, internal_session_id: null, cursor_pos: 14 },
    ],
  };
}

it('composes resume hydration and the model switch for a room child over one connection', async () => {
  const lane = await roomLane();
  // Hydration: resumeRoomSession wraps resumeSession; the response carries the
  // native catalog and the client serves it for the switch.
  const resumed = await resumeRoomSession(lane.client, ROOM_SESSION);
  expect(resumed.configOptions).toEqual(CATALOG);
  expect(lane.calls('session/resume')).toHaveLength(1);
  expect(lane.calls('session/resume')[0].params).toEqual({ sessionId: ROOM_SESSION, cwd: '/room/child', mcpServers: [] });
  expect(lane.client.sessionConfigOptions(ROOM_SESSION)).toEqual(CATALOG);
  // The switch: setRoomModel targets the hydrated catalog's model option.
  const catalog = await setRoomModel(lane.client, ROOM_SESSION, 'next');
  expect(catalog).toEqual(SWITCHED);
  expect(lane.calls('session/set_config_option')).toHaveLength(1);
  expect(lane.calls('session/set_config_option')[0].params).toEqual({
    sessionId: ROOM_SESSION, configId: 'native-model-selector', value: 'next',
  });
  // The catalog flows through: the client's cache now serves the switched value.
  expect(lane.client.sessionConfigOptions(ROOM_SESSION)).toEqual(SWITCHED);
  expect(lane.sockets).toHaveLength(1);
});

it('surfaces the room guard honestly without recycling the connection', async () => {
  const lane = await roomLane();
  await resumeRoomSession(lane.client, ROOM_SESSION);
  const capture = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);
  // prompt: a room child's turns belong to the room path alone. The refusal
  // is a terminal protocol failure — never retried, never an ambiguous turn.
  const promptRefusal = await capture(lane.client.prompt(ROOM_SESSION, 'direct turn'));
  expect(promptRefusal).toBeInstanceOf(CodingAgentAcpRequestError);
  expect(promptRefusal).toMatchObject({ code: -32602, message: 'Room sessions take input through the room' });
  expect((promptRefusal as CodingAgentAcpRequestError).isRetryable()).toBe(false);
  expect((promptRefusal as CodingAgentAcpRequestError).isAmbiguousDelivery()).toBe(false);
  // close: nothing but the room path may close a room leg; local tracking survives the refusal.
  const closeRefusal = await capture(lane.client.closeSession(ROOM_SESSION));
  expect(closeRefusal).toBeInstanceOf(CodingAgentAcpRequestError);
  expect(closeRefusal).toMatchObject({ code: -32602, message: 'Room sessions close through the room only' });
  expect(lane.client.sessionIds).toEqual([ROOM_SESSION]);
  // cancel: the SDK sends a notification — the guard's refusal has no reply frame, so none is fabricated.
  await expect(lane.client.cancel(ROOM_SESSION)).resolves.toBeUndefined();
  await vi.waitFor(() => expect(lane.calls('session/cancel')).toHaveLength(1));
  // Honest refusals never authorize socket recycling: same socket, still attached.
  expect(lane.client.connected).toBe(true);
  expect(lane.sockets).toHaveLength(1);
  // The model-selector surface survives the guard refusals on the same connection.
  expect((await resumeRoomSession(lane.client, ROOM_SESSION)).configOptions).toEqual(CATALOG);
  expect((await setRoomModel(lane.client, ROOM_SESSION, 'next'))).toEqual(SWITCHED);
  expect(lane.sockets).toHaveLength(1);
});

it('refuses the model switch honestly without a hydrated catalog and no wire frame', async () => {
  const lane = await roomLane();
  const refusal = await setRoomModel(lane.client, ROOM_SESSION, 'next').then(() => null, (error: unknown) => error);
  expect(refusal).toBeInstanceOf(CodingAgentAcpUnavailableError);
  expect(refusal).toMatchObject({ capability: 'session/set_config_option' });
  expect((refusal as Error).message).toContain('no model configuration advertised');
  expect(lane.calls('session/set_config_option')).toHaveLength(0);
  expect(lane.calls('session/resume')).toHaveLength(0);
  expect(lane.client.connected).toBe(true);
});

it('reads the native-confirmed model from the session detail', async () => {
  const native: AcpSessionNativeConfig = { configOptions: CATALOG, modes: null };
  const get = vi.fn().mockResolvedValueOnce(detailRow(native))
    .mockResolvedValueOnce(detailRow(null))
    // No model-category option confirmed yet: native evidence exists, the model does not.
    .mockResolvedValueOnce(detailRow({ configOptions: [{ id: 'thought', category: 'thought_level', name: 'Thought', type: 'select', currentValue: 'high' }], modes: null }));
  const sessions = await roomPeer(get);
  expect(await getRoomModel(sessions, ROOM_SESSION)).toBe('first');
  expect(await getRoomModel(sessions, ROOM_SESSION)).toBeNull();
  expect(await getRoomModel(sessions, ROOM_SESSION)).toBeNull();
  expect(get).toHaveBeenCalledTimes(3);
  expect(get).toHaveBeenNthCalledWith(1, 'getSession', { sessionId: ROOM_SESSION });
});

it('reads the catalog through the Room command after the switch', async () => {
  const get = vi.fn().mockResolvedValueOnce(detailRow({ configOptions: SWITCHED, modes: null }));
  const sessions = await roomPeer(get);
  // The setter response the managed lane persisted: getRoomModel sees the switch.
  expect(await getRoomModel(sessions, ROOM_SESSION)).toBe('next');
});

it('names the agent leg on multi-agent children and refuses unknown legs', async () => {
  const native: AcpSessionNativeConfig = { configOptions: CATALOG, modes: null };
  // Every read of this two-leg child serves the same detail row.
  const get = vi.fn().mockResolvedValue(detailRow(native, AGENT_A, true));
  const sessions = await roomPeer(get);
  expect(await getRoomModel(sessions, ROOM_SESSION, AGENT_A)).toBe('first');
  expect(await getRoomModel(sessions, ROOM_SESSION, AGENT_B)).toBeNull();
  await expect(getRoomModel(sessions, ROOM_SESSION, 'not-a-leg')).rejects.toThrow(
    `No agent participant not-a-leg on session ${ROOM_SESSION}`);
  // An unnamed read of several legs is ambiguous, not guessed.
  await expect(getRoomModel(sessions, ROOM_SESSION)).rejects.toThrow('Name the agent');
  expect(get).toHaveBeenCalledTimes(4);
});

it('returns null for a child with no agent leg', async () => {
  const sessions = await roomPeer(vi.fn().mockResolvedValue({
    id: ROOM_SESSION, participants: [{ kind: 'user', participant_id: OWNER, internal_session_id: null, cursor_pos: 14 }] }));
  expect(await getRoomModel(sessions, ROOM_SESSION)).toBeNull();
});

const target = { sessionId: ROOM_SESSION, agentId: AGENT_A, internalSessionId: 'native-9f2e' };
function platform(multi = false, cwd: string | null = '/original') {
  const detail = detailRow({ configOptions: SWITCHED, modes: null }, AGENT_A, multi);
  const get = vi.fn(async (path: string, query?: { agent_id: string }) => path.endsWith('/setup')
    ? { session_id: ROOM_SESSION, agent_id: query?.agent_id, setup: cwd === null ? null : { cwd, mcpServers: [{ name: 'stored' }] } }
    : detail);
  return { detail, sessions: new SessionsAPI({ get }), get };
}

it('discovers grouped Room choices and verifies the exact managed leg on the borrowed client', async () => {
  const grouped = [{ ...CATALOG[0], options: [{ group: 'provider', name: 'Provider', options: CATALOG[0].options }] }];
  const lane = await roomLane({ agent: AGENT_B, reply: frame =>
    frame.method === 'session/resume' ? { configOptions: grouped } : undefined });
  const { sessions, get } = platform(true);
  const selector = await discoverSessionModel(lane.client, sessions, {
    sessionId: ROOM_SESSION, agentId: AGENT_B, internalSessionId: 'native-b1',
  });
  expect(selector.option).toEqual(grouped[0]);
  expect(selector.choices).toEqual(CATALOG[0].options);
  expect(get).toHaveBeenCalledWith(`/sessions/${ROOM_SESSION}/setup`, { agent_id: AGENT_B });
  expect(lane.calls('session/resume')[0].params).toEqual({ sessionId: ROOM_SESSION, cwd: '/original', mcpServers: [] });
  await expect(selector.set('unknown')).rejects.toThrow();
  expect((await selector.set('next')).currentValue).toBe('next');
  expect(lane.calls('session/set_config_option')[0].params).toEqual({ sessionId: ROOM_SESSION, configId: CATALOG[0].id, value: 'next' });
  expect(lane.frames.map(f => f.method)).toEqual(['initialize', 'session/resume', 'session/set_config_option']);
  expect(lane.sockets).toHaveLength(1);
  expect(lane.client.connected).toBe(true);
});

const modeWithModelId = { ...CATALOG[0], category: 'mode' };
const duplicateNext = [...CATALOG[0].options, { value: 'next', name: 'Another' }];

it('rejects a model ID shared with another category at discovery', async () => {
  const lane = await roomLane({ reply: () => ({ configOptions: [...CATALOG, modeWithModelId] }) });
  await expect(discoverSessionModel(lane.client, platform().sessions, target)).rejects.toThrow(/model/i);
  expect(lane.calls('session/set_config_option')).toHaveLength(0);
});

it.each([
  { options: duplicateNext, value: 'next' },
  { options: [
    { group: 'a', name: 'A', options: CATALOG[0].options },
    { group: 'b', name: 'B', options: duplicateNext.slice(2) },
  ], value: 'next' },
  { options: [...CATALOG[0].options, CATALOG[0].options[0]], value: 'first' },
])('rejects duplicate advertised values even after a unique update (case %#)', async ({ options, value }) => {
  const lane = await roomLane({ reply: (frame, notify) => {
    if (frame.method === 'session/resume') return { configOptions: [{ ...CATALOG[0], options }] };
    if (frame.method === 'session/list') notify(CATALOG);
  } });
  const selector = await discoverSessionModel(lane.client, platform().sessions, target);
  expect(() => selector.assertChoice(value)).toThrow(/choices/i);
  await lane.client.listSessions();
  await expect(selector.set(value)).rejects.toThrow(/choices/i);
  expect(lane.calls('session/set_config_option')).toHaveLength(0);
  await selector.set(value === 'next' ? 'first' : 'next');
  expect(lane.calls('session/set_config_option')).toHaveLength(value === 'next' ? 0 : 1);
});

it.each([
  { update: [...CATALOG, modeWithModelId] },
  { update: [{ ...CATALOG[0], options: duplicateNext }] },
])('refuses newly ambiguous choices during the binding check (case %#)', async ({ update }) => {
  const lane = await roomLane({ reply: (frame, notify) => {
    if (frame.method === 'session/list') notify(update);
  } });
  const { sessions } = platform();
  const selector = await discoverSessionModel(lane.client, sessions, target);
  const getSession = sessions.getSession.bind(sessions);
  vi.spyOn(sessions, 'getSession').mockImplementationOnce(async id => {
    await lane.client.listSessions();
    return getSession(id);
  });
  await expect(selector.set('next')).rejects.toThrow(/choices/i);
  expect(lane.calls('session/set_config_option')).toHaveLength(0);
});

it('sets a DM model immediately with exact paginated catalog recovery, never a connection default', async () => {
  let page = 0;
  const lane = await roomLane({ reply: frame => frame.method === 'session/list' && !page++
    ? { sessions: [{ sessionId: target.internalSessionId, cwd: '/wrong' }], nextCursor: 'more' } : undefined });
  const { sessions } = platform(false, null);
  expect((await setSessionModel(lane.client, sessions, { sessionId: ROOM_SESSION }, 'next')).currentValue).toBe('next');
  expect(lane.calls('session/list')).toHaveLength(2);
  expect(lane.calls('session/resume')[0].params).toEqual({ sessionId: ROOM_SESSION, cwd: '/room/child', mcpServers: [] });
});

it('refuses missing original cwd even with a default, stale REST model and live connection', async () => {
  const lane = await roomLane({ reply: () => ({ sessions: [] }) });
  await expect(setSessionModel(lane.client, platform(true, null).sessions, target, 'next')).rejects.toThrow('original session cwd');
  expect(lane.frames.map(f => f.method)).toEqual(['initialize', 'session/list']);
});

it('refuses ambiguous, mismatched, missing and changed bindings before a write', async () => {
  const { detail, sessions } = platform(true);
  const lane = await roomLane();
  for (const invalid of [{ sessionId: ROOM_SESSION }, { ...target, agentId: AGENT_B, internalSessionId: 'native-b1' },
    { ...target, sessionId: 'another' }, { ...target, internalSessionId: 'wrong' }]) {
    await expect(discoverSessionModel(lane.client, sessions, invalid)).rejects.toThrow();
  }
  detail.participants.push(detail.participants[0]);
  await expect(discoverSessionModel(lane.client, sessions, target)).rejects.toThrow();
  detail.participants.pop();
  expect(lane.frames.map(f => f.method)).toEqual(['initialize']);
  const selector = await discoverSessionModel(lane.client, sessions, target);
  detail.participants[0].internal_session_id = null;
  await expect(selector.set('next')).rejects.toThrow();
  expect(lane.calls('session/set_config_option')).toHaveLength(0);
});

it('prefers same-session notifications to stale or omitted resume replies and superseded acknowledgements', async () => {
  let resume = 0;
  const lane = await roomLane({ reply: (frame, notify) => {
    if (frame.method === 'session/resume') {
      if (++resume < 3) notify(CATALOG);
      notify(SWITCHED, 'sibling');
      return resume === 1 ? { configOptions: SWITCHED } : {};
    }
    notify(CATALOG);
    return { configOptions: SWITCHED };
  } });
  const { sessions } = platform();
  for (let i = 0; i < 2; i++) {
    const selector = await discoverSessionModel(lane.client, sessions, target);
    expect(selector.option.currentValue).toBe('first');
    await expect(selector.set('next')).rejects.toThrow(/confirm/i);
  }
  await expect(discoverSessionModel(lane.client, sessions, target)).rejects.toThrow(/model/i);
  expect(lane.calls('session/set_config_option')).toHaveLength(2);
});

it('retires the earlier selector when a pooled reattachment omits its catalog', async () => {
  let attached = false;
  const lane = await roomLane({ reply: frame => {
    if (frame.method === 'session/resume' && attached) return {};
    attached = true;
  } });
  const { sessions } = platform();
  const old = await discoverSessionModel(lane.client, sessions, target);
  await expect(discoverSessionModel(lane.client, sessions, target)).rejects.toThrow(/model/i);
  await expect(old.set('next')).rejects.toThrow();
  expect(lane.calls('session/set_config_option')).toHaveLength(0);
});

it('accepts a confirming notification over a stale response and rejects overlapping operations', async () => {
  const lane = await roomLane({ reply: (frame, notify) => {
    if (frame.method === 'session/set_config_option') {
      notify(SWITCHED);
      return { configOptions: CATALOG };
    }
  } });
  const { sessions } = platform();
  const selector = await discoverSessionModel(lane.client, sessions, target);
  expect((await selector.set('first')).currentValue).toBe('first');
  const pending = selector.set('next');
  await expect(selector.set('next')).rejects.toThrow(/progress/);
  expect((await pending).currentValue).toBe('next');
  await expect(selector.set('first')).rejects.toThrow();
  expect(lane.calls('session/set_config_option')).toHaveLength(1);
});

it.each([
  { setter: CATALOG, resume: SWITCHED, update: undefined, accepts: false },
  { setter: SWITCHED, resume: CATALOG, update: undefined, accepts: true },
  { setter: CATALOG, resume: CATALOG, update: SWITCHED, accepts: true },
  { setter: SWITCHED, resume: SWITCHED, update: [], accepts: false },
  { setter: [...SWITCHED, modeWithModelId], resume: SWITCHED, update: undefined, accepts: false },
  { setter: [{ ...SWITCHED[0], options: duplicateNext }], resume: SWITCHED, update: undefined, accepts: false },
  { setter: SWITCHED, resume: SWITCHED, update: [{ ...SWITCHED[0], options: CATALOG[0].options.slice(0, 1) }], accepts: false },
  { setter: SWITCHED, resume: SWITCHED, update: [{ ...SWITCHED[0], options: duplicateNext }], accepts: false },
])('attributes confirmation during the final binding read (case %#)', async ({ setter, resume, update, accepts }) => {
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  let wrote = false;
  const lane = await roomLane({ reply: (frame, notify) => {
    if (frame.method === 'session/resume' && !release) {
      return new Promise(resolve => {
        release = () => {
          notify(setter === CATALOG ? SWITCHED : CATALOG, 'sibling');
          if (update) notify(update);
          resolve({ configOptions: resume });
        };
        started();
      });
    }
    if (frame.method === 'session/set_config_option') {
      wrote = true;
      return { configOptions: setter };
    }
  } });
  const { sessions } = platform();
  const ordinary = lane.client.resumeSession(ROOM_SESSION, { cwd: '/original', mcpServers: [] });
  await pending;
  const selector = await discoverSessionModel(lane.client, sessions, target);
  const getSession = sessions.getSession.bind(sessions);
  vi.spyOn(sessions, 'getSession').mockImplementation(async id => {
    if (wrote) {
      release();
      await ordinary;
    }
    return getSession(id);
  });
  const result = selector.set('next');
  if (accepts) expect((await result).currentValue).toBe('next');
  else await expect(result).rejects.toThrow(/confirm/i);
  expect(lane.calls('session/set_config_option')).toHaveLength(1);
});

it('rejects binding drift during the setter and cancellation without retiring the borrowed client', async () => {
  const { sessions, detail } = platform();
  const lane = await roomLane({ reply: frame => {
    if (frame.method === 'session/set_config_option') detail.participants[0].internal_session_id = 'replacement';
  } });
  const controller = new AbortController();
  const selector = await discoverSessionModel(lane.client, sessions, { ...target, signal: controller.signal });
  controller.abort();
  await expect(selector.set('next')).rejects.toThrow();
  await expect(setSessionModel(lane.client, sessions, target, 'next')).rejects.toThrow(/bound/);
  expect(lane.calls('session/set_config_option')).toHaveLength(1);
  expect(lane.client.connected).toBe(true);
});

it('rejects a raw client before setup and refuses a binding changed during resume', async () => {
  const { sessions, detail } = platform();
  const raw = await roomLane({ direct: true });
  await expect(discoverSessionModel(raw.client, sessions, target)).rejects.toThrow(/managed/);
  expect(raw.frames.map(f => f.method)).toEqual(['initialize']);
  const lane = await roomLane({ reply: frame => {
    if (frame.method === 'session/resume') detail.participants[0].internal_session_id = 'replacement';
  } });
  await expect(discoverSessionModel(lane.client, sessions, target)).rejects.toThrow(/bound/);
  expect(lane.frames.map(f => f.method)).toEqual(['initialize', 'session/resume']);
});

it('rejects an empty superseding notification even if the resume reply has choices', async () => {
  const lane = await roomLane({ reply: (_frame, notify) => { notify([]); } });
  await expect(setSessionModel(lane.client, platform().sessions, target, 'next')).rejects.toThrow(/model/i);
  expect(lane.calls('session/set_config_option')).toHaveLength(0);
});

const connectionServers = [{ name: 'connection', command: '/connection', args: [], env: [] }];
const sessionServers = [{ name: 'session', command: '/session', args: ['--local'], env: [] }];
it.each([
  { source: 'connection', defaults: connectionServers, previous: undefined, room: true },
  { source: 'session override', defaults: connectionServers, previous: sessionServers, room: false },
  { source: 'explicit clear', defaults: connectionServers, previous: [], room: true },
  { source: 'host defaults', defaults: undefined, previous: undefined, room: false },
])('preserves $source MCP servers through model discovery and the next resume', async ({ defaults, previous, room }) => {
  const resolveSessionSetup = vi.fn(async () => null);
  const lane = await roomLane({ setupOptions: { mcpServers: defaults, resolveSessionSetup } });
  const { sessions, get } = platform(room);
  if (previous !== undefined) {
    await lane.client.resumeSession(ROOM_SESSION, { cwd: '/previous', mcpServers: previous });
  }
  if (room) await discoverSessionModel(lane.client, sessions, target);
  else await setSessionModel(lane.client, sessions, target, 'next');
  await lane.client.resumeSession(ROOM_SESSION);

  const expected = { sessionId: ROOM_SESSION, cwd: '/original', mcpServers: previous ?? defaults ?? [] };
  expect(lane.calls('session/resume').slice(-2).map(f => f.params)).toEqual([expected, expected]);
  expect(get.mock.calls.filter(([path]) => path.endsWith('/setup'))).toEqual([
    [`/sessions/${ROOM_SESSION}/setup`, { agent_id: AGENT_A }],
  ]);
  expect(resolveSessionSetup).not.toHaveBeenCalled();
  expect(lane.sockets).toHaveLength(1);
});
