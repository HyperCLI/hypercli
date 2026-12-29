import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { HTTPClient, SessionsAPI, type HyperCLI, type RoomMessage, type RoomParent } from '@hypercli.com/sdk';
import * as rooms from '../src/commands/rooms.js';
import * as agents from '../src/commands/agents.js';
import reactionFixture from '../../ts-sdk/tests/fixtures/session-reactions.json';
import { UsageError } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';
import { GROUPS, findGroup } from '../src/registry.js';
import { renderRootHelp } from '../src/core/help.js';
import { roster } from '../../rs-sdk/tests/fixtures/session-context.json';

let stdout: string;
let stderr: string;
beforeEach(() => {
  stdout = ''; stderr = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((value) => { stdout += String(value); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((value) => { stderr += String(value); return true; });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const SESSION_ID = '2f5d8a10-97c3-4a1e-8b4d-9a2f6c0e7d31';
const AGENT_A = '3f6c9a20-1b4d-4e5f-8a7c-2d0e9f1b3a45';
const AGENT_B = '8d1f2b34-56a7-48b9-9c01-d23e4f5a6b7c';
const OWNER_ID = '81c2f4e6-7a8b-49c0-b1d2-3e4f5a6b7c8d';
/** What `hyper agents create` prints: the id trimmed to 12 characters. */
const SHORT_A = AGENT_A.slice(0, 12);
const SHORT_B = AGENT_B.slice(0, 12);

const PARENT_ID = '44444444-4444-4444-8444-444444444444';
const PARENT_MEMBER_PERIOD = '55555555-5555-4555-8555-555555555555';
const CHILD_GRANT_PERIOD = '66666666-6666-4666-8666-666666666666';
const parent: RoomParent = {
  id: PARENT_ID, title: 'Build triage', purpose: 'Investigate CI failures.',
  style: 'Concise technical discussion.', rules: ['Respond with new information only.'],
  token_limit: null, agent_turn_limit: 25, status: 'live', created_at: '2026-11-12T10:00:00Z',
};

const roomMessage: RoomMessage = {
  sessionId: SESSION_ID, messageId: 'msg-1', seq: 7, epochId: 'epoch-1',
  senderId: OWNER_ID, senderKind: 'user', senderName: 'Dmitry',
  body: 'Can you look at the build failure?', replyTo: null,
  createdAt: '2026-11-12T10:05:00Z', fanout: { [AGENT_A]: true, [AGENT_B]: false },
};

const AGENT_RECORDS = [
  { id: AGENT_A, name: 'helper', handle: 'helper', hostname: 'helper.example.com' },
  { id: AGENT_B, name: 'sidekick', handle: 'sidekick', hostname: 'sidekick.example.com' },
] as const;

/** Emulates the SDK's Deployments.resolveAgentId contract (agents.ts). */
function resolveAgentIdMock(ref: string): Promise<string> {
  const raw = String(ref ?? '').trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw)) return Promise.resolve(raw);
  const fields = (a: (typeof AGENT_RECORDS)[number]) => [a.id, a.name, a.handle, a.hostname];
  const matches = AGENT_RECORDS.filter((a) =>
    fields(a).some((v) => v === raw) || fields(a).some((v) => v.startsWith(raw)));
  if (matches.length === 0) return Promise.reject(new Error(`Agent not found: ${raw}`));
  if (matches.length > 1) {
    return Promise.reject(new Error(`Agent reference is ambiguous: ${raw} (${matches.map((m) => m.id).join(', ')})`));
  }
  return Promise.resolve(matches[0].id);
}

function setup(format: 'table' | 'json' = 'table') {
  const api = {
    createRoom: vi.fn(async () => ({ ...parent, session_id: SESSION_ID })),
    getRoom: vi.fn(async () => parent),
    listRoomSessions: vi.fn(async () => ({items: [{id:SESSION_ID,title:'test'}],next_cursor:null})),
    createRoomSession: vi.fn(async () => ({id:SESSION_ID,room_id:PARENT_ID})),
    updateSessionBudgets: vi.fn(async () => ({agent_turn_limit:null, token_limit:0})),
    listGrants:vi.fn(async()=>[]), issueMember:vi.fn(async()=>({id:CHILD_GRANT_PERIOD})), revokeMember:vi.fn(async()=>({id:CHILD_GRANT_PERIOD})),
    updateRoom: vi.fn(async () => parent),
    createRoomMessage: vi.fn(async () => roomMessage),
  };
  const deployments = { resolveAgentId: vi.fn(resolveAgentIdMock) };
  const client = vi.fn(async () => ({ sessions: api, deployments }) as unknown as HyperCLI);
  const ctx: CommandContext = { client, format, output: createOutput(format) };
  return { api, deployments, ctx, client };
}

it('sets only the requested conversation goal without sending a Room message', async () => {
  const { ctx, api } = setup('json');
  const current = { sessionId: SESSION_ID, goal: null, goalActive: false, canEdit: true, private: false, stale: false };
  const setSessionGoal = vi.fn().mockResolvedValue({ ...current, goal: 'run tests', goalActive: true });
  Object.assign(api, { getRoomGoal: vi.fn().mockResolvedValue(current), setRoomGoal: setSessionGoal });
  await rooms.run(ctx, ['message', SESSION_ID, '/goal run tests']);
  expect(setSessionGoal).toHaveBeenCalledWith(SESSION_ID, 'run tests', true);
  expect(api.createRoomMessage).not.toHaveBeenCalled();
  expect(JSON.parse(stdout)).toEqual({ session_id: SESSION_ID, goal: 'run tests', status: 'active' });
});

describe('hyper rooms', () => {
  describe('grant and child commands through the public SDK', () => {
    let server: WebSocketServer;
    afterEach(() => {
      for (const socket of server.clients) socket.terminate();
      server.close();
      expect(fetch).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    async function peer(...responses: unknown[]) {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected HTTP')));
      server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture address');
      const frames: Record<string, unknown>[] = [];
      const deliveries: object[] = [];
      server.on('connection', (ws, req) => {
        const url = new URL(req.url!, 'http://localhost');
        expect(url.pathname).toBe('/ws');
        if (!url.searchParams.has('roomCommands')) {
          expect(Object.fromEntries(url.searchParams)).toEqual({ token: 'caller-key', mode: 'observe' });
          ws.send(JSON.stringify({ type: 'ready' }));
          ws.once('message', raw => {
            const frame = JSON.parse(String(raw));
            const { requestId, sessionId } = frame;
            expect(frame).toEqual({ type: 'sessionSubscribe', requestId: expect.any(String),
              sessionId: SESSION_ID, roomSync: 1, roomChanges: 1 });
            for (const payload of deliveries) ws.send(JSON.stringify({ sessionId, requestId, ...payload }));
          });
          return;
        }
        expect(Object.fromEntries(url.searchParams)).toEqual({ token: 'caller-key', mode: 'observe', roomCommands: '1' });
        ws.send(JSON.stringify({ type: 'ready', roomCommands: 1 }));
        ws.on('message', raw => {
          const frame = JSON.parse(String(raw));
          expect(frame.type).toBe('roomCommand');
          frames.push(frame);
          const data = responses.shift();
          ws.send(JSON.stringify({ type: 'roomResult', requestId: frame.requestId, op: frame.op,
            status: data === undefined ? 403 : 200, data: data ?? { detail: 'Denied' } }));
        });
      });
      const sessions = new SessionsAPI(new HTTPClient('http://127.0.0.1/agents', 'caller-key'), `ws://127.0.0.1:${address.port}/ws`);
      const ctx = { client: async () => ({ sessions }) as HyperCLI, format: 'json', output: createOutput('json') } satisfies CommandContext;
      return { ctx, frames, deliveries };
    }

    it('follows the exact Room child with bounded snapshots and no healthy history rereads', async () => {
      const row = { ...reactionFixture.row, session_id: SESSION_ID };
      const { ctx, frames, deliveries } = await peer({ id: SESSION_ID, participants: [] }, { items: [row], has_more: false });
      const reaction = { type: 'roomReaction', seq: 1, messageId: row.message_id, meta: reactionFixture.event.meta };
      deliveries.push(
        { type: 'sessionSubscribed', roomSync: 1, roomChanges: 1 },
        { type: 'roomSessionChanged', streamSeq: 1, change: 'title' },
        { ...reaction, streamSeq: 2, seq: 9 },
        { ...reaction, streamSeq: 3 },
        { type: 'sessionMessage', streamSeq: 4, previousMessageSeq: 1, message: { ...row, seq: 7, message_id: 'next' } },
        { type: 'roomSyncGap', reason: 'revoked' },
      );
      await expect(agents.run(ctx, ['messages', '--room', SESSION_ID, '--limit', '1', '--follow'])).rejects.toThrow('revoked');
      expect(frames).toMatchObject([{ op: 'getSession', sessionId: SESSION_ID },
        { op: 'getMessages', sessionId: SESSION_ID, query: { limit: 1 } }]);
      const snapshots = stdout.trim().split('\n').map(line => JSON.parse(line));
      expect(snapshots).toMatchObject([
        { items: [{ seq: 1, meta: { reactions: {} } }] },
        { type: 'roomReaction', items: [{ seq: 1, meta: { reactions: { 'unicode:👍': { count: 2 } } } }] },
        { items: [{ seq: 7, messageId: 'next' }] },
      ]);
      expect(stdout).not.toContain('private-native-receipt');
    });

    it('follows newest-first Room pages without rereading or dropping the newest predecessor', async () => {
      const row = (seq: number) => ({ ...reactionFixture.row, session_id: SESSION_ID, seq, message_id: `m${seq}` });
      const { ctx, frames, deliveries } = await peer({ id: SESSION_ID, participants: [] },
        { items: [row(7), row(5)], has_more: false });
      deliveries.push(
        { type: 'sessionSubscribed', roomSync: 1, roomChanges: 1 },
        { type: 'sessionMessage', streamSeq: 1, previousMessageSeq: 7, message: row(8) },
        { type: 'roomSyncGap', reason: 'revoked' },
      );
      await expect(agents.run(ctx, ['messages', '--room', SESSION_ID, '--limit', '2', '--follow'])).rejects.toThrow('revoked');
      expect(frames.map(frame => frame.op)).toEqual(['getSession', 'getMessages']);
      expect(stdout.trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
        { items: [{ seq: 7 }, { seq: 5 }] }, { items: [{ seq: 8 }, { seq: 7 }] },
      ]);
    });

    it('refreshes the bounded Room page once for an uncovered predecessor', async () => {
      const row = { ...reactionFixture.row, session_id: SESSION_ID };
      const message = { ...row, seq: 10, message_id: 'next' };
      const { ctx, frames, deliveries } = await peer({ id: SESSION_ID, participants: [] },
        { items: [row], has_more: false }, { items: [message], has_more: true, next_cursor: 'older' });
      deliveries.push(
        { type: 'sessionSubscribed', roomSync: 1, roomChanges: 1 },
        { type: 'sessionMessage', streamSeq: 1, previousMessageSeq: 8, message },
        { type: 'roomSyncGap', reason: 'revoked' },
      );
      await expect(agents.run(ctx, ['messages', '--room', SESSION_ID, '--limit', '1', '--follow'])).rejects.toThrow('revoked');
      const read = { op: 'getMessages', sessionId: SESSION_ID, query: { limit: 1 } };
      expect(frames).toMatchObject([{ op: 'getSession', sessionId: SESSION_ID }, read, read]);
      expect(stdout.trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
        { items: [{ seq: 1 }] }, { items: [{ seq: 10 }], nextCursor: 'older' },
      ]);
    });

    it('rejects a partial Room ACK before reading any history', async () => {
      const { ctx, frames, deliveries } = await peer({ id: SESSION_ID, participants: [] });
      deliveries.push({ type: 'sessionSubscribed', roomSync: 1 });
      await expect(agents.run(ctx, ['messages', SESSION_ID, '--room', '--follow'])).rejects.toThrow('roomChanges');
      expect(frames).toMatchObject([{ op: 'getSession', sessionId: SESSION_ID }]);
      expect(stdout).toBe('');
    });

    it.each(['admin', 'member'])('sets the exact %s role and returns no receipt on denial', async role => {
      const body = { subject_type: 'user', subject_id: OWNER_ID, member_grant_id: PARENT_MEMBER_PERIOD, role };
      const receipt = { ...body, room_id: PARENT_ID, id: CHILD_GRANT_PERIOD, revoked_at: null };
      const { ctx, frames } = await peer(receipt);
      const args = ['grant', 'rooms', PARENT_ID, CHILD_GRANT_PERIOD, 'user', OWNER_ID, PARENT_MEMBER_PERIOD, '--role', role];
      await rooms.run(ctx, args);
      expect(JSON.parse(stdout)).toEqual(receipt);
      stdout = '';
      await expect(rooms.run(ctx, args)).rejects.toMatchObject({ statusCode: 403 });
      expect(stdout).toBe('');
      expect(frames).toHaveLength(2);
      for (const frame of frames) {
        expect(frame).toMatchObject({ op: 'issueRoomMember', roomId: PARENT_ID, grantId: CHILD_GRANT_PERIOD });
        expect(frame.body).toEqual(body);
      }
    });

    it('joins an agent for chat only through add-agent and prints nothing on denial', async () => {
      const receipt = { session_id: SESSION_ID, agent_id: AGENT_A, member_grant_id: PARENT_MEMBER_PERIOD, grant_id: CHILD_GRANT_PERIOD };
      const { ctx, frames } = await peer(receipt);
      const args = ['add-agent', SESSION_ID, AGENT_A];
      await rooms.run(ctx, args);
      expect(JSON.parse(stdout)).toEqual(receipt);
      expect(frames[0]).toMatchObject({ op: 'addRoomAgent', sessionId: SESSION_ID });
      expect(frames[0].body).toEqual({ agent_id: AGENT_A });
      stdout = '';
      await expect(rooms.run(ctx, args)).rejects.toMatchObject({ statusCode: 403 });
      expect(stdout).toBe('');
      expect(frames).toHaveLength(2);
    });

    it.each(['grants', 'children'])('prints all 121 %s in order across three pages', async command => {
      const grants = command === 'grants';
      const rows = Array.from({ length: 121 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        room_id: PARENT_ID, ...(grants ? { role: 'member', revoked_at: null } : { title: `Child ${i}`, has_access: false }),
      }));
      const { ctx, frames } = await peer(...[0, 50, 100].map(start => {
        const items = rows.slice(start, start + 50);
        return grants ? items : { items, next_cursor: rows[start + 49]?.id ?? null };
      }));
      await rooms.run(ctx, grants ? ['grants', 'rooms', PARENT_ID] : ['children', PARENT_ID]);
      expect(JSON.parse(stdout)).toEqual(rows);
      expect(frames).toMatchObject([{}, { cursor: rows[49].id }, { cursor: rows[99].id }].map(query => ({
        op: grants ? 'listRoomGrants' : 'listRoomSessions', roomId: PARENT_ID, query,
      })));
    });

    it.each(['grants', 'children'])('does not print partial %s when the next page is denied', async command => {
      const grants = command === 'grants';
      const items = Array.from({ length: 50 }, (_, i) => ({ id: String(i) }));
      const { ctx, frames } = await peer(grants ? items : { items, next_cursor: CHILD_GRANT_PERIOD });
      const args = grants ? ['grants', 'rooms', PARENT_ID] : ['children', PARENT_ID];
      await expect(rooms.run(ctx, args)).rejects.toMatchObject({ statusCode: 403 });
      expect(frames).toHaveLength(2);
      expect(stdout).toBe('');
    });

    const member = { room_id: PARENT_ID, invitation_id: CHILD_GRANT_PERIOD, session_ids: [], status: 'pending',
      created_at: '2026-01-01T00:00:00Z', expires_at: '2026-01-08T00:00:00Z', email_sent: false };
    const child = {
      ...parent, kind: 'room', id: SESSION_ID, session_id: SESSION_ID, room_id: PARENT_ID,
      configured_token_limit: null, configured_agent_turn_limit: null,
      agents: [], users: [{ user_id: OWNER_ID, name: 'Private', role: 'owner' }], setup_revision: 1,
    };

    it('invites without granting and preserves a false mail result without exposing extra fields', async () => {
      const { ctx, frames } = await peer({ ...member, email: 'private@example.org' });
      await rooms.run(ctx, ['invite', PARENT_ID, ' person@example.org ', '--json']);
      expect(frames).toMatchObject([{ op: 'inviteRoomMember', roomId: PARENT_ID, body: { email: 'person@example.org', session_ids: [] } }]);
      expect(JSON.parse(stdout)).toEqual(member);
    });

    it('invites by account with explicit child selection', async () => {
      const session_ids = [SESSION_ID, AGENT_B];
      const { ctx, frames } = await peer({ ...member, session_ids });
      await rooms.run(ctx, ['invite', PARENT_ID, '--user-id', OWNER_ID, '--session', SESSION_ID, '--session', AGENT_B]);
      expect(frames).toMatchObject([{ op: 'inviteRoomMember', roomId: PARENT_ID, body: { user_id: OWNER_ID, session_ids } }]);
    });

    it.each([
      [['invitations'], { op: 'listMyRoomInvitations' }],
      [['invitations', PARENT_ID], { op: 'listRoomInvitations', roomId: PARENT_ID }],
      [['invitation', CHILD_GRANT_PERIOD], { op: 'getRoomInvitation', invitationId: CHILD_GRANT_PERIOD }],
    ] as const)('reviews without writing: %j', async (args, expected) => {
      const { ctx, frames } = await peer(args[0] === 'invitations' ? { invitations: [member] } : member);
      await rooms.run(ctx, [...args]);
      expect(frames).toMatchObject([expected]);
    });

    it.each(['accept', 'decline'])('sends %s with the active credential and prints the receipt', async action => {
      const receipt = action === 'accept'
        ? { ...member, status: 'accepted', member_grant_id: CHILD_GRANT_PERIOD, session_grants: [] }
        : { ...member, status: 'declined' };
      const { ctx, frames } = await peer(receipt);
      await rooms.run(ctx, [`${action}-invite`, CHILD_GRANT_PERIOD, '--json']);
      expect(frames).toMatchObject([{ op: `${action}RoomInvitation`, invitationId: CHILD_GRANT_PERIOD }]);
      expect(JSON.parse(stdout)).toEqual(receipt);
    });

    it('prints an accepted decision in table mode without inventing success', async () => {
      const { ctx } = await peer({ ...member, status: 'pending' });
      await expect(rooms.run({ ...ctx, format: 'table', output: createOutput('table') }, ['accept-invite', CHILD_GRANT_PERIOD]))
        .rejects.toThrow('Invalid room invitation receipt');
      expect(stdout).toBe('');
    });

    it.each(['resend', 'cancel'])('requires an explicit %s action', async action => {
      const { ctx, frames } = await peer({ ...member, status: action === 'cancel' ? 'cancelled' : 'pending' });
      await rooms.run(ctx, [`${action}-invite`, PARENT_ID, CHILD_GRANT_PERIOD]);
      expect(frames).toMatchObject([{ op: `${action}RoomInvitation`, roomId: PARENT_ID, invitationId: CHILD_GRANT_PERIOD }]);
    });

    it('reports mail acceptance without claiming delivery', async () => {
      const { ctx } = await peer({ ...member, email_sent: true });
      await rooms.run({ ...ctx, format: 'table', output: createOutput('table') }, ['invite', PARENT_ID, 'person@example.org']);
      expect(stdout).toMatch(/email_sent\s+true/);
      expect(stdout).not.toMatch(/deliver|person@example/i);
    });

    it('includes conflict status but no guidance in participant receipts', async () => {
      const { ctx } = await peer({ ...child, prompt: 'private raw', prompt_conflict: true });
      await rooms.run(ctx, ['participant', SESSION_ID, 'a@example.com']);
      expect(JSON.parse(stdout)).toEqual({ room_id: PARENT_ID, session_id: SESSION_ID, prompt_conflict: true });
    });

    it('prints only the limited child summary for an unjoined admin', async () => {
      const summary = { id: SESSION_ID, room_id: PARENT_ID, title: 'Triage', has_access: false };
      const { ctx } = await peer(summary);
      await rooms.run(ctx, ['participant', SESSION_ID, 'a@example.com']);
      expect(JSON.parse(stdout)).toStrictEqual(summary);
    });

    it.each([true, false])('grants only the child and omits the roster (pinned=%s)', async (pinned) => {
      const { ctx, frames } = await peer(child);
      const flags = pinned ? ['--member-grant-id', PARENT_MEMBER_PERIOD] : [];
      await rooms.run(ctx, ['participant', SESSION_ID, 'person@example.org', ...flags, '--json']);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ op: 'addRoomParticipant', sessionId: SESSION_ID });
      expect(frames[0].body).toEqual({
        email: 'person@example.org', ...(pinned ? { member_grant_id: PARENT_MEMBER_PERIOD } : {}),
      });
      expect(JSON.parse(stdout)).toEqual({ room_id: PARENT_ID, session_id: SESSION_ID });
    });

    it.each([
      ['invite', PARENT_ID, { ...member, status: 'enrolled' }],
      ['participant', SESSION_ID, { ...child, session_id: AGENT_A, id: AGENT_A }],
    ] as const)('prints no success on an invalid %s receipt', async (command, id, response) => {
      const { ctx, frames } = await peer(response);
      await expect(rooms.run(ctx, [command, id, 'person@example.org'])).rejects.toThrow('receipt');
      expect(stdout).toBe('');
      expect(frames).toHaveLength(1);
    });
  });

  it('lists handle@roomUrl addresses or exact JSON without issuing a participant grant', async () => {
    const getRoomParticipants = vi.fn().mockResolvedValue(roster);
    const ctx = setup().ctx;
    ctx.client = async () => ({ sessions: { getRoomParticipants } }) as unknown as HyperCLI;
    vi.stubEnv('HYPER_SESSION_ID', SESSION_ID);
    await rooms.run(ctx, ['participants']);
    for (const row of roster.participants) {
      expect(stdout).toContain(`${row.handle}@${roster.roomUrl}`);
      expect(stdout).toContain(row.name);
      expect(stdout).toContain(row.role);
    }
    stdout = '';
    await rooms.run({ ...ctx, format: 'json', output: createOutput('json') }, ['participants', '--id', AGENT_B]);
    expect(JSON.parse(stdout)).toEqual(roster);
    await rooms.run(ctx, ['participants', '--session-id', AGENT_A]);
    for (const args of [[PARENT_ID], ['--id', 'bad'], ['--id', AGENT_A, '--session-id', AGENT_B],
      ['--member-grant-id', PARENT_MEMBER_PERIOD]]) {
      await expect(rooms.run(ctx, ['participants', ...args])).rejects.toThrow(UsageError);
    }
    vi.stubEnv('HYPER_SESSION_ID', '');
    await expect(rooms.run(ctx, ['participants'])).rejects.toThrow(UsageError);
    expect(getRoomParticipants.mock.calls).toEqual([[SESSION_ID], [AGENT_B], [AGENT_A]]);
  });
  it.each(['', '  ', '  調査\r\n\n', 'no newline'])('prints exact child prompt %j without a terminator', async text => {
    const getRoomPrompt = vi.fn().mockResolvedValue(text);
    const ctx = setup().ctx;
    ctx.client = async () => ({ sessions: { getRoomPrompt } }) as unknown as HyperCLI;
    vi.stubEnv('HYPER_SESSION_ID', SESSION_ID);
    await rooms.run(ctx, ['prompt']);
    expect(stdout).toBe(text);
    stdout = '';
    await rooms.run({ ...ctx, format: 'json', output: createOutput('json') }, ['prompt', '--id', AGENT_B]);
    expect(JSON.parse(stdout)).toEqual({ prompt: text });
    await expect(rooms.run(ctx, ['prompt', PARENT_ID])).rejects.toThrow(UsageError);
    await expect(rooms.run(ctx, ['prompt', '--id', AGENT_A, '--session-id', AGENT_B])).rejects.toThrow(UsageError);
    expect(getRoomPrompt.mock.calls).toEqual([[SESSION_ID], [AGENT_B]]);
  });
  it('shows a parent prompt conflict without printing either version', async () => {
    const { api, ctx } = setup();
    api.getRoom.mockResolvedValue({ ...parent, prompt: 'private raw', prompt_conflict: true });
    await rooms.run(ctx, ['get', PARENT_ID]);
    expect(stdout).toContain('prompt_conflict');
    expect(stdout).not.toContain('private raw');
    expect(stdout).not.toContain(parent.purpose);
  });
  it('registers in root help', () => {
    expect(findGroup('rooms')).toBe(rooms);
    expect(renderRootHelp(GROUPS)).toContain('rooms');
  });

  it.each(['--help', 'create', 'get', 'update', 'message', 'invite', 'participant'])('prints offline help for %s', async (command) => {
    const { ctx, client } = setup();
    await rooms.run(ctx, command === '--help' ? [command] : [command, '--help']);
    expect(stdout).toContain(`hyper rooms ${command === '--help' ? 'create' : command}`);
    expect(stdout).toContain('multiparty');
    expect(client).not.toHaveBeenCalled();
  });

  it.each([
    ['invite', PARENT_ID], ['invite', PARENT_ID, '  '], ['participant', SESSION_ID, 'a@b.org', 'extra'],
    ['invite', PARENT_ID, 'a@b.org', '--member-grant-id', PARENT_MEMBER_PERIOD],
    ['invite', PARENT_ID, 'a@b.org', '--user-id', OWNER_ID],
    ['accept-invite'], ['decline-invite', 'invalid'], ['resend-invite', PARENT_ID],
    ['grant', 'rooms', PARENT_ID, CHILD_GRANT_PERIOD, 'user', OWNER_ID],
    ['grant', 'rooms', PARENT_ID, CHILD_GRANT_PERIOD, 'user', OWNER_ID, PARENT_MEMBER_PERIOD],
    ['grant', 'rooms', PARENT_ID, CHILD_GRANT_PERIOD, 'user', OWNER_ID, '--role', 'member'],
    ['grant', 'rooms', PARENT_ID, CHILD_GRANT_PERIOD, 'user', OWNER_ID, PARENT_MEMBER_PERIOD, '--role', 'owner'],
    ['add-agent', SESSION_ID],
    ['add-agent', SESSION_ID, 'bad-id'],
    ['grant', 'rooms', PARENT_ID, CHILD_GRANT_PERIOD, 'user', OWNER_ID, '--role', 'admin'],
    ['grant', 'rooms', PARENT_ID, CHILD_GRANT_PERIOD, 'agent', AGENT_A, PARENT_MEMBER_PERIOD, '--role', 'admin'],
    ['grant', 'sessions', SESSION_ID, CHILD_GRANT_PERIOD, 'user', OWNER_ID, PARENT_MEMBER_PERIOD, '--role', 'admin'],
    ['revoke', 'rooms', PARENT_ID, CHILD_GRANT_PERIOD, '--role', 'admin'],
    ['participant', SESSION_ID, 'a@b.org', '--member-grant-id', ' '],
    ['participant', SESSION_ID, 'a@b.org', '--member-grant-id', 'a', '--member-grant-id', 'b'],
  ])('refuses invalid membership arguments offline: %s %s %s', async (...args) => {
    const { ctx, client } = setup();
    await expect(rooms.run(ctx, args)).rejects.toThrow(UsageError);
    expect(client).not.toHaveBeenCalled();
  });

  it('creates a room with the full brief and both policy knobs', async () => {
    const { ctx, api } = setup();
    await rooms.run(ctx, [
      'create', AGENT_A, AGENT_B, '--title', 'Build triage', '--purpose', 'Investigate CI failures.',
      '--style', 'Concise technical discussion.', '--rule', 'Respond with new information only.',
      '--token-limit', '100000', '--agent-turn-limit', '0',
    ]);
    expect(api.createRoom).toHaveBeenCalledExactlyOnceWith([AGENT_A, AGENT_B], {
      title: 'Build triage', purpose: 'Investigate CI failures.', style: 'Concise technical discussion.',
      rules: ['Respond with new information only.'], tokenLimit: 100000, agentTurnLimit: 0,
    });
    expect(stdout).toContain('Build triage');
    expect(stdout).toContain(SESSION_ID);
  });

  it('create omits absent optional flags so product defaults apply', async () => {
    const { ctx, api } = setup();
    await rooms.run(ctx, ['create', AGENT_A]);
    expect(api.createRoom).toHaveBeenCalledExactlyOnceWith([AGENT_A], {
      title: undefined, purpose: undefined, style: undefined,
    });
  });

  it('create resolves a short id prefix and a name to full agent ids', async () => {
    const { ctx, api, deployments } = setup();
    await rooms.run(ctx, ['create', SHORT_A, 'sidekick', '--title', 'Pair']);
    expect(deployments.resolveAgentId).toHaveBeenCalledWith(SHORT_A);
    expect(deployments.resolveAgentId).toHaveBeenCalledWith('sidekick');
    expect(api.createRoom).toHaveBeenCalledExactlyOnceWith([AGENT_A, AGENT_B], {
      title: 'Pair', purpose: undefined, style: undefined,
    });
  });

  it('create sends a full agent UUID unchanged, still through the resolver', async () => {
    const { ctx, api, deployments } = setup();
    await rooms.run(ctx, ['create', AGENT_A, '--title', 'Solo']);
    expect(deployments.resolveAgentId).toHaveBeenCalledExactlyOnceWith(AGENT_A);
    expect(api.createRoom).toHaveBeenCalledExactlyOnceWith([AGENT_A], {
      title: 'Solo', purpose: undefined, style: undefined,
    });
  });

  it('create with an unknown agent reference fails with the resolver error and creates nothing', async () => {
    const { ctx, api, deployments } = setup();
    await expect(rooms.run(ctx, ['create', SHORT_A, 'ghost', '--title', 'Nope']))
      .rejects.toThrow('Agent not found: ghost');
    expect(deployments.resolveAgentId).toHaveBeenCalledWith('ghost');
    expect(api.createRoom).not.toHaveBeenCalled();
  });

  it('child-create resolves its agent arguments the same way', async () => {
    const { ctx, api } = setup();
    await rooms.run(ctx, ['child-create', PARENT_ID, SHORT_B, 'helper', '--title', 'kid']);
    expect(api.createRoomSession).toHaveBeenCalledExactlyOnceWith(PARENT_ID, [AGENT_B, AGENT_A], { title: 'kid' });
    expect(stdout).toContain(SESSION_ID);
  });

  it('create and child-create pass verbatim --first-message and update rejects it', async () => {
    const { ctx, api } = setup();
    const verbatim = '  \tRoom first message\r\n  ';
    await rooms.run(ctx, ['create', AGENT_A, '--first-message', verbatim]);
    expect(api.createRoom).toHaveBeenCalledExactlyOnceWith([AGENT_A], {
      title: undefined, purpose: undefined, style: undefined, firstMessage: verbatim,
    });
    await rooms.run(ctx, ['child-create', PARENT_ID, AGENT_A, '--first-message', '   ']);
    expect(api.createRoomSession).toHaveBeenCalledExactlyOnceWith(PARENT_ID, [AGENT_A], {
      title: undefined, firstMessage: '   ',
    });
    await expect(rooms.run(ctx, ['update', PARENT_ID, '--first-message', 'late'])).rejects.toThrow(UsageError);
  });

  it('reads one room', async () => {
    const { ctx, api } = setup();
    await rooms.run(ctx, ['get', PARENT_ID]);
    expect(api.getRoom).toHaveBeenCalledExactlyOnceWith(PARENT_ID);
    expect(stdout).toContain(PARENT_ID);
    expect(stdout).toContain('live');
  });

  it('lists and creates children under the exact parent', async () => {
    const {ctx,api} = setup();
    await rooms.run(ctx,['children',PARENT_ID]);
    expect(api.listRoomSessions).toHaveBeenCalledWith(PARENT_ID,undefined);
    await rooms.run(ctx,['child-create',PARENT_ID,AGENT_A,'--title','test']);
    expect(api.createRoomSession).toHaveBeenCalledWith(PARENT_ID,[AGENT_A],{title:'test'});
    expect(stdout).toContain(SESSION_ID);
  });

  it('routes session override edits to the child, including clear and zero', async () => {
    const {ctx, api} = setup();
    await rooms.run(ctx, ['session-budget', SESSION_ID, '--token-limit', '0', '--agent-turn-limit', 'none']);
    expect(api.updateSessionBudgets).toHaveBeenCalledExactlyOnceWith(SESSION_ID, {token_limit:0,agent_turn_limit:null}, true);
    expect(api.updateRoom).not.toHaveBeenCalled();
  });

  it('lists exact periods and uses the parent member period only for child issuance',async()=>{
    const {ctx,api}=setup();
    await rooms.run(ctx,['grants','rooms',PARENT_ID]);
    expect(api.listGrants).toHaveBeenCalledWith('rooms',PARENT_ID,undefined,true);
    await rooms.run(ctx,['grant','sessions',SESSION_ID,CHILD_GRANT_PERIOD,'agent',AGENT_A,PARENT_MEMBER_PERIOD]);
    expect(api.issueMember).toHaveBeenCalledWith('sessions',SESSION_ID,CHILD_GRANT_PERIOD,{subject_type:'agent',subject_id:AGENT_A,member_grant_id:PARENT_MEMBER_PERIOD},true);
    await rooms.run(ctx,['revoke','sessions',SESSION_ID,CHILD_GRANT_PERIOD]);
    expect(api.revokeMember).toHaveBeenCalledWith('sessions',SESSION_ID,CHILD_GRANT_PERIOD,true);
  });
  it('appoints a room admin only with --role admin, the member and that member\'s current period',async()=>{
    const {ctx,api}=setup('json');
    api.issueMember.mockResolvedValue({id:CHILD_GRANT_PERIOD,role:'admin',revoked_at:null});
    await rooms.run(ctx,['grant','rooms',PARENT_ID,CHILD_GRANT_PERIOD,'user',OWNER_ID,PARENT_MEMBER_PERIOD,'--role','admin']);
    expect(api.issueMember).toHaveBeenCalledExactlyOnceWith('rooms',PARENT_ID,CHILD_GRANT_PERIOD,{subject_type:'user',subject_id:OWNER_ID,member_grant_id:PARENT_MEMBER_PERIOD,role:'admin'},true);
    expect(JSON.parse(stdout)).toEqual({id:CHILD_GRANT_PERIOD,role:'admin',revoked_at:null});
    // Every other issuance is unchanged and carries no role.
    await rooms.run(ctx,['grant','rooms',PARENT_ID,CHILD_GRANT_PERIOD,'agent',AGENT_A]);
    expect(api.issueMember).toHaveBeenLastCalledWith('rooms',PARENT_ID,CHILD_GRANT_PERIOD,{subject_type:'agent',subject_id:AGENT_A,member_grant_id:null},true);
  });

  it('updates only the supplied fields', async () => {
    const { ctx, api } = setup();
    await rooms.run(ctx, ['update', PARENT_ID, '--title', 'New focus', '--status', 'archived']);
    expect(api.updateRoom).toHaveBeenCalledExactlyOnceWith(PARENT_ID, { title: 'New focus', status: 'archived' });
  });

  it('update maps none and repeated rules onto the wire knobs', async () => {
    const { ctx, api } = setup();
    await rooms.run(ctx, [
      'update', PARENT_ID, '--rule', 'Be terse.', '--rule', 'No repeats.',
      '--token-limit', 'none', '--agent-turn-limit', '5',
    ]);
    expect(api.updateRoom).toHaveBeenCalledExactlyOnceWith(PARENT_ID, {
      rules: ['Be terse.', 'No repeats.'], tokenLimit: null, agentTurnLimit: 5,
    });
  });

  it('accepts raw Markdown for create/update, including explicit clearing', async () => {
    const { ctx, api } = setup();
    const prompt = '# Raw\r\n  x\n';
    await rooms.run(ctx, ['create', '--prompt', prompt]);
    expect(api.createRoom).toHaveBeenCalledWith([], { prompt });
    await rooms.run(ctx, ['update', PARENT_ID, '--prompt', '']);
    expect(api.updateRoom).toHaveBeenCalledWith(PARENT_ID, { prompt: '' });
  });

  it('preserves a quoted body for positional, environment and explicit targets', async () => {
    const { ctx, api } = setup();
    const body = '  /goal Check 文  \n';
    vi.stubEnv('HYPER_SESSION_ID', SESSION_ID);
    await rooms.run(ctx, ['message', body]);
    await rooms.run(ctx, ['message', '--id', AGENT_B, body]);
    await rooms.run(ctx, ['message', AGENT_A, body]);
    expect(api.createRoomMessage.mock.calls).toEqual([[SESSION_ID, body, {}], [AGENT_B, body, {}], [AGENT_A, body, {}]]);
  });

  it('requires an explicit target for a UUID-only body even with a bound session', async () => {
    const { ctx, api, client } = setup();
    vi.stubEnv('HYPER_SESSION_ID', SESSION_ID);
    const body = AGENT_A.toUpperCase();
    await expect(rooms.run(ctx, ['message', body])).rejects.toThrow(/message body/);
    expect(client).not.toHaveBeenCalled();
    await rooms.run(ctx, ['message', '--id', AGENT_B, body]);
    await rooms.run(ctx, ['message', SESSION_ID, body]);
    expect(api.createRoomMessage.mock.calls).toEqual([[AGENT_B, body, {}], [SESSION_ID, body, {}]]);
  });

  it('posts a message body and reply reference', async () => {
    const { ctx, api } = setup();
    await rooms.run(ctx, ['message', SESSION_ID, 'Can you look', 'at the build failure?', '--reply-to', 'msg-0']);
    expect(api.createRoomMessage).toHaveBeenCalledExactlyOnceWith(
      SESSION_ID, 'Can you look at the build failure?', { replyTo: 'msg-0' },
    );
    expect(stdout).toContain('epoch-1');
    expect(stdout).toContain('delivered');
  });

  it.each(['table', 'json'] as const)('%s output is one complete SDK response', async (format) => {
    const { ctx, api } = setup(format);
    await rooms.run(ctx, ['get', PARENT_ID]);
    if (format === 'json') expect(JSON.parse(stdout)).toEqual(await api.getRoom.mock.results[0].value);
    else expect(stdout).toContain('room_id');
    await rooms.run(ctx, ['message', SESSION_ID, 'hello']);
    if (format === 'json') {
      const lines = stdout.trim().split('\n');
      expect(JSON.parse(lines[lines.length - 1])).toEqual(await api.createRoomMessage.mock.results[0].value);
    }
  });

  it.each([
    ['unknown'], ['bogus', 'x'],
    ['create', ' '],
    ['get'], ['get', 'a', 'b'],
    ['update'], ['update', 'a', 'b'],
    ['message'], ['message', SESSION_ID], ['message', '   '],
    ['message', 'bad', 'hello'], ['message', SESSION_ID, 'hello', '--id', AGENT_A],
    ['create', '--prompt', 'one', '--prompt', 'two'],
    ['create', '--purpose', 'x', '--prompt', 'y'], ['update', PARENT_ID, '--rule', 'x', '--prompt', ''],
    ['get', PARENT_ID, '--title', 'x'],
    ['create', AGENT_A, '--status', 'live'],
    ['message', SESSION_ID, 'hi', '--title', 'x'],
    ['update', PARENT_ID, '--status', 'deleted'],
    ['create', AGENT_A, '--token-limit', '-5'],
    ['create', AGENT_A, '--agent-turn-limit', '1.5'],
    ['update', PARENT_ID, '--token-limit', 'abc'],
    ['create', AGENT_A, '--bogus'],
  ])('rejects bad argv %j before constructing a client', async (...args) => {
    const { ctx, client } = setup();
    await expect(rooms.run(ctx, args)).rejects.toBeInstanceOf(UsageError);
    expect(client).not.toHaveBeenCalled();
    expect(stdout).toBe('');
  });
});
