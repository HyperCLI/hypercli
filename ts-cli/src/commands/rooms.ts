/**
 * `hyper rooms` — explicit multiparty agent rooms (docs/MULTIPARTY.md).
 *
 * A thin product surface over the Backend room REST API: create/read/update
 * the room brief and policy knobs, and post authenticated owner messages.
 * The backend owns identity, admission, turn/token accounting and fanout;
 * this command does none of it client-side.
 */

import { FULL_UUID, parseCommandArgs } from '../core/argv.js';
import { resolveSessionId, sessionIdOptions } from '../core/session-id.js';
import { UsageError } from '../core/errors.js';
import { renderGroupHelp } from '../core/help.js';
import type { CommandContext } from '../core/types.js';
import { conversationGoal } from '../core/goals.js';
import { parseGoalCommand, type HyperCLI, type RoomMessage } from '@hypercli.com/sdk';

export const name = 'rooms';
export const summary = 'Manage multiparty agent rooms, invite members, grant child session access, and post owner messages.';
export const usage = [
  'hyper rooms create [agent-id...] [--title TITLE] [--prompt MARKDOWN | --purpose TEXT --style TEXT --rule TEXT...] [--token-limit N|none] [--agent-turn-limit N|none] [--first-message TEXT] [--json]',
  'hyper rooms get <room-id> [--json]',
  'hyper rooms prompt [--id SESSION_ID] [--json] (defaults to HYPER_SESSION_ID; alias: --session-id)',
  'hyper rooms participants [--id SESSION_ID] [--json] (defaults to HYPER_SESSION_ID; alias: --session-id)',
  'hyper rooms invite <room-id> (<email> | --user-id UUID) [--session UUID...] [--json]',
  'hyper rooms invitations [room-id] [--json] (omit room-id for your inbox)',
  'hyper rooms invitation <invitation-id> [--json]',
  'hyper rooms accept-invite <invitation-id> [--json] (the invited account decides with the active credential)',
  'hyper rooms decline-invite <invitation-id> [--json] (the invited account decides with the active credential)',
  'hyper rooms cancel-invite <room-id> <invitation-id> [--json]',
  'hyper rooms resend-invite <room-id> <invitation-id> [--json]',
  'hyper rooms participant <session-id> <email> [--member-grant-id ID] [--json]',
  'hyper rooms add-agent <session-id> <agent-id> [--json] (add your agent as a chat participant)',
  'hyper rooms grants <rooms|sessions> <resource-id>',
  'hyper rooms grant <rooms|sessions> <resource-id> <new-grant-id> <user|agent> <subject-id> [current-room-grant-id] [--role admin|member]',
  '  Room role changes require an accepted user and their current grant ID. Agent grants are observation only.',
  'hyper rooms revoke <rooms|sessions> <resource-id> <grant-id>',
  'hyper rooms children <room-id> [--json]',
  'hyper rooms child-create <room-id> <agent-id...> [--title TITLE] [--first-message TEXT] [--json]',
  'hyper rooms session-budget <session-id> [--token-limit N|none] [--agent-turn-limit N|none] [--json]',
  'hyper rooms update <room-id> [--title TITLE] [--prompt MARKDOWN | --purpose TEXT --style TEXT --rule TEXT...] [--token-limit N|none] [--agent-turn-limit N|none] [--status live|archived] [--json]',
  'hyper rooms message [--id SESSION_ID] "<body>" [--reply-to MESSAGE_ID] [--json] (defaults to HYPER_SESSION_ID; alias: --session-id)',
  'hyper rooms message <session-id> <body...> [--reply-to MESSAGE_ID] [--json]',
  '  Quote the body as one argument with --id or HYPER_SESSION_ID. For a UUID-only body, pass --id explicitly.',
];

const ARG_SPEC = {
  ...sessionIdOptions,
  title: { type: 'string' },
  prompt: { type: 'string', multiple: true },
  purpose: { type: 'string' },
  style: { type: 'string' },
  rule: { type: 'string', multiple: true },
  'token-limit': { type: 'string' },
  'agent-turn-limit': { type: 'string' },
  'first-message': { type: 'string' },
  status: { type: 'string' },
  'reply-to': { type: 'string' },
  'member-grant-id': { type: 'string', multiple: true },
  role: { type: 'string' },
  'user-id': { type: 'string', multiple: true },
  session: { type: 'string', multiple: true },
} as const;

const ALLOWED_FLAGS: Record<string, readonly string[]> = {
  create: ['title', 'prompt', 'purpose', 'style', 'rule', 'token-limit', 'agent-turn-limit', 'first-message'],
  get: [],
  prompt: ['id', 'session-id'],
  participants: ['id', 'session-id'],
  invite: ['session', 'user-id'],
  invitations: [], invitation: [], 'accept-invite': [], 'decline-invite': [],
  'cancel-invite': [], 'resend-invite': [],
  participant: ['member-grant-id'],
  'add-agent': [],
  grants: [], grant: ['role'], revoke: [],
  children: [],
  'session-budget': ['token-limit', 'agent-turn-limit'],
  'child-create': ['title', 'first-message'],
  update: ['title', 'prompt', 'purpose', 'style', 'rule', 'token-limit', 'agent-turn-limit', 'status'],
  message: ['id', 'session-id', 'reply-to'],
};

/** Undefined preserves the knob; 'none' is the explicit product default; else a non-negative integer. */
function parseLimit(value: unknown, flag: string): number | null | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  if (text === 'none') return null;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new UsageError(`${flag} must be a non-negative integer or 'none'`);
  }
  return Number(text);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Agent arguments accept everything `hyper agents` accepts: full id, unique id
 * prefix, name, handle or hostname. Resolve every reference through the
 * deployments resolver before any room call, so a failed reference creates
 * nothing.
 */
async function resolveAgentRefs(client: HyperCLI, refs: readonly string[]): Promise<string[]> {
  return Promise.all(refs.map((ref) => client.deployments.resolveAgentId(ref)));
}

// ---------- table rendering ----------

function rowsBlock(rows: ReadonlyArray<readonly [string, string]>): string[] {
  const width = Math.max(0, ...rows.map(([key]) => key.length));
  return rows.map(([key, value]) => `  ${key.padEnd(width)}  ${value}`.trimEnd());
}

function conflictRows(conflict?: boolean): [string, string][] {
  return conflict ? [['prompt_conflict', 'true']] : [];
}

function renderMessage(message: RoomMessage): string {
  const fanout = Object.entries(message.fanout)
    .map(([agentId, delivered]) => `${agentId}: ${delivered ? 'delivered' : 'not delivered'}`)
    .join('\n  ');
  const rows: Array<[string, string]> = [
    ['session_id', message.sessionId],
    ['message_id', message.messageId],
    ['seq', String(message.seq)],
    ['epoch_id', message.epochId],
    ['sender', `${message.senderName} (${message.senderId}, ${message.senderKind})`],
    ['reply_to', message.replyTo ?? ''],
    ['created_at', message.createdAt ?? ''],
  ];
  const blocks = [['Message', ...rowsBlock(rows)].join('\n'), `Body\n  ${message.body}`].join('\n\n');
  return fanout ? `${blocks}\n\nFanout\n  ${fanout}` : blocks;
}

export async function run(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, ARG_SPEC);
  if (parsed.help || parsed.positionals.length === 0) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const [command, ...rest] = parsed.positionals;
  if (!Object.hasOwn(ALLOWED_FLAGS, command)) throw new UsageError(`unknown rooms command '${command}'`);
  for (const flag of Object.keys(ARG_SPEC)) {
    if (parsed.values[flag] !== undefined && !ALLOWED_FLAGS[command].includes(flag)) {
      throw new UsageError(`--${flag} is not supported by rooms ${command}`);
    }
  }

  if (command === 'prompt' || command === 'participants') {
    if (rest.length) throw new UsageError(`rooms ${command} takes a child session ID via --id SESSION_ID`);
    const id = resolveSessionId(parsed.values);
    const { sessions } = await ctx.client();
    if (command === 'participants') {
      const roster = await sessions.getRoomParticipants(id);
      ctx.output.result(roster, {
        columns: ['ADDRESS', 'NAME', 'ROLE', 'KIND', 'ID'],
        rows: roster.participants.map(row => [`${row.handle}@${roster.roomUrl}`, row.name, row.role, row.kind, row.id]),
      });
      return;
    }
    const prompt = await sessions.getRoomPrompt(id);
    if (ctx.format === 'json') ctx.output.result({ prompt });
    else process.stdout.write(prompt);
    return;
  }

  const tokenLimit = parseLimit(parsed.values['token-limit'], '--token-limit');
  const agentTurnLimit = parseLimit(parsed.values['agent-turn-limit'], '--agent-turn-limit');
  const rules = Array.isArray(parsed.values.rule) ? parsed.values.rule as string[] : undefined;
  const prompts = parsed.values.prompt as string[] | undefined;
  if (prompts && prompts.length !== 1) throw new UsageError('Supply --prompt only once');
  const prompt = prompts?.[0];
  if (prompt !== undefined && (parsed.values.purpose !== undefined || parsed.values.style !== undefined || rules !== undefined)) {
    throw new UsageError('--prompt cannot be combined with --purpose, --style or --rule');
  }
  const status = optionalText(parsed.values.status);
  if (status !== undefined && status !== 'live' && status !== 'archived') {
    throw new UsageError('--status must be live or archived');
  }
  if (command === 'child-create' && rest.length < 2) throw new UsageError('child-create requires room ID and agents');
  if (rest.some(value => !value.trim())) throw new UsageError('Empty argument');
  const users = parsed.values['user-id'] as string[] | undefined;
  const session_ids = (parsed.values.session as string[] | undefined) ?? [];
  if (command === 'invite' && (rest.length !== (users ? 1 : 2) || !FULL_UUID.test(rest[0])
      || (users && (users.length !== 1 || !FULL_UUID.test(users[0]))) || session_ids.some(id => !FULL_UUID.test(id)))) {
    throw new UsageError('rooms invite requires a room UUID, an email or --user-id UUID, and optional repeated --session UUID');
  }
  if (['invitations', 'invitation', 'accept-invite', 'decline-invite', 'cancel-invite', 'resend-invite'].includes(command)) {
    const ownerAction = command === 'cancel-invite' || command === 'resend-invite';
    if ((command === 'invitations' ? rest.length > 1 : rest.length !== (ownerAction ? 2 : 1))
        || rest.some(id => !FULL_UUID.test(id))) {
      throw new UsageError(`Invalid rooms ${command} IDs; see rooms --help`);
    }
  }
  if (command === 'add-agent' && (rest.length !== 2 || !rest.every(id => FULL_UUID.test(id)))) {
    throw new UsageError('rooms add-agent requires a child session UUID and an agent UUID');
  }
  const role = optionalText(parsed.values.role);
  if (role !== undefined && role !== 'admin' && role !== 'member') throw new UsageError('--role must be admin or member');
  if (role && (rest[0] !== 'rooms' || rest[3] !== 'user' || rest.length !== 6)) {
    throw new UsageError('rooms grant --role requires a room, a new grant ID, user, the member ID and their current grant ID');
  }
  if (command === 'grant' && rest[0] === 'rooms' && rest[3] === 'user' && !role) {
    throw new UsageError('Use rooms invite for people');
  }
  if (command === 'participant' && rest.length !== 2) {
    throw new UsageError('rooms participant requires a session ID and an email');
  }
  const memberGrantIds = parsed.values['member-grant-id'] as string[] | undefined;
  if (memberGrantIds && (memberGrantIds.length !== 1 || !memberGrantIds[0].trim())) {
    throw new UsageError('--member-grant-id requires one nonblank membership period ID');
  }
  if (['get', 'update', 'children'].includes(command) && rest.length !== 1) {
    throw new UsageError(`rooms ${command} requires one room ID`);
  }
  if (command === 'message') {
    // Keep multi-argument legacy calls unambiguous: never send a mistyped
    // positional ID as part of the body to a different, inherited session.
    const hasFlag = parsed.values.id !== undefined || parsed.values['session-id'] !== undefined;
    const positional = rest.length > 1 || (!hasFlag && FULL_UUID.test(rest[0]));
    const body = (positional ? rest.slice(1) : rest).join(' ');
    if (!body.trim()) throw new UsageError('rooms message requires a message body');
    const sessionId = resolveSessionId(parsed.values, positional ? rest[0] : undefined);
    const replyTo = optionalText(parsed.values['reply-to']);
    const client = await ctx.client();
    const control = parseGoalCommand(body);
    if (control) {
      if (replyTo) throw new UsageError('A conversation goal cannot be a reply.');
      const goal = await conversationGoal(client, sessionId, control);
      ctx.output.result(goal.payload, goal.label);
      return;
    }
    const message = await client.sessions.createRoomMessage(sessionId, body, replyTo !== undefined ? { replyTo } : {});
    ctx.output.result(message, renderMessage(message));
    return;
  }

  const client = await ctx.client();
  const sessions = client.sessions;
  switch (command) {
    case 'add-agent': {
      const receipt = await sessions.addRoomAgent(rest[0], rest[1]);
      ctx.output.result(receipt, rowsBlock(Object.entries(receipt)).join('\n'));
      return;
    }
    case 'invite': {
      const receipt = await sessions.inviteRoomMember(rest[0], users
        ? { user_id: users[0], session_ids } : { email: rest[1].trim(), session_ids });
      const rows = Object.entries(receipt).map(([key, value]): [string, string] =>
        [key, typeof value === 'string' ? JSON.stringify(value) : String(value)]);
      ctx.output.result(receipt, rowsBlock(rows).join('\n'));
      return;
    }
    case 'invitations': {
      const page = rest.length ? await sessions.listRoomInvitations(rest[0]) : await sessions.listMyRoomInvitations();
      ctx.output.result(page, {
        columns: ['INVITATION', 'ROOM', 'STATUS', 'EXPIRES'],
        rows: page.invitations.map(row => [row.invitation_id, row.room_id, row.status, row.expires_at]),
      });
      return;
    }
    case 'invitation':
    case 'cancel-invite':
    case 'resend-invite':
    case 'accept-invite':
    case 'decline-invite': {
      // A decision is the invited account's own: the Backend admits the account's login or its
      // own non-runtime `agents:*`/`*:*` key and refuses every other principal.
      const actions = {
        invitation: () => sessions.getRoomInvitation(rest[0]),
        'cancel-invite': () => sessions.cancelRoomInvitation(rest[0], rest[1]),
        'resend-invite': () => sessions.resendRoomInvitation(rest[0], rest[1]),
        'accept-invite': () => sessions.acceptRoomInvitation(rest[0]),
        'decline-invite': () => sessions.declineRoomInvitation(rest[0]),
      };
      const receipt = await actions[command]();
      ctx.output.result(receipt, JSON.stringify(receipt, null, 2));
      return;
    }
    case 'participant': {
      const room = await sessions.addParticipantByEmail(rest[0], rest[1].trim(), memberGrantIds?.[0]);
      if ('has_access' in room) {
        ctx.output.result(room, rowsBlock([['room_id', room.room_id], ['session_id', room.id], ['has_access', 'false']]).join('\n'));
        return;
      }
      const ids = { room_id: room.roomId, session_id: room.sessionId };
      const receipt = room.promptConflict === undefined ? ids : { ...ids, prompt_conflict: room.promptConflict };
      ctx.output.result(receipt, rowsBlock([...Object.entries(ids), ...conflictRows(room.promptConflict)]).join('\n'));
      return;
    }
    case 'grants':
    case 'grant':
    case 'revoke': {
      const [kind,id,period,subjectType,subjectId,parentPeriod] = rest;
      if ((kind !== 'rooms' && kind !== 'sessions') || !id) throw new UsageError('Specify rooms or sessions and its exact ID');
      if (command === 'grants' && rest.length === 2) {
        let cursor: string | undefined;
        const periods = [];
        for (;;) {
          const page = await sessions.listGrants(kind,id,cursor);
          periods.push(...page);
          if (page.length < 50) break;
          cursor = page[page.length-1].id;
        }
        ctx.output.result(periods,JSON.stringify(periods,null,2)); return;
      }
      if (command === 'revoke' && rest.length === 3) {
        const result = await sessions.revokeMember(kind,id,period);
        ctx.output.result(result,JSON.stringify(result,null,2)); return;
      }
      if (command === 'grant' && (rest.length === 5 || ((kind === 'sessions' || role) && rest.length === 6)) && (subjectType === 'agent' || subjectType === 'user')) {
        const result = await sessions.issueMember(kind,id,period,{subject_type:subjectType,subject_id:subjectId,member_grant_id:parentPeriod ?? null,...(role !== undefined ? { role } : {})});
        ctx.output.result(result,JSON.stringify(result,null,2)); return;
      }
      throw new UsageError(`Invalid rooms ${command} arguments; see rooms --help`);
    }
    case 'create': {
      const firstMessage = optionalText(parsed.values['first-message']);
      const room = await sessions.createRoom(await resolveAgentRefs(client, rest), {
        title: optionalText(parsed.values.title),
        ...(prompt !== undefined ? { prompt } : {
          purpose: optionalText(parsed.values.purpose),
          style: optionalText(parsed.values.style),
          ...(rules !== undefined ? { rules } : {}),
        }),
        ...(tokenLimit !== undefined ? { tokenLimit } : {}),
        ...(agentTurnLimit !== undefined ? { agentTurnLimit } : {}),
        ...(firstMessage !== undefined ? { firstMessage } : {}),
      });
      ctx.output.result(room, rowsBlock([['room_id', room.id], ['session_id', room.session_id ?? '(none)'],
        ['title', room.title ?? '(untitled)'], ...conflictRows(room.prompt_conflict)]).join('\n'));
      return;
    }
    case 'get': {
      const room = await sessions.getRoom(rest[0]);
      ctx.output.result(room, rowsBlock([['room_id', room.id], ['title', room.title ?? '(untitled)'], ['status', room.status],
        ...(room.viewer_role ? [['viewer_role', room.viewer_role] as const] : []),
        ...conflictRows(room.prompt_conflict)]).join('\n'));
      return;
    }
    case 'session-budget': {
      if (rest.length !== 1) throw new UsageError('session-budget requires a session ID');
      const value = tokenLimit === undefined && agentTurnLimit === undefined ? await sessions.getSessionBudgets(rest[0]) : await sessions.updateSessionBudgets(rest[0], {token_limit:tokenLimit,agent_turn_limit:agentTurnLimit});
      ctx.output.result(value, JSON.stringify(value)); return;
    }
    case 'children': {
      const items = [];
      let cursor: string | undefined;
      do {
        const page = await sessions.listRoomSessions(rest[0], cursor);
        items.push(...page.items);
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      ctx.output.result(items, items.map(s => `${s.id}  ${s.title ?? '(untitled)'}${s.has_access === false ? '  (not joined)' : ''}`).join('\n'));
      return;
    }
    case 'child-create': {
      const firstMessage = optionalText(parsed.values['first-message']);
      const child = await sessions.createRoomSession(rest[0], await resolveAgentRefs(client, rest.slice(1)), {
        title: optionalText(parsed.values.title),
        ...(firstMessage !== undefined ? { firstMessage } : {}),
      });
      ctx.output.result(child, rowsBlock([['room_id', child.room_id], ['session_id', child.id]]).join('\n'));
      return;
    }
    case 'update': {
      const room = await sessions.updateRoom(rest[0], {
        ...(prompt !== undefined ? { prompt } : {}),
        ...(parsed.values.title !== undefined ? { title: parsed.values.title as string } : {}),
        ...(parsed.values.purpose !== undefined ? { purpose: parsed.values.purpose as string } : {}),
        ...(parsed.values.style !== undefined ? { style: parsed.values.style as string } : {}),
        ...(rules !== undefined ? { rules } : {}),
        ...(tokenLimit !== undefined ? { tokenLimit } : {}),
        ...(agentTurnLimit !== undefined ? { agentTurnLimit } : {}),
        ...(status !== undefined ? { status: status as 'live' | 'archived' } : {}),
      });
      ctx.output.result(room, rowsBlock([['room_id', room.id], ['status', room.status], ...conflictRows(room.prompt_conflict)]).join('\n'));
      return;
    }
  }
}
