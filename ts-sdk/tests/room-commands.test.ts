import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { HTTPClient } from '../src/http.js';
import { SessionsAPI } from '../src/sessions.js';
import f from '../../rs-sdk/tests/fixtures/session-operations.json';
import access from '../../rs-sdk/tests/fixtures/room-access.json';
import context from '../../rs-sdk/tests/fixtures/session-context.json';

const { room_id: roomId, session_id: sessionId } = access;
const [owner, agent] = access.participants;
const grantId = agent.room_grant_id;
const invitationId = f.room;
const messageId = f.session;
const R = { roomId }, S = { sessionId }, I = { invitationId };
const limits = { token_limit: null, agent_turn_limit: null };
const budgets = { ...limits, effective_token_limit: null, effective_agent_turn_limit: 3 };
const parent = { ...limits, id: roomId, title: null, purpose: '', style: '', rules: [], status: 'live',
  created_at: '2026-01-01T00:00:00Z' };
const message = { session_id: sessionId, message_id: messageId, body: 'hello', seq: 7, fanout: {},
  sender_kind: 'user', sender_id: owner.id, sender_name: owner.name, epoch_id: 'epoch', created_at: parent.created_at };
const servers: WebSocketServer[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) {
    server.clients.forEach(client => client.terminate());
    server.close();
  }
});

type Frame = { type: string; requestId: string; op: string; body?: Record<string, unknown> };
function result({ requestId, op }: Frame, data: unknown, status = 200) {
  return JSON.stringify({ type: 'roomResult', requestId, op, status, data });
}

async function fixture(respond: (ws: WebSocket, frame: Frame) => void, version: unknown = 1, observe = false) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  const fetch = vi.fn().mockRejectedValue(new Error('unexpected HTTP'));
  vi.stubGlobal('fetch', fetch);
  const http = new HTTPClient('http://127.0.0.1/agents', 'fixture');
  const api = new SessionsAPI(http, `ws://127.0.0.1:${address.port}/ws`);
  const frames: Frame[] = [];
  const connections = vi.fn();
  server.on('connection', (ws, req) => {
    connections();
    const url = new URL(req.url ?? '', 'http://localhost');
    expect(url.pathname).toBe('/ws');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      token: 'fixture', mode: 'observe', ...(!observe && { roomCommands: '1' }),
    });
    ws.send(JSON.stringify({ type: 'ready', ...(!observe && { roomCommands: version }) }));
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw));
      frames.push(frame);
      respond(ws, frame);
    });
  });
  return { api, fetch, frames, connections };
}

it('uses authenticated commands for every Room operation, preserving exact scopes and receipts', async () => {
  let reply: { data: unknown; status: number };
  const { api, fetch, frames, connections } = await fixture((ws, frame) => {
    ws.send(result(frame, reply.data, reply.status));
  });
  async function check(op: string, fields: object, data: unknown, run: () => Promise<unknown>, status = 200) {
    reply = { data, status };
    await run();
    expect(frames.splice(0)).toEqual([{ type: 'roomCommand', requestId: expect.stringMatching(/.+/), op, ...fields }]);
  }
  const query = { cursor: f.agent };
  const page = { items: [], next_cursor: null };
  const child = { id: sessionId, room_id: roomId, ...limits, title: null };
  const create = { title: null, agents: [agent.id], ...limits };
  await check('me', {}, { user_id: owner.id }, () => api.getRoomIdentity());
  await check('listRooms', { query }, page, () => api.listRooms(query.cursor));
  await check('createRoom', { body: { ...create, purpose: '', style: '', rules: [] } },
    { ...parent, session_id: sessionId }, () => api.createRoom(create.agents), 201);
  await check('getRoom', R, parent, () => api.getRoom(roomId));
  await check('updateRoom', { ...R, body: { token_limit: 0 } }, updated, () => api.updateRoom(roomId, { tokenLimit: 0 }));
  await check('listRoomSessions', { ...R, query }, page, () => api.listRoomSessions(roomId, query.cursor));
  await check('createRoomSession', { ...R, body: create }, joined, () => api.createRoomSession(roomId, create.agents), 201);
  await check('getRoomSession', S, { ...child, session_id: sessionId, kind: 'room', status: 'live', agents: [],
    rules: [], purpose: '', style: '', setup_revision: 1, agent_turn_limit: 3, configured_token_limit: null,
    configured_agent_turn_limit: null }, () => api.getRoomSession(sessionId));
  await check('getSession', S, child, () => api.getRoomSessionDetail(sessionId));
  await check('renameSession', { ...S, body: { title: null } }, child, () => api.renameRoomSession(sessionId, null));
  await check('getSessionBudgets', S, budgets, () => api.getSessionBudgets(sessionId, true));
  await check('updateSessionBudgets', { ...S, body: limits }, budgets, () => api.updateSessionBudgets(sessionId, limits, true));
  await check('getRoomParticipants', S, context.roster, () => api.getRoomParticipants(sessionId));
  await check('listRoomSessionParticipants', S, access, () => api.listRoomSessionParticipants(sessionId));
  await check('listRoomParticipants', R, { ...access, session_id: null, participants: [
    { ...owner, access: 'room', can_post: false }] }, () => api.listRoomParticipants(roomId));
  const user = { user_id: owner.id };
  await check('enrollRoomMember', { ...R, body: user }, { room_id: roomId, member_grant_id: owner.room_grant_id,
    subject_id: owner.id, email_sent: false }, () => api.enrollRoomMember(roomId, user));
  await check('addRoomParticipant', { ...S, body: { ...user, member_grant_id: owner.room_grant_id } },
    { id: sessionId, room_id: roomId, title: null, has_access: false },
    () => api.addParticipant(sessionId, owner.id, owner.room_grant_id));
  await check('addRoomAgent', { ...S, body: { agent_id: agent.id } },
    { session_id: sessionId, agent_id: agent.id, member_grant_id: grantId, grant_id: agent.session_grant_id },
    () => api.addRoomAgent(sessionId, agent.id));
  const target = { ...user, session_ids: [sessionId] };
  const pending = { invitation_id: invitationId, room_id: roomId, session_ids: [sessionId], status: 'pending',
    created_at: parent.created_at, expires_at: '2026-01-08T00:00:00Z', email_sent: false, email_status: 'unavailable' };
  const inbox = { invitations: [pending] };
  await check('inviteRoomMember', { ...R, body: target }, pending, () => api.inviteRoomMember(roomId, target));
  await check('listRoomInvitations', R, inbox, () => api.listRoomInvitations(roomId));
  await check('listMyRoomInvitations', {}, inbox, () => api.listMyRoomInvitations());
  await check('getRoomInvitation', I, pending, () => api.getRoomInvitation(invitationId));
  await check('acceptRoomInvitation', I, { ...pending, status: 'accepted', member_grant_id: owner.room_grant_id,
    session_grants: [{ session_id: sessionId, grant_id: f.agent }] }, () => api.acceptRoomInvitation(invitationId));
  await check('declineRoomInvitation', I, { ...pending, status: 'declined' }, () => api.declineRoomInvitation(invitationId));
  await check('cancelRoomInvitation', { ...R, ...I }, { ...pending, status: 'cancelled' }, () => api.cancelRoomInvitation(roomId, invitationId));
  await check('resendRoomInvitation', { ...R, ...I }, pending, () => api.resendRoomInvitation(roomId, invitationId));
  for (const [resource, name, scope, id] of [['rooms', 'Room', R, roomId], ['sessions', 'Session', S, sessionId]] as const) {
    const isChild = resource === 'sessions';
    const body = { subject_type: 'agent' as const, subject_id: agent.id, member_grant_id: isChild ? grantId : null };
    const grant = { ...body, id: f.agent, room_id: isChild ? null : roomId, session_id: isChild ? sessionId : null,
      revoked_at: null, role: 'member' };
    await check(`list${name}Grants`, { ...scope, query }, [grant], () => api.listGrants(resource, id, query.cursor, isChild));
    await check(`issue${name}Member`, { ...scope, grantId: f.agent, body }, grant, () => api.issueMember(resource, id, f.agent, body, isChild));
    await check(`revoke${name}Member`, { ...scope, grantId: f.agent }, { ...revoked, ...grant, revoked_at: parent.created_at },
      () => api.revokeMember(resource, id, f.agent, isChild));
  }
  const history = { cursor: 'older', limit: 19 };
  await check('getMessages', { ...S, query: history }, { ...page, has_more: false }, () => api.getRoomMessages(sessionId, history));
  await check('getRoomEvents', S, f.events, () => api.getRoomEvents(sessionId));
  const goal = { sessionId, goal: null, goalActive: false, private: false, stale: false, canEdit: true };
  await check('getSessionGoal', S, goal, () => api.getRoomGoal(sessionId));
  await check('setSessionGoal', { ...S, body: { goal: null, goal_active: false } }, goal, () => api.setRoomGoal(sessionId, null));
  await check('setRoomPermission', { ...S, body: { agent_id: agent.id, native_session_id: 'leg', mode: 'ask',
    expected_revision: 2, grant_id: grantId } }, permission, () => api.setRoomPermission(sessionId, agent.id, 'leg',
    { revision: 2, grantId, mode: 'auto' }, 'ask'));
  await check('createRoomMessage', { ...S, body: { body: 'hello', message_id: messageId } }, message,
    () => api.createRoomMessage(sessionId, 'hello', { messageId }), 201);
  const reaction = { message_id: messageId, meta: { reactions: {}, reactionSupport: 'supported',
    reactionsComplete: true, reactionUpdatedAt: '2026-01-01T00:00:00.000000Z' } };
  const emoji = '👍';
  await check('addRoomReaction', { ...S, messageId, body: { emoji } }, reaction, () => api.addRoomReaction(sessionId, messageId, emoji));
  await check('removeRoomReaction', { ...S, messageId, query: { emoji } }, reaction, () => api.removeRoomReaction(sessionId, messageId, emoji));
  await check('deleteSession', S, { id: sessionId, room_id: roomId, status: 'deleted', deleted_at: parent.created_at },
    () => api.deleteSession(sessionId, true));
  await check('deleteRoom', R, { ...parent, status: 'deleted' }, () => api.deleteRoom(roomId));
  expect(connections).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

const updated = { ...parent, viewer_role: 'owner', prompt: '', prompt_conflict: false, token_limit: 0 };
const joined = { id: sessionId, room_id: roomId, has_access: true, title: null, ...limits };
const revoked = { id: grantId, room_id: roomId, session_id: null, revoked_at: parent.created_at,
  subject_type: 'agent', subject_id: agent.id, role: 'member', created_at: parent.created_at,
  created_by_type: 'user', created_by_id: owner.id, revoked_by_type: 'user', revoked_by_id: owner.id,
  member_grant_id: null, issued_under_room_grant_id: null, revoked_under_room_grant_id: null,
  removed_with_member_grant_id: null };
const saved = { mode: 'ask', grant_id: grantId, revision: 3 };
const leg = { kind: 'agent', participant_id: agent.id, internal_session_id: 'leg', room_permission: saved };
const permission = { id: sessionId, mode: null, participants: [leg] };

it('compares the dispatched patch and leg even after caller mutation, accepting no-op permission revisions', async () => {
  const { api, fetch, frames } = await fixture((ws, frame) => {
    const data = frame.op === 'updateRoom' ? { ...updated, title: 'Edited', rules: ['one'] }
      : { ...permission, participants: [{ ...leg, participant_id: f.agent, internal_session_id: 'other' }, leg] };
    ws.send(result(frame, data));
  });
  const patch = { title: ' Edited ', rules: ['one'], purpose: null };
  const update = api.updateRoomParent(roomId.replaceAll('-', ''), patch);
  patch.rules.push('two');
  patch.title = 'other';
  await expect(update).resolves.toMatchObject({ title: 'Edited', rules: ['one'], purpose: '' });
  const expected = { grantId, mode: 'ask' as const, revision: 3 };
  const change = api.setRoomPermission(sessionId, agent.id, 'leg', expected, 'ask');
  expected.revision++;
  expected.grantId = f.agent;
  await expect(change).resolves.toMatchObject({ id: sessionId });
  expect(frames).toHaveLength(2);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['updateRoom', (api: SessionsAPI) => api.updateRoom(roomId, { tokenLimit: 0 }), [
    { ...updated, id: f.room }, {}, { ...updated, status: 'deleted' }, { ...updated, viewer_role: 'member' },
    { ...updated, token_limit: null }, { ...updated, created_at: 'yesterday' }, { ...updated, rules: undefined },
    { ...updated, title: 2 }, { ...updated, prompt_conflict: null }, { ...updated, agent_turn_limit: false },
  ]],
  ['createRoomSession', (api: SessionsAPI) => api.createRoomSession(roomId, []), [
    { ...joined, room_id: f.room }, {}, { ...joined, id: roomId }, { ...joined, id: 'bad' },
    { ...joined, has_access: false }, { ...joined, has_access: undefined }, { ...joined, title: 1 },
    { ...joined, token_limit: 1 },
  ]],
  ['revokeRoomMember', (api: SessionsAPI) => api.revokeMember('rooms', roomId, grantId), [
    { ...revoked, id: f.room }, {}, { ...revoked, room_id: f.room }, { ...revoked, session_id: sessionId },
    { ...revoked, revoked_at: 'bad' }, { ...revoked, revoked_at: null }, { ...revoked, role: 'owner' },
  ]],
  ['revokeSessionMember', (api: SessionsAPI) => api.revokeMember('sessions', sessionId, grantId, true), [
    revoked, { ...revoked, room_id: null, session_id: f.session }, { ...revoked, room_id: null, session_id: sessionId, revoked_at: '' },
  ]],
  ['setRoomPermission', (api: SessionsAPI) => api.setRoomPermission(sessionId, agent.id, 'leg',
    { revision: 2, grantId, mode: 'auto' }, 'ask'), [
    { ...permission, id: f.room }, {}, { ...permission, mode: 'ask' }, { ...permission, participants: [] },
    { ...permission, participants: [leg, leg] },
    ...[{ kind: 'user' }, { participant_id: f.agent }, { internal_session_id: 'other' }, { room_permission: null },
      ...[{ grant_id: f.room }, { mode: 'auto' }, { revision: 2 }, { revision: 4 }].map(patch =>
        ({ room_permission: { ...saved, ...patch } }))].map(patch => ({ ...permission, participants: [{ ...leg, ...patch }] })),
  ]],
] as const)('rejects unrelated or malformed %s receipts without replay', async (op, run, invalid) => {
  const { api, fetch, frames } = await fixture((ws, frame) => {
    ws.send(result(frame, invalid[frames.length - 1], op === 'createRoomSession' ? 201 : 200));
  });
  for (const _receipt of invalid) await expect(run(api)).rejects.toThrow(/unknown/i);
  expect(frames.map(frame => frame.op)).toEqual(invalid.map(() => op));
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps authenticated DM budgets and session grants on HTTP', async () => {
  const { api, connections, fetch } = await fixture(ws => ws.close());
  fetch.mockImplementation(async (url: string) => Response.json(url.endsWith('/budgets') ? budgets : []));
  expect(await api.getSessionBudgets(sessionId)).toEqual(budgets);
  expect(await api.updateSessionBudgets(sessionId, limits)).toEqual(budgets);
  expect(await api.listGrants('sessions', sessionId)).toEqual([]);
  expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(['GET', 'PATCH', 'GET']);
  expect(connections).not.toHaveBeenCalled();
});

it('isolates malformed, stale and unrelated frames while multiplexing calls', async () => {
  const { api, frames, connections, fetch } = await fixture((ws, frame) => {
    if (frames.length !== 2) return;
    ws.send('bad json');
    ws.send('{"type":"unknown"}');
    ws.send(result({ ...frame, requestId: 'stale' }, {}));
    ws.send(result(frame, f.events));
    ws.send(result({ ...frames[0], op: 'deleteRoom' }, {}));
  });
  const [rooms, events] = await Promise.allSettled([api.listRooms(), api.getRoomEvents(sessionId)]);
  expect(frames[0].requestId).not.toBe(frames[1].requestId);
  expect(rooms).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('unknown') } });
  expect(events).toEqual({ status: 'fulfilled', value: f.events });
  expect(connections).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([null, true, '1', 2])('refuses unsupported negotiation %j without sending', async version => {
  const { api, frames, fetch } = await fixture(ws => ws.close(), version);
  await expect(api.createRoom()).rejects.toThrow('does not support');
  expect(frames).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it('preserves Node upgrade denial without making an HTTP request or retrying', async () => {
  const verifyClient = vi.fn((_info: unknown, done: (allowed: boolean, status: number) => void) => done(false, 403));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient });
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const api = new SessionsAPI(new HTTPClient('http://127.0.0.1/agents', 'fixture'), `ws://127.0.0.1:${address.port}/ws`);
  await expect(api.listRooms()).rejects.toMatchObject({ name: 'APIError', statusCode: 403 });
  expect(verifyClient).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects malformed or mismatched successes on the negotiated channel', async () => {
  const replies: unknown[] = [
    undefined, null, [{ ...f.events[0], seq: false }], ...f.invalidEvents,
    { ...parent, id: sessionId, status: 'deleted' },
    { ...parent, status: 'live' },
    { ...access, session_id: f.session },
    { ...context.roster, participants: null },
    { id: sessionId, room_id: sessionId, status: 'deleted', deleted_at: parent.created_at },
    { ...message, session_id: f.session },
    { ...message, message_id: null },
    { ...message, seq: null },
    { items: [{ ...row, session_id: f.session }], has_more: false },
    { id: f.session },
    { id: f.session },
    { id: f.session, session_id: f.session, room_id: roomId },
    { message_id: f.agent, meta: { reactions: {}, reactionSupport: 'supported', reactionsComplete: true } },
  ];
  const { api, fetch, connections } = await fixture((ws, frame) => {
    ws.send(result(frame, replies.shift(), frame.op === 'createRoomMessage' ? 201 : 200));
  });
  for (let i = 0; i < 3 + f.invalidEvents.length; ++i) await expect(api.getRoomEvents(sessionId)).rejects.toThrow();
  for (let i = 0; i < 2; ++i) await expect(api.deleteRoom(roomId)).rejects.toThrow('receipt');
  await expect(api.listRoomSessionParticipants(sessionId)).rejects.toThrow('scope');
  await expect(api.getRoomParticipants(sessionId)).rejects.toThrow('participants');
  await expect(api.deleteSession(sessionId, true)).rejects.toThrow('receipt');
  for (let i = 0; i < 3; ++i) await expect(api.createRoomMessage(sessionId, 'hello', { messageId })).rejects.toThrow(/unknown/i);
  await expect(api.getRoomMessages(sessionId)).rejects.toThrow('session');
  await expect(api.getRoomSessionDetail(sessionId)).rejects.toThrow('detail');
  await expect(api.renameRoomSession(sessionId, null)).rejects.toThrow('receipt');
  await expect(api.addParticipant(sessionId, owner.id)).rejects.toThrow('receipt');
  await expect(api.addRoomReaction(sessionId, messageId, '👍')).rejects.toThrow('reaction');
  expect(replies).toEqual([]);
  expect(connections).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['addParticipant', 'addParticipantByEmail', 'createRoom', 'createRoomSession', 'deleteRoom'] as const)(
  'sends %s once on receipt loss', async operation => {
    const { api, frames, fetch } = await fixture(ws => ws.close());
    const call = {
      addParticipant: () => api.addParticipant(sessionId, owner.id),
      addParticipantByEmail: () => api.addParticipantByEmail(sessionId, 'a@example.test'),
      createRoom: () => api.createRoom(),
      createRoomSession: () => api.createRoomSession(roomId, [agent.id]),
      deleteRoom: () => api.deleteRoom(roomId),
    };
    await expect(call[operation]()).rejects.toThrow(/unknown/i);
    expect(frames).toHaveLength(1);
    expect(frames[0].op).toBe(operation.startsWith('addParticipant') ? 'addRoomParticipant' : operation);
    expect(fetch).not.toHaveBeenCalled();
  });

it.each([401, 403, 404, 409, 422, 503])('preserves refusal or uncertain status %i and structured detail', async status => {
  const data = { detail: status === 422 ? [{ msg: 'bad input' }] : 'unavailable' };
  const { api, frames, fetch } = await fixture((ws, frame) => ws.send(result(frame, data, status)));
  await expect(api.acceptRoomInvitation(invitationId)).rejects.toMatchObject({
    name: 'APIError', statusCode: status, detail: status === 422 ? JSON.stringify(data.detail) : data.detail,
    responseText: JSON.stringify(data),
  });
  expect(frames).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([200, 307, 600, '201'])('rejects invalid creation status %j', async status => {
  const { api, fetch } = await fixture((ws, frame) => ws.send(result(frame, message, status as number)));
  await expect(api.createRoomMessage(sessionId, 'hello', { messageId })).rejects.toThrow(/unknown/i);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([messageId, f.agent])('checks delayed receipt %s against the original UUID and content', async returned => {
  const { api, frames, fetch } = await fixture((ws, frame) => ws.send(result(frame, { ...message, message_id: returned }, 201)));
  const options = { messageId, mentions: [agent.id] };
  const pending = api.createRoomMessage(sessionId, 'hello', options);
  options.messageId = f.agent;
  options.mentions.length = 0;
  if (returned === messageId) await expect(pending).resolves.toMatchObject({ messageId });
  else await expect(pending).rejects.toThrow(/unknown/i);
  expect(frames[0].body).toEqual({ message_id: messageId, body: 'hello', mentions: [agent.id] });
  expect(fetch).not.toHaveBeenCalled();
});

it('never replays a lost mutation, generates a UUID and only retries explicitly', async () => {
  const { api, frames, fetch, connections } = await fixture((ws, frame) => {
    if (frames.length === 1) return ws.close();
    ws.send(result(frame, { ...message, message_id: frame.body?.message_id }, 201));
  });
  await expect(api.createRoomMessage(sessionId, 'hello', { messageId: '' })).rejects.toThrow('UUID');
  await expect(api.createRoomMessage(sessionId, 'hello')).rejects.toThrow(/unknown/i);
  expect(frames).toHaveLength(1);
  const id = frames[0].body?.message_id as string;
  expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  await expect(api.createRoomMessage(sessionId, 'hello', { messageId: id })).resolves.toMatchObject({ messageId: id });
  expect(frames[1].body).toEqual(frames[0].body);
  expect(connections).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['negotiating', 'ready'])('discards unsent writes on a %s channel', async state => {
  const { api, frames, connections } = await fixture((ws, frame) => {
    if (frame.op === 'getRoomEvents') ws.send(result(frame, []));
  });
  if (state === 'ready') await api.getRoomEvents(sessionId);
  const write = api.createRoomMessage(sessionId, 'hello', { messageId });
  api.closeRoomCommands();
  await expect(write).rejects.toThrow(/not sent/i);
  await expect(api.deleteRoom(roomId)).rejects.toThrow(/not sent/i);
  await vi.waitFor(() => expect(servers[0].clients.size).toBe(0));
  expect(connections).toHaveBeenCalledTimes(1);
  expect(frames.map(frame => frame.op)).toEqual(state === 'ready' ? ['getRoomEvents'] : []);
});

it('keeps a transmitted write uncertain when the client closes before its receipt', async () => {
  const { api, frames, connections } = await fixture(() => api.closeRoomCommands());
  await expect(api.createRoomMessage(sessionId, 'hello', { messageId })).rejects.toThrow(/unknown/i);
  expect(frames.map(frame => frame.op)).toEqual(['createRoomMessage']);
  expect(connections).toHaveBeenCalledTimes(1);
});

it('retires aborted and timed-out calls without accepting late replies or replaying writes', async () => {
  const controller = new AbortController();
  const { api, frames, fetch } = await fixture((ws, frame) => {
    if (frame.op === 'getMessages') controller.abort();
    else if (frame.op === 'deleteRoom') vi.advanceTimersByTime(30_001);
    ws.send(result(frame, []));
  });
  await expect(api.getRoomMessages(sessionId, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await expect(api.deleteRoom(roomId)).rejects.toThrow(/timed out.*unknown/);
  vi.useRealTimers();
  expect(await api.getRoomEvents(sessionId)).toEqual([]);
  expect(frames.map(x => x.op)).toEqual(['getMessages', 'deleteRoom', 'getRoomEvents']);
  expect(fetch).not.toHaveBeenCalled();
});

const row = { seq: 9, session_id: sessionId, role: 'assistant', acp: { type: 'room_message' } };
const turn = { kind: 'turn', seq: 10, agentId: f.agent, createdAt: parent.created_at, messageSeq: 9 };
const admission = { ...f.events[2], phase: null, created_at: parent.created_at };
const completion = { ...f.events[4], seq: 10, attempt_id: admission.attempt_id, agent_id: f.agent, created_at: turn.createdAt };
const events = [admission, completion];

async function observe(deliveries: object[], ack: object = { roomSync: 1, roomRecentActivity: true }, exact = false) {
  const stop = new AbortController();
  const { api, frames } = await fixture((ws, frame) => {
    if (frame.type !== 'sessionSubscribe') return;
    const send = (payload: object) => ws.send(JSON.stringify({ sessionId, requestId: frame.requestId, ...payload }));
    send({ type: 'sessionSubscribed', ...ack });
    deliveries.forEach(send);
    send({ type: 'sessionSnapshot', fingerprint: null });
  }, 1, true);
  const messages = vi.fn(), activity = vi.fn(), roster = vi.fn(), sync = vi.fn();
  const changes = vi.fn(), reactions = vi.fn();
  await api.subscribe(sessionId, messages, {
    ...(exact && { onRoomSessionChanged: changes, onRoomReaction: reactions }),
    signal: stop.signal, onRoomSync: sync, onRoomRecentActivity: activity, onRoomRosterChanged: roster,
    onSessionActivity: () => stop.abort(),
  });
  expect(frames[0]).toMatchObject({ sessionId, roomSync: 1, roomRecentActivity: true });
  if (exact) expect(frames[0]).toHaveProperty('roomChanges', 1);
  else expect(frames[0]).not.toHaveProperty('roomChanges');
  return { changes, reactions, messages, activity, roster, states: sync.mock.calls.flat(), turns: activity.mock.calls.flat().filter(Boolean) };
}

it('orders exact Room changes and reactions with speech only on an echoed registration', async () => {
  const meta = { reactions: {}, reactionSupport: 'supported', reactionsComplete: true, reactionUpdatedAt: '2026-01-01T00:00:00.000001Z' };
  const change = { type: 'roomSessionChanged', streamSeq: 1, change: 'permission' };
  const tick = { type: 'roomReaction', streamSeq: 2, messageId, seq: 4, meta };
  const deliveries = [{ ...change, requestId: 'stale' }, change, tick, tick,
    { type: 'sessionMessage', streamSeq: 3, message: row, previousMessageSeq: 5 }];
  const exact = await observe(deliveries, { roomSync: 1, roomChanges: 1 }, true);
  expect(exact.changes.mock.calls).toEqual([['permission']]);
  expect(exact.reactions.mock.calls).toEqual([[{ type: 'roomReaction', session_id: sessionId, message_id: messageId, seq: 4, meta }]]);
  expect(exact.states).toEqual(['ready', 'disconnected']);
  expect(exact.messages).toHaveBeenCalledOnce();
  const legacy = await observe([change, tick], { roomSync: 1, roomChanges: true });
  expect(legacy.changes).not.toHaveBeenCalled();
  expect(legacy.reactions).not.toHaveBeenCalled();
});

it.each([
  { roomSync: 1 }, { roomSync: 1, roomChanges: true }, { roomSync: 1, roomChanges: 2 },
  { roomChanges: 1 }, { roomChanges: 1, roomSync: true }, { roomChanges: 1, roomSync: '1' },
])('rejects an incomplete exact child ACK before reporting ready: %j', async ack => {
  const stop = new AbortController();
  const { api, connections, fetch } = await fixture((ws, frame) => {
    if (frame.type !== 'sessionSubscribe') return;
    expect(frame).toMatchObject({ roomSync: 1, roomChanges: 1 });
    ws.send(JSON.stringify({ type: 'sessionSubscribed', requestId: frame.requestId, sessionId, ...ack }));
  }, 1, true);
  const onReady = vi.fn(() => stop.abort()), onRoomSync = vi.fn();
  await expect(api.subscribe(sessionId, vi.fn(), {
    signal: stop.signal, onReady, onRoomSync, onRoomReaction: vi.fn(),
  })).rejects.toThrow('roomSync:1 and roomChanges:1');
  expect(onReady).not.toHaveBeenCalled();
  expect(onRoomSync).not.toHaveBeenCalled();
  expect(connections).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it('shares ordinals across messages and turn evidence for the exact registration', async () => {
  const { messages, roster, states, turns } = await observe([
    { type: 'roomRosterChanged', requestId: 'stale' }, { type: 'roomRosterChanged' },
    { type: 'roomSyncGap', reason: 'revoked', sessionId: f.session },
    { type: 'sessionMessage', streamSeq: 1, requestId: 'stale', message: row },
    { type: 'roomRecentActivity', streamSeq: 1, event: turn, events },
    { type: 'sessionMessage', streamSeq: 2, message: row, previousMessageSeq: 5 },
    { type: 'sessionMessage', streamSeq: 2, message: row, previousMessageSeq: 5 },
    { type: 'sessionMessage', streamSeq: 4, message: { ...row, seq: 1 }, previousMessageSeq: null },
    { type: 'roomSyncGap', reason: 'incomplete' },
  ]);
  expect(states).toEqual(['ready', 'incomplete', 'incomplete', 'disconnected']);
  expect(roster).toHaveBeenCalledOnce();
  expect(turns).toEqual([{ ...turn, events }]);
  expect(messages.mock.calls.flat()).toMatchObject([{ previousMessageSeq: 5 }, { previousMessageSeq: null }]);
});

it('signals incomplete for missing or corrupt negotiated evidence and continues on that socket', async () => {
  const bad = [
    { type: 'sessionMessage', message: row },
    { type: 'sessionMessage', message: row, previousMessageSeq: row.seq },
    { type: 'sessionMessage', message: { ...row, session_id: f.session }, previousMessageSeq: null },
    { type: 'roomRecentActivity', event: turn },
    { type: 'roomRecentActivity', event: turn, events: [completion, admission] },
    { type: 'roomRecentActivity', event: turn, events: [admission, { ...completion, agent_id: owner.id }] },
    { type: 'roomRecentActivity', event: turn, events: [admission, { ...completion, seq: 11 }] },
    { type: 'roomRecentActivity', event: turn, events: [admission, { ...completion, attempt_id: 'other' }] },
    { type: 'roomRecentActivity', event: { ...turn, messageSeq: undefined }, events },
  ];
  const silent = { ...turn, messageSeq: null };
  const { states, turns, messages } = await observe([
    ...bad.map((frame, i) => ({ ...frame, streamSeq: i + 1 })),
    { type: 'roomRecentActivity', event: silent, events, streamSeq: bad.length + 1 },
  ]);
  expect(states).toEqual(['ready', ...bad.map(() => 'incomplete'), 'disconnected']);
  expect(messages).not.toHaveBeenCalled();
  expect(turns).toEqual([{ ...silent, events }]);
});

it('keeps legacy chat and activity intact without negotiating incremental delivery', async () => {
  const legacy = { kind: 'turn', seq: 10, agentId: f.agent, createdAt: turn.createdAt };
  const { messages, roster, states, turns } = await observe([
    { type: 'roomRosterChanged' }, { type: 'roomSyncGap', reason: 'revoked' },
    { type: 'sessionMessage', message: row }, { type: 'roomRecentActivity', event: legacy },
  ], { roomRecentActivity: true });
  expect(states).toEqual(['legacy']);
  expect(roster).not.toHaveBeenCalled();
  expect(messages.mock.calls[0][0]).not.toHaveProperty('previousMessageSeq');
  expect(turns).toEqual([legacy]);
});

it('requires separate recent activity ACK and detects missing ordinal or registration', async () => {
  const { messages, turns, states } = await observe([
    { type: 'roomRecentActivity', streamSeq: 1, event: turn, events },
    { type: 'sessionMessage', message: row, previousMessageSeq: 4 },
    { type: 'sessionMessage', requestId: null, streamSeq: 1, message: row, previousMessageSeq: 4 },
    { type: 'sessionMessage', streamSeq: 1, message: row, previousMessageSeq: 4 },
  ], { roomSync: 1 });
  expect(messages).toHaveBeenCalledOnce();
  expect(turns).toEqual([]);
  expect(states).toEqual(['ready', 'incomplete', 'incomplete', 'disconnected']);
});

it('clears activity on exact revocation and suppresses subsequent protected frames', async () => {
  const stop = new AbortController();
  const { api } = await fixture((ws, frame) => {
    if (frame.type !== 'sessionSubscribe') return;
    const send = (payload: object) => ws.send(JSON.stringify({ sessionId, requestId: frame.requestId, ...payload }));
    send({ type: 'sessionSubscribed', roomSync: 1, roomRecentActivity: true });
    send({ type: 'roomSyncGap', reason: 'revoked' });
    send({ type: 'sessionMessage', streamSeq: 1, previousMessageSeq: null, message: row });
    ws.close(4403);
  }, 1, true);
  const sync = vi.fn(), messages = vi.fn(), activity = vi.fn();
  await expect(api.subscribe(sessionId, messages, { signal: stop.signal, onRoomSync: sync, onRoomRecentActivity: activity }))
    .rejects.toThrow('4403');
  expect(sync.mock.calls.flat()).toEqual(['ready', 'revoked']);
  expect(messages).not.toHaveBeenCalled();
  expect(activity).toHaveBeenCalledWith(null);
});
