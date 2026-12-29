/**
 * Platform session catalog, retained history, rooms, grants and budgets.
 * Native turns use ACP. Authenticated Room commands use product /ws.
 * Session catalog and history pages use opaque next cursors. History pages
 * go backward from the newest message; catalog order is (updated_at, id).
 * Room and child catalog pages return a UUID next_cursor. Grant history
 * returns a list: pass the last period ID as cursor for the next page.
 */
import type { HTTPClient } from './http.js';
import { RoomCommands } from './room-commands.js';
export { RoomCommandNotSentError } from './room-commands.js';
import { checkedEvent, type RoomEvent } from './room-events.js';
export type { RoomEvent } from './room-events.js';
import { checkUploadSize } from './file-limits.js';
import { defaultAgentsWsUrl } from './agent-urls.js';
import { sessionGoalFromWire, type SessionGoal, type SessionObjective } from './session-goal.js';
import { subscribeSession } from './session-subscription.js';
import { connectSubagentObserver, SubagentError, type SubagentObserver } from './subagents.js';
import { checkRoomSettings, checkRoomText } from './room-prompt.js';
import { personaResolutionFromData, type PersonaResolution } from './personas.js';
import type { SessionSnapshot } from './acp.js';
import type { TalkCause } from './voice-transcription-session.js';
import type { McpServer, SessionConfigOption, SessionModeState } from '@agentclientprotocol/sdk';
import { isSupportedArtifactInteraction, type ArtifactInteractionDictionary } from './artifacts.js';

/** Stored standard setup for one platform session's agent leg. */
export interface AcpSessionSetup {
  session_id: string;
  agent_id: string;
  setup: { cwd: string; mcpServers: McpServer[]; [key: string]: unknown } | null;
}

/** Native catalog discovery, independent of active conversation/turn state. */
export interface SessionDiscoveryStatus {
  status: 'pending' | 'running' | 'complete' | 'error' | 'unsupported' | 'disabled';
  /** Catalog enumeration may succeed even when the runtime cannot replay history. */
  history_status?: 'unknown' | 'supported' | 'unsupported';
  error_code: 'runtime_unavailable' | 'discovery_failed' | 'catalog_unsupported' | null;
  discovered_count: number | null;
  queued_count: number;
  importing_count: number;
  last_attempt_at: string | null;
  last_completed_at: string | null;
}

/** Durable, content-free REST evidence for the current import generation.
 * Counts describe the attempt, not the requested history page. `empty` means
 * supported replay completed with zero updates; `filtered` means valid updates
 * were excluded by retention policy. Unknown/never-attempted evidence is null.
 */
export interface SessionImportOutcome {
  status: 'retained' | 'empty' | 'filtered' | 'unsupported' | 'malformed' | 'failed';
  protocol_version: 1 | null;
  generation: number;
  recorded_at: string;
  observed_updates: number;
  valid_updates: number;
  filtered_updates: number;
  invalid_updates: number;
  foreign_updates: number;
  retained_rows: number;
}

/**
 * Native-confirmed ACP config evidence persisted for one agent leg (backend
 * `SessionParticipant.native_config`): what the runtime actually confirmed,
 * projected from `session/resume`, `session/new`, `session/set_config_option`
 * responses and `config_option_update` observations. Readable from the session
 * detail without a live connection; a null field means the runtime confirmed
 * nothing for it, not that the value is unknown to the platform.
 */
export interface AcpSessionNativeConfig {
  /** The leg's native-confirmed option catalog (model/thought-level/mode categories on rooms). */
  configOptions: SessionConfigOption[] | null;
  /** The leg's native-confirmed mode state. */
  modes: SessionModeState | null;
}

/** Owner-only desired policy for one current Room binding. */
export interface RoomPermission {
  mode: 'ask' | 'none' | 'auto';
  revision: number;
  grantId: string;
}

export type RoomPermissionEvent =
  | { type: 'roomPermissionRequest'; permissionId: string; agentId: string; toolCallId: string;
      title: string; child: boolean; options: { name: string; kind: string; optionId: string }[];
      respond: (optionId: string | null) => void }
  | { type: 'roomPermissionWithdrawn'; permissionId: string };

/** One `session_participants` row as embedded in the session catalog (backend `SessionParticipant`). */
export interface AcpSessionParticipant {
  kind: 'user' | 'agent';
  participantId: string;
  /** The agent leg's harness-side session id; null for user participants and legs without one. */
  internalSessionId: string | null;
  /** Participant's durable delivery cursor (seq) in this session. */
  cursorPos: number;
  /** The agent leg's native-confirmed config evidence; null for user participants, unbound legs and older servers. */
  nativeConfig: AcpSessionNativeConfig | null;
  roomPermission?: RoomPermission;
}

/** One `agent_sessions` row as the catalog sees it (backend `SessionListItem`). summaryText doubles as the display title. */
export interface AcpSessionRecord {
  id: string;
  /** Client JSON object; defaults empty on older servers. Not message reaction metadata. */
  meta?: Record<string, unknown>;
  /** Persisted product permission mode; distinct from native ACP session modes. */
  mode?: 'ask' | 'auto' | 'none' | null;
  /** Descriptive creation provenance; unknown values are preserved. */
  source: string | null;
  /** Opaque external reference, independent of source; absent on older servers. */
  externalUrl?: string | null;
  createdAt: string | null;
  /** Last-activity timestamp; bumps on every message append, not on row touch. */
  updatedAt: string | null;
  summaryText: string | null;
  summaryKeywords: string[];
  participants: AcpSessionParticipant[];
  importOutcome?: SessionImportOutcome | null;
  /**
   * Private sessions (087): the explicit marker, derived by the Backend from
   * enc_epoch (a session is private if and only if its agent is — the same
   * creation-only truth, projected onto the row so consumers never join to
   * the agent). Older Backends without the field hydrate as `false` — never
   * a silent absence.
   */
  private: boolean;
  /** Only a boolean wire marker is authoritative for plaintext submissions. */
  privacyKnown?: boolean;
}

/**
 * Per-logical-message delivery evidence from the session detail read (backend
 * `SessionStateDetail.receipts`): the settled markers a chat pane merges onto
 * already-rendered messages without paging message rows. Merged per
 * participant, role and message id: earliest created_at, first non-null delivery
 * and user completion (latest assistant completion). Missing scope stays unknown.
 */
export interface AcpSessionReceipt {
  messageId: string;
  role: 'user' | 'assistant' | 'tool';
  /** Author scope, matching messages-page participantId; absent on older servers. */
  participantId?: string | null;
  createdAt: string | null;
  deliveredAt: string | null;
  completedAt: string | null;
}

/**
 * The session detail read (`GET /sessions/{id}`, backend `SessionStateDetail`):
 * the catalog record plus the state a chat pane needs to open on the session —
 * logical-message identity anchors and delivery receipts — without the
 * messages page. Fields absent on an older backend default empty.
 */
export interface AcpSessionState extends AcpSessionRecord {
  /** Effective identity of the newest replay-eligible logical message; null on an empty session. */
  lastMessageId: string | null;
  /** Distinct logical message identities over replay-eligible rows. */
  messageCount: number;
  /** Highest stored seq; the read receipt advances to here. */
  headSeq: number;
  receipts: AcpSessionReceipt[];
  /** Agent connection state computed per request by the backend, never stored; null on a pre-state backend. */
  agentState: 'live' | 'archived' | 'deleted' | null;
}

/** Current product metadata on an existing session message, never ACP metadata. */
export interface SessionMessageMeta {
  /** Keys are exact `unicode:${value}` or `custom:${scopedReference}`. */
  reactions: Record<string, SessionReactionGroup>;
  reactionSupport: 'supported' | 'unsupported' | 'unknown';
  reactionsComplete: boolean;
  /** Canonical UTC, six fractional digits. Compare strings, not JS milliseconds. */
  reactionUpdatedAt: string | null;
}

export interface SessionReactionGroup {
  /** Null means unknown, not zero or the number of known actors. */
  count: number | null;
  actors: Record<string, { isBot: boolean; receipt: string | null }>;
  actorsComplete: boolean;
}

/** Rollout read compatibility only; new operations already carry dictionary metadata. */
export function sessionMessageMetaFromWire(value: unknown, legacyRead = true): SessionMessageMeta | undefined {
  if (value === undefined) return undefined;
  const fail = (): never => { throw new TypeError('Invalid session reaction metadata'); };
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const closed = (v: unknown, keys: string[], optional: string[] = []): v is Record<string, unknown> =>
    record(v) && keys.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => keys.includes(k) || optional.includes(k));
  const reference = (v: string) => /^[a-z0-9-]+:.+$/u.test(v) && new TextEncoder().encode(v).length <= 1024 &&
    !/[\s\x00-\x20\x7f\u0085\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(v);
  if (!closed(value, ['reactions', 'reactionSupport', 'reactionsComplete'], ['reactionUpdatedAt'])) return fail();
  const meta = value as unknown as SessionMessageMeta;
  if (!Array.isArray(meta.reactions)) {
    if (!record(meta.reactions) || !['supported', 'unsupported', 'unknown'].includes(meta.reactionSupport) ||
        typeof meta.reactionsComplete !== 'boolean' || (meta.reactionSupport !== 'supported' && meta.reactionsComplete)) return fail();
    const stamp = meta.reactionUpdatedAt;
    if (stamp !== undefined && stamp !== null) {
      if (typeof stamp !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(stamp)) return fail();
      const millis = stamp.slice(0, 23) + 'Z';
      const date = new Date(millis);
      if (!Number.isFinite(date.getTime()) || date.toISOString() !== millis) return fail();
    }
    for (const [key, group] of Object.entries(meta.reactions)) {
      const colon = key.indexOf(':');
      const kind = key.slice(0, colon), reaction = key.slice(colon + 1);
      if (!reaction || [...reaction].length > 1024 || !(kind === 'custom' ? reference(reaction) :
          kind === 'unicode' && !/[\s\x00-\x20\x7f\u0085]/u.test(reaction))) return fail();
      if (!closed(group, ['count', 'actors', 'actorsComplete']) || !record(group.actors) || typeof group.actorsComplete !== 'boolean') return fail();
      const count = group.count, size = Object.keys(group.actors).length;
      if (count !== null && (typeof count !== 'number' || !Number.isInteger(count) || count < size || count > 2 ** 64 - 1)) return fail();
      if (group.actorsComplete && count !== size) return fail();
      for (const [id, member] of Object.entries(group.actors)) {
        if (!reference(id) || !closed(member, ['isBot', 'receipt']) || typeof member.isBot !== 'boolean' ||
            !(member.receipt === null || typeof member.receipt === 'string' && [...member.receipt].length > 0 && [...member.receipt].length <= 4096)) return fail();
      }
    }
    return { ...meta, reactionUpdatedAt: stamp ?? null };
  }
  if (!legacyRead) return fail();
  const legacy = meta.reactions as { reaction: { kind: string; value: string }; count: number | null;
    actors: { actor: { id: string; isBot: boolean }; receipt: string | null }[]; actorsComplete: boolean }[];
  const keys = new Set<string>();
  for (const group of legacy) {
    if (!closed(group, ['reaction', 'count', 'actors', 'actorsComplete']) ||
        !closed(group.reaction, ['kind', 'value']) || typeof group.reaction.value !== 'string' || !Array.isArray(group.actors)) return fail();
    const key = `${group.reaction.kind}:${group.reaction.value}`;
    if (keys.has(key)) return fail();
    keys.add(key);
    const actors = new Set<string>();
    for (const member of group.actors) {
      if (!closed(member, ['actor', 'receipt']) || !closed(member.actor, ['id', 'isBot']) || typeof member.actor.id !== 'string' || actors.has(member.actor.id)) return fail();
      actors.add(member.actor.id);
    }
  }
  return sessionMessageMetaFromWire({ ...meta, reactionUpdatedAt: meta.reactionUpdatedAt ?? null,
    reactions: Object.fromEntries(legacy.map(group => [`${group.reaction.kind}:${group.reaction.value}`, {
      count: group.count, actorsComplete: group.actorsComplete,
      actors: Object.fromEntries(group.actors.map(member => [member.actor.id, { isBot: member.actor.isBot, receipt: member.receipt }])),
    }])),
  });
}

/** Retain the freshest current projection; equal timestamps preserve object identity. */
export function newerSessionMessageMeta(current: SessionMessageMeta | undefined, incoming: SessionMessageMeta | undefined): SessionMessageMeta | undefined {
  if (!incoming) return current;
  if (!current) return incoming;
  if (current.reactionUpdatedAt !== null && (incoming.reactionUpdatedAt === null || incoming.reactionUpdatedAt <= current.reactionUpdatedAt)) return current;
  return incoming;
}

/** Read-only subscriber operation, separate from ACP and from native write requests. */
export interface RoomReactionTick {
  type: 'roomReaction';
  /** Present on the exact child stream; account notices have no speech position. */
  seq?: number;
  session_id: string;
  message_id: string;
  meta: SessionMessageMeta;
}

export interface SessionReactionOperation {
  type: 'addReaction' | 'removeReaction';
  agent_id: string;
  session_id: string;
  seq: number;
  message_id: string;
  target: { source: string; account: string; workspace: string | null; channel: string | null; thread: string | null; message: string };
  actor: { id: string; isBot: boolean };
  reaction: { kind: 'unicode' | 'custom'; value: string };
  receipt: string | null;
  meta: SessionMessageMeta;
}

/** Apply the resulting snapshot, never increment counts or replay actor deltas. */
export function applySessionReactionOperation<T extends AcpSessionMessage>(rows: T[], event: SessionReactionOperation | RoomReactionTick): T[] {
  const index = rows.findIndex(row => row.sessionId === event.session_id && (event.seq === undefined || row.seq === event.seq) && row.messageId === event.message_id);
  if (index < 0) return rows;
  const row = rows[index];
  const meta = newerSessionMessageMeta(row.meta, event.meta);
  if (meta === row.meta) return rows;
  const next = rows.slice();
  next[index] = { ...row, meta };
  return next;
}

/** One `session_messages` row (backend `SessionMessage`): the durable full-fidelity truth for a session. */
export interface AcpSessionMessage {
  /** Stable platform history identity; never an ACP wire field. */
  messageId?: string | null;
  sessionId: string;
  /** Per-session ordering; the store's "where are we" value (the ACP wire has no ordinals). */
  seq: number;
  role: 'user' | 'assistant' | 'tool';
  /** ACP-style settled payload at FULL fidelity — tool calls retained. */
  acp: Record<string, unknown>;
  /** Absent on older servers. Retain the authoritative snapshot without folding deltas. */
  meta?: SessionMessageMeta;
  /** Assistant-side end-of-turn marker; turns derive prompt→stop. */
  stopReason: string | null;
  createdAt: string | null;
  /** Null until delivery is durable: user rows stamp at turn commit, agent rows at persist (§15). */
  deliveredAt: string | null;
  /** Null until the covering turn commits; on user rows this is the "agent acted on this" receipt (§15). */
  completedAt: string | null;
  /** Author tuple; resolve via the session's participants. */
  participantKind: 'user' | 'agent' | null;
  participantId: string | null;
}

/** One page of a cursor-paginated endpoint. */
export interface AcpSessionPage<T> {
  items: T[];
  /** Opaque server cursor for the next page; null when exhausted. */
  nextCursor: string | null;
  /** The server has more eligible rows beyond this page. */
  hasMore: boolean;
}

export interface AcpSessionMessagePage extends AcpSessionPage<AcpSessionMessage> {
  importOutcome: SessionImportOutcome | null;
  /** Session event head read with the page's receipts; missing on older servers. */
  headSeq?: number | null;
}

export interface AcpSessionListOptions {
  agentId?: string;
  cursor?: string | null;
  limit?: number;
}

export interface AcpSessionUpdate {
  title?: string | null;
  mode?: 'ask' | 'auto' | 'none';
  /** Top-level merge; null values delete keys. Nested values replace. Stored limit: 16 KiB UTF-8 JSON. */
  meta?: Record<string, unknown>;
}

export interface AcpSessionMessagesOptions {
  /** Opaque cursor from a previous page's nextCursor; omitted starts at the newest message. */
  cursor?: string | null;
  limit?: number;
}

export interface SessionMessageEvent {
  type: 'sessionMessage';
  sessionId: string;
  message: AcpSessionMessage;
  /** Negotiated Room delivery only. Null means no earlier visible message. */
  previousMessageSeq?: number | null;
}

export interface TalkReceipt {
  streamId: string; seq: number; cause: TalkCause; messageId: string; committedSeq: number;
}

/** Recover a covered DM or author-only Room identity from history or sessionMessage. */
export function talkReceiptFromMessage(row: AcpSessionMessage): TalkReceipt | null {
  const { acp, messageId } = row;
  const talk = acp.talk;
  if (row.role !== 'user' || (acp.type !== 'user_message' && acp.type !== 'room_message') || !messageId || acp.messageId !== messageId ||
      !artifactRecord(talk) || typeof talk.streamId !== 'string' || !talk.streamId ||
      (acp.type === 'room_message' && talk.streamId !== messageId) ||
      typeof talk.seq !== 'number' || !Number.isSafeInteger(talk.seq) || talk.seq < 1) return null;
  const { cause } = talk;
  if (cause !== 'host_dual_timeout' && cause !== 'app_quiet_end' && cause !== 'app_explicit_end' && cause !== 'model_admit') return null;
  return { streamId: talk.streamId, seq: talk.seq, cause, messageId, committedSeq: row.seq };
}

/** A decision's seq names the trigger, a turn's seq names the durable completion. */
export type RoomRecentActivity = { agentId: string; createdAt: string } & (
  | { kind: 'compaction'; occurrenceId: string; status: 'in_progress' | 'completed' | 'failed' | 'cancelled' }
  | { kind: 'turn'; seq: number; messageSeq?: number | null; events?: RoomEvent[] }
  | {
    kind: 'decision';
    seq: number;
    mode: 'enforce' | 'shadow';
    choice: 'answer_now' | 'for_someone_else' | 'informational' | 'told_to_wait' | null;
    score: number | null;
    margin: number | null;
    reason: 'score' | 'state_size' | 'breaker' | 'timeout' | 'transport' | 'http' | 'response_size' | 'json' | 'answer';
    hold: boolean;
    firstMessageArmed: boolean;
    disposition: 'held' | 'proceed';
  }
);

type SubagentObserverOptions = { loginToken?: string; signal?: AbortSignal };

export type RoomSessionChange = 'title' | 'meta' | 'permission' | 'roster' | 'settings' | 'access' | 'created';

export interface SessionSubscribeOptions {
  /** With onRoomSync, opt in to exact child changes and reaction snapshots. */
  onRoomSessionChanged?: (change: RoomSessionChange) => void;
  onRoomReaction?: (event: RoomReactionTick & { seq: number }) => void;
  onRoomRosterChanged?: () => void;
  /** Requests registration-scoped Room delivery. Recover from durable WS reads on incomplete. */
  onRoomSync?: (state: 'ready' | 'legacy' | 'incomplete' | 'revoked' | 'disconnected') => void;
  /** Live changes only. Read getSessionGoal on each onReady. */
  onGoal?: (state: SessionGoal) => void | Promise<void>;
  /** Live Room decisions and completed turns. Null retires transient rows on disconnect. */
  onRoomRecentActivity?: (event: RoomRecentActivity | null) => void;
  /** Private opt-in for the agent owner. Null retires all calls on transport loss. */
  onRoomPermission?: (event: RoomPermissionEvent | null) => void;
  signal?: AbortSignal;
  /** Opt in to transient room activity; an empty snapshot clears indicators. */
  onRoomActivity?: (actors: { kind: 'agent' | 'user'; id: string }[]) => void;
  /** Optional typing sender for this registration, cleared on disconnect. */
  onTypingChannel?: (send: ((active: boolean) => void) | null) => void;
  /** Best-effort completed-turn wakeup for this exact session; REST remains authoritative. */
  onSessionActivity?: (snapshot: SessionSnapshot) => void | Promise<void>;
  /** Called after each correlated subscription ACK; resync history here if needed. */
  onReady?: () => void | Promise<void>;
}

/**
 * One full-text transcript hit (backend `GET /sessions/search`): the durable
 * message the query matched inside, with a server-built excerpt of the
 * surrounding transcript words. `score` is currently always null — full-text
 * match carries no rank.
 */
export interface AcpTranscriptSearchHit {
  sessionId: string;
  /** Authorized platform navigation metadata; null on older servers. */
  agentId: string | null;
  title: string | null;
  seq: number;
  role: string;
  /** ACP message identity when the matched frame carries one; resolve via the session's rendered messages. */
  messageId: string | null;
  excerpt: string;
  score: number | null;
}

export interface AcpTranscriptSearchOptions {
  /** Restrict the search to one session (in-transcript find); omitted searches every session the caller can read. */
  sessionId?: string;
  /** Opaque cursor from a previous page's nextCursor; omitted starts at the newest session activity. */
  cursor?: string | null;
  limit?: number;
}

/** Ascending durable-message window centered on `focusSeq` (backend `GET /sessions/{id}/messages/around`). */
export interface AcpSessionMessagesWindow {
  sessionId: string;
  focusSeq: number;
  items: AcpSessionMessage[];
}

/**
 * One verified agent roster entry on a room read (backend `RoomAgent`). The
 * name is a display fact; `agentId` is the stable identity.
 */
export interface RoomAgent {
  agentId: string;
  name: string;
  available?: boolean;
  /** The agent leg's native binding; null until Hyper-ACP binds it. */
  internalSessionId: string | null;
}

/**
 * One verified human roster entry on a room read (backend `RoomUser`). The
 * name is a cleaned display fact; `userId` is the stable identity.
 */
export interface RoomUser {
  userId: string;
  name: string;
  role: 'owner' | 'user';
}

export interface RoomParticipant {
  kind: 'user' | 'agent';
  id: string;
  role: 'owner' | 'user' | 'agent';
  handle: string;
  name: string;
}

export interface RoomParticipants {
  roomUrl: string;
  participants: RoomParticipant[];
}

/** Current membership or conversation access; identity is (kind, id). */
export interface RoomParticipantAccess {
  kind: 'user' | 'agent';
  id: string;
  name: string;
  handle: string;
  room_role: 'owner' | 'admin' | 'member';
  room_grant_id: string;
  admission_id: string;
  session_grant_id: string | null;
  access: 'room' | 'chat' | 'observe';
  can_read: boolean;
  can_post: boolean;
  can_list_grants: boolean;
}

export interface RoomAccessRoster {
  room_id: string;
  session_id: string | null;
  status: 'live' | 'archived';
  participants: RoomParticipantAccess[];
}

/** Explicit multiparty room (docs/MULTIPARTY.md) as the product API reads it. */
export interface RoomRecord {
  /** Child session UUID. The shared parent is roomId. */
  id: string;
  roomId: string;
  sessionId: string;
  kind: 'room';
  title: string | null;
  /** Current parent Markdown when supplied by the server, including an explicit empty string. */
  prompt?: string;
  promptConflict?: boolean;
  purpose: string;
  style: string;
  rules: string[];
  ownerId: string;
  agents: RoomAgent[];
  /** Includes configured agents outside the visible roster. */
  hasUnavailableAgents?: boolean;
  /** Humans on the roster: the owner first, then additions in audit order. */
  users: RoomUser[];
  /** Aggregate per-epoch token budget; null means unlimited. */
  tokenLimit: number | null;
  /** Effective turn allowance across agents in one session epoch the backend enforces (product default 25). */
  agentTurnLimit: number;
  /** The explicitly configured knob; null when this session inherits. */
  configuredAgentTurnLimit: number | null;
  configuredTokenLimit: number | null;
  status: 'live' | 'archived' | 'deleted';
  setupRevision: number;
  createdAt: string | null;
  updatedAt: string | null;
}

/** Room creation brief: the complete initial roster plus the two policy knobs. */
export interface RoomCreateOptions {
  /** null (or omitted) leaves the room untitled. */
  title?: string | null;
  /** Exact Markdown instead of legacy purpose/style/rules. */
  prompt?: string;
  purpose?: string;
  style?: string;
  rules?: string[];
  /** null (or omitted) leaves this field unconfigured. 0 removes the automatic-turn token allowance. */
  tokenLimit?: number | null;
  /** null (or omitted) leaves this field unconfigured. 0 disables automatic room turns. */
  agentTurnLimit?: number | null;
  /** Optional verbatim first message for this session; omitted/empty selects the configured default. */
  firstMessage?: string | null;
}

/**
 * Owner edits. Omitted fields are preserved;
 * explicit null clears brief text and restores a policy knob's product
 * default. Policy changes take effect at the next human-message epoch.
 */
export interface RoomUpdateOptions {
  title?: string | null;
  /** Exact Markdown instead of legacy purpose/style/rules. Omit to preserve; '' clears. */
  prompt?: string;
  purpose?: string | null;
  style?: string | null;
  rules?: string[] | null;
  tokenLimit?: number | null;
  agentTurnLimit?: number | null;
  status?: 'live' | 'archived';
}

/** One canonical room message committed by the authenticated owner. */
export interface RoomMessage {
  sessionId: string;
  messageId: string;
  seq: number;
  epochId: string;
  senderId: string;
  senderKind: 'user';
  senderName: string;
  body: string;
  replyTo: string | null;
  /** Agent ids the message explicitly names; empty when it names no agent. */
  mentions: string[];
  createdAt: string | null;
  /** Backend-owned per-agent delivery evidence; keys are agent UUIDs. */
  fanout: Record<string, boolean>;
}

/** One uploaded room attachment with the backend's per-agent delivery report. */
export interface RoomAttachment {
  attachmentId: string;
  name: string;
  mimeType: string;
  size: number;
  deliveries: { agentId: string; delivered: boolean; reason: string | null }[];
}

function pick<T>(row: Record<string, unknown>, snake: string, camel: string): T | undefined {
  const value = row[snake] ?? row[camel];
  return value as T | undefined;
}

/**
 * Parse the backend participant `native_config`. Absent (older servers) and
 * null both read as null — never a silent absence of the leg's evidence; a
 * malformed envelope is a contract change and fails loudly. Catalog entries
 * pass through verbatim: they are native-owned ACP objects, exactly like the
 * catalogs `session/resume` and `session/set_config_option` carry.
 */
function nativeConfigFromWire(value: unknown): AcpSessionNativeConfig | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid native session config');
  const { configOptions, modes } = value as { configOptions?: unknown; modes?: unknown };
  if (!(configOptions === undefined || configOptions === null || Array.isArray(configOptions))
      || !(modes === undefined || modes === null || (typeof modes === 'object' && !Array.isArray(modes)))) {
    throw new TypeError('Invalid native session config');
  }
  return {
    configOptions: Array.isArray(configOptions) ? configOptions as SessionConfigOption[] : null,
    modes: modes === undefined || modes === null ? null : modes as SessionModeState,
  };
}

function participantFromWire(row: Record<string, unknown>): AcpSessionParticipant {
  const kind = row.kind;
  const cursorPos = pick<unknown>(row, 'cursor_pos', 'cursorPos');
  const permission = row.room_permission;
  return {
    kind: kind === 'user' ? 'user' : 'agent',
    participantId: String(pick<unknown>(row, 'participant_id', 'participantId') ?? ''),
    internalSessionId: pick<string>(row, 'internal_session_id', 'internalSessionId') ?? null,
    cursorPos: typeof cursorPos === 'number' ? cursorPos : Number(cursorPos ?? 0),
    nativeConfig: nativeConfigFromWire(pick<unknown>(row, 'native_config', 'nativeConfig')),
    ...(artifactRecord(permission) && typeof permission.grant_id === 'string' && permission.grant_id &&
      (permission.mode === 'ask' || permission.mode === 'none' || permission.mode === 'auto') &&
      typeof permission.revision === 'number' && Number.isSafeInteger(permission.revision) && permission.revision >= 0
      ? { roomPermission: { mode: permission.mode, revision: permission.revision, grantId: permission.grant_id } } : {}),
  };
}

function sessionFromWire(row: Record<string, unknown>): AcpSessionRecord {
  const keywords = pick<unknown>(row, 'summary_keywords', 'summaryKeywords');
  const participants = row.participants;
  return {
    id: String(row.id ?? ''),
    meta: (row.meta ?? {}) as Record<string, unknown>,
    ...(row.mode !== undefined ? { mode: row.mode as AcpSessionRecord['mode'] } : {}),
    source: typeof row.source === 'string' ? row.source : null,
    externalUrl: pick<string>(row, 'external_url', 'externalUrl') ?? null,
    importOutcome: pick<SessionImportOutcome>(row, 'import_outcome', 'importOutcome') ?? null,
    createdAt: pick<string>(row, 'created_at', 'createdAt') ?? null,
    updatedAt: pick<string>(row, 'updated_at', 'updatedAt') ?? null,
    summaryText: pick<string>(row, 'summary_text', 'summaryText') ?? null,
    summaryKeywords: Array.isArray(keywords) ? keywords.map(String) : [],
    participants: Array.isArray(participants)
      ? participants.filter((participant) => participant && typeof participant === 'object').map(participantFromWire)
      : [],
    // Absent on an older Backend: only an explicit true is private.
    private: row.private === true,
    privacyKnown: typeof row.private === 'boolean',
  };
}

function receiptFromWire(row: Record<string, unknown>): AcpSessionReceipt {
  const role = row.role;
  return {
    messageId: String(pick<unknown>(row, 'message_id', 'messageId') ?? ''),
    role: role === 'user' || role === 'tool' ? role : 'assistant',
    participantId: pick<string>(row, 'participant_id', 'participantId') ?? null,
    createdAt: pick<string>(row, 'created_at', 'createdAt') ?? null,
    deliveredAt: pick<string>(row, 'delivered_at', 'deliveredAt') ?? null,
    completedAt: pick<string>(row, 'completed_at', 'completedAt') ?? null,
  };
}

function sessionStateFromWire(row: Record<string, unknown>): AcpSessionState {
  const lastMessageId = pick<unknown>(row, 'last_message_id', 'lastMessageId');
  const messageCount = pick<unknown>(row, 'message_count', 'messageCount');
  const headSeq = pick<unknown>(row, 'head_seq', 'headSeq');
  const receipts = row.receipts;
  const agentState = pick<unknown>(row, 'agent_state', 'agentState');
  return {
    ...sessionFromWire(row),
    lastMessageId: typeof lastMessageId === 'string' && lastMessageId ? lastMessageId : null,
    messageCount: typeof messageCount === 'number' ? messageCount : Number(messageCount ?? 0) || 0,
    headSeq: typeof headSeq === 'number' ? headSeq : Number(headSeq ?? 0) || 0,
    receipts: Array.isArray(receipts)
      ? receipts.filter((receipt) => receipt && typeof receipt === 'object').map(receiptFromWire)
      : [],
    agentState: agentState === 'live' || agentState === 'archived' || agentState === 'deleted' ? agentState : null,
  };
}

function messageFromWire(row: Record<string, unknown>): AcpSessionMessage {
  const seq = row.seq;
  const role = row.role;
  return {
    messageId: pick<string>(row, 'message_id', 'messageId') ?? null,
    sessionId: String(pick<unknown>(row, 'session_id', 'sessionId') ?? ''),
    seq: typeof seq === 'number' ? seq : Number(seq ?? 0),
    role: role === 'user' || role === 'tool' ? role : 'assistant',
    acp: productArtifactAcpFromWire((row.acp && typeof row.acp === 'object' ? row.acp : {}) as Record<string, unknown>),
    ...(row.meta !== undefined ? { meta: sessionMessageMetaFromWire(row.meta) } : {}),
    stopReason: pick<string>(row, 'stop_reason', 'stopReason') ?? null,
    createdAt: pick<string>(row, 'created_at', 'createdAt') ?? null,
    deliveredAt: pick<string>(row, 'delivered_at', 'deliveredAt') ?? null,
    completedAt: pick<string>(row, 'completed_at', 'completedAt') ?? null,
    participantKind: pick<AcpSessionMessage['participantKind']>(row, 'participant_kind', 'participantKind') ?? null,
    participantId: pick<string>(row, 'participant_id', 'participantId') ?? null,
  };
}

function pageFromWire<T>(payload: Record<string, unknown>, parse: (row: Record<string, unknown>) => T): AcpSessionPage<T> {
  const rows = payload.items;
  const cursor = pick<unknown>(payload, 'next_cursor', 'nextCursor');
  const more = pick<unknown>(payload, 'has_more', 'hasMore');
  return {
    items: Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object').map(parse) : [],
    nextCursor: typeof cursor === 'string' && cursor ? cursor : null,
    hasMore: more === true,
  };
}

/** History recovery must never interpret a malformed page as completed history. */
function messagePageFromWire(value: unknown): AcpSessionMessagePage {
  const record = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  const fail = (): never => { throw new TypeError('Invalid session message page'); };
  if (!record(value) || !Array.isArray(value.items)) return fail();
  // An explicit snake-case field, even null, must not be masked by a valid alias.
  const field = (row: Record<string, unknown>, snake: string, camel: string) =>
    Object.hasOwn(row, snake) ? row[snake] : row[camel];
  const more = field(value, 'has_more', 'hasMore');
  const cursor = field(value, 'next_cursor', 'nextCursor');
  if (typeof more !== 'boolean' ||
      !(cursor === undefined || cursor === null || typeof cursor === 'string') ||
      (more && (typeof cursor !== 'string' || cursor.length === 0))) return fail();
  const items = value.items.map((row: unknown) => {
    if (!record(row)) return fail();
    const sessionId = field(row, 'session_id', 'sessionId');
    const messageId = field(row, 'message_id', 'messageId');
    // Older responses encode ordinals as decimal strings.
    const seq = typeof row.seq === 'string' && /^\d+$/.test(row.seq) ? Number(row.seq) : row.seq;
    if (typeof sessionId !== 'string' || sessionId.length === 0 ||
        !Number.isSafeInteger(seq) || (seq as number) < 1 ||
        !['user', 'assistant', 'tool'].includes(row.role as string) || !record(row.acp) ||
        !(messageId === undefined || messageId === null || typeof messageId === 'string')) return fail();
    return messageFromWire(row);
  });
  return { items, nextCursor: typeof cursor === 'string' && cursor ? cursor : null, hasMore: more,
    headSeq: pick<number>(value, 'head_seq', 'headSeq') ?? null,
    importOutcome: pick<SessionImportOutcome>(value, 'import_outcome', 'importOutcome') ?? null };
}

function roomAgentFromWire(row: Record<string, unknown>): RoomAgent {
  const internalSessionId = pick<unknown>(row, 'internal_session_id', 'internalSessionId');
  return {
    agentId: String(pick<unknown>(row, 'agent_id', 'agentId') ?? ''),
    ...(typeof row.available === 'boolean' ? { available: row.available } : {}),
    name: typeof row.name === 'string' ? row.name : '',
    internalSessionId: internalSessionId === undefined || internalSessionId === null ? null : String(internalSessionId),
  };
}

function roomUserFromWire(row: Record<string, unknown>): RoomUser {
  return {
    userId: String(pick<unknown>(row, 'user_id', 'userId') ?? ''),
    name: typeof row.name === 'string' ? row.name : '',
    role: row.role === 'owner' ? 'owner' : 'user',
  };
}

function nullableLimit(value: unknown): number | null {
  if (value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) return value;
  throw new TypeError('Invalid required budget field');
}

function checkedLimits<T extends {token_limit:number|null; agent_turn_limit:number|null}>(row:T):T {
  nullableLimit(row.token_limit);
  nullableLimit(row.agent_turn_limit);
  return row;
}

function checkedBudgets(row:SessionBudgets):SessionBudgets {
  checkedLimits(row);
  nullableLimit(row.effective_token_limit);
  if (nullableLimit(row.effective_agent_turn_limit) === null) throw new TypeError('Invalid effective turn limit');
  return row;
}

/** Read both generations without deriving legacy fields from raw Markdown. */
function roomBriefFromWire(row: { prompt?: unknown; prompt_conflict?: unknown; purpose?: unknown; style?: unknown; rules?: unknown }) {
  checkRoomSettings(row, 'read');
  if (row.prompt_conflict !== undefined && typeof row.prompt_conflict !== 'boolean') {
    throw new TypeError('Invalid room prompt conflict');
  }
  return {
    ...(typeof row.prompt === 'string' ? { prompt: row.prompt } : {}),
    purpose: typeof row.purpose === 'string' ? row.purpose : '',
    style: typeof row.style === 'string' ? row.style : '',
    rules: Array.isArray(row.rules) ? row.rules.slice() : [],
  };
}

function roomParentFromWire<T extends RoomParent>(row: T): T {
  return { ...row, ...roomBriefFromWire(row) };
}

/** Normalize one backend `RoomRecord`; refuses non-room payloads. */
function roomFromWire(row: Record<string, unknown>): RoomRecord {
  if (row.kind !== 'room' || typeof row.room_id !== 'string' || row.session_id !== row.id ||
      typeof row.session_id !== 'string' || row.room_id === row.session_id) throw new TypeError('Invalid room record response');
  const agents = row.agents;
  const users = row.users;
  const agentTurnLimit = pick<unknown>(row, 'agent_turn_limit', 'agentTurnLimit');
  const setupRevision = pick<unknown>(row, 'setup_revision', 'setupRevision');
  const status = row.status;
  const integer = (value: unknown): number | null =>
    typeof value === 'number' && Number.isInteger(value) ? value : null;
  // agentTurnLimit and setupRevision are required on the wire; defaulting them
  // here would fabricate policy facts (0 disables turns).
  if ((row.rules === undefined && row.prompt === undefined) ||
      !Array.isArray(agents) || typeof status !== 'string' ||
      (integer(agentTurnLimit) === null || (agentTurnLimit as number) < 0 || !Number.isSafeInteger(agentTurnLimit)) || integer(setupRevision) === null) {
    throw new TypeError('Invalid room record response');
  }
  return {
    id: String(row.id ?? ''),
    roomId: row.room_id,
    sessionId: row.session_id,
    kind: 'room',
    title: row.title === undefined || row.title === null ? null : String(row.title),
    ...roomBriefFromWire(row),
    ...(typeof row.prompt_conflict === 'boolean' ? { promptConflict: row.prompt_conflict } : {}),
    ownerId: String(pick<unknown>(row, 'owner_id', 'ownerId') ?? ''),
    ...(typeof row.has_unavailable_agents === 'boolean' ? { hasUnavailableAgents: row.has_unavailable_agents } : {}),
    agents: agents.filter((agent) => agent && typeof agent === 'object').map(roomAgentFromWire),
    // Backends before humans-in-rooms omit the roster; an empty list keeps
    // their room reads working.
    users: Array.isArray(users)
      ? users.filter((user) => user && typeof user === 'object').map(roomUserFromWire)
      : [],
    tokenLimit: nullableLimit(row.token_limit),
    agentTurnLimit: agentTurnLimit as number,
    configuredAgentTurnLimit: nullableLimit(row.configured_agent_turn_limit),
    configuredTokenLimit: nullableLimit(row.configured_token_limit),
    status: status as RoomRecord['status'],
    setupRevision: setupRevision as number,
    createdAt: pick<string>(row, 'created_at', 'createdAt') ?? null,
    updatedAt: pick<string>(row, 'updated_at', 'updatedAt') ?? null,
  };
}

// Compare UUID identity without changing the caller's spelling on the wire.
function canonicalUuid(value: string): string | undefined {
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(value)) return undefined;
  return value.replace(/-/g, '').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function contextSessionId(value: string): string {
  const id = typeof value === 'string' && canonicalUuid(value);
  if (!id) throw new TypeError('Invalid session UUID');
  return id;
}

function roomAccessRoster(data: RoomAccessRoster, id: string, child: boolean): RoomAccessRoster {
  const canonical = (value: string) => typeof value === 'string' && canonicalUuid(value) === value;
  if (!canonical(data?.room_id) || data.session_id !== (child ? id : null) ||
      (child ? data.room_id === id : data.room_id !== id) ||
      !['live', 'archived'].includes(data.status) || !Array.isArray(data.participants)) {
    throw new TypeError('Invalid Room participant scope');
  }
  const subjects = new Set<string>();
  const handles = new Set<string>();
  const participants = data.participants.map(row => {
    if (!row || !canonical(row.id) || !canonical(row.room_grant_id) || !canonical(row.admission_id) ||
        typeof row.handle !== 'string' || !row.handle.trim() || typeof row.name !== 'string' || !row.name.trim() ||
        subjects.has(`${row.kind}:${row.id}`) || handles.has(row.handle) ||
        !(row.kind === 'user' && ['owner', 'admin', 'member'].includes(row.room_role) ||
          row.kind === 'agent' && row.room_role === 'member') ||
        (child ? !(row.access === 'chat' || row.kind === 'agent' && row.access === 'observe') : row.access !== 'room') ||
        (row.session_grant_id === null ? child && row.room_role !== 'owner' : !child || !canonical(row.session_grant_id)) ||
        typeof row.can_read !== 'boolean' || (!row.can_read && (child || row.kind === 'user')) ||
        row.can_list_grants !== (row.room_role !== 'member') ||
        row.can_post !== (data.status === 'live' && row.access === 'chat')) {
      throw new TypeError('Invalid Room participant access');
    }
    subjects.add(`${row.kind}:${row.id}`);
    handles.add(row.handle);
    const { kind, id, handle, name, room_role, room_grant_id, admission_id, session_grant_id,
      access, can_read, can_post, can_list_grants } = row;
    return { kind, id, handle, name, room_role, room_grant_id, admission_id, session_grant_id,
      access, can_read, can_post, can_list_grants };
  });
  return { room_id: data.room_id, session_id: data.session_id, status: data.status, participants };
}

function roomMessageFromWire(row: Record<string, unknown>, sessionId: string, messageId: string): RoomMessage {
  const seq = row.seq;
  const fanout = row.fanout;
  if (typeof fanout !== 'object' || fanout === null || Array.isArray(fanout)) {
    throw new TypeError('Invalid room message response');
  }
  return {
    sessionId,
    messageId,
    seq: typeof seq === 'number' ? seq : Number(seq ?? 0),
    epochId: String(pick<unknown>(row, 'epoch_id', 'epochId') ?? ''),
    senderId: String(pick<unknown>(row, 'sender_id', 'senderId') ?? ''),
    // The REST surface commits authenticated owner messages only; the wire
    // kind is 'user' today and any other value is a contract change.
    senderKind: 'user',
    senderName: pick<string>(row, 'sender_name', 'senderName') ?? '',
    body: typeof row.body === 'string' ? row.body : '',
    replyTo: pick<string>(row, 'reply_to', 'replyTo') ?? null,
    mentions: Array.isArray(row.mentions) ? (row.mentions as unknown[]).map(String) : [],
    createdAt: pick<string>(row, 'created_at', 'createdAt') ?? null,
    fanout: Object.fromEntries(
      Object.entries(fanout as Record<string, unknown>).map(([key, value]) => [key, value === true]),
    ),
  };
}

function roomAttachmentFromWire(row: Record<string, unknown>): RoomAttachment {
  const invalid = () => new TypeError('Invalid room attachment response');
  const size = row.size;
  const deliveries = row.deliveries;
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 0 || !Array.isArray(deliveries)) throw invalid();
  const parsed = (deliveries as unknown[]).map((entry): { agentId: string; delivered: boolean; reason: string | null } => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw invalid();
    const delivery = entry as Record<string, unknown>;
    const agentId = pick<unknown>(delivery, 'agent_id', 'agentId');
    const reason = delivery.reason;
    if (typeof agentId !== 'string' || typeof delivery.delivered !== 'boolean' ||
        !(reason === null || reason === undefined || typeof reason === 'string')) throw invalid();
    return { agentId, delivered: delivery.delivered as boolean, reason: typeof reason === 'string' ? reason : null };
  });
  const attachmentId = pick<unknown>(row, 'attachment_id', 'attachmentId');
  const name = pick<unknown>(row, 'name', 'name');
  const mimeType = pick<unknown>(row, 'mime_type', 'mimeType');
  if (typeof attachmentId !== 'string' || typeof name !== 'string' || typeof mimeType !== 'string') throw invalid();
  return { attachmentId, name, mimeType, size, deliveries: parsed };
}

/** The room reactions endpoints reply with the same meta shape as session messages. */
function roomReactionFromWire(row: Record<string, unknown>, expected: string): { messageId: string; meta: SessionMessageMeta } {
  const messageId = pick<unknown>(row, 'message_id', 'messageId');
  const meta = sessionMessageMetaFromWire(row.meta);
  if (messageId !== expected || meta === undefined) throw new TypeError('Invalid room reaction response');
  return { messageId, meta };
}

/** Use the active period's `id` for changes. `member_grant_id` can identify the original admission. */
export interface GrantPeriod {
  id: string;
  room_id: string | null;
  session_id: string | null;
  subject_type: 'user' | 'agent';
  subject_id: string;
  role: 'owner' | 'admin' | 'member';
  created_at: string;
  created_by_type: 'user' | 'agent' | 'system';
  created_by_id: string;
  revoked_at: string | null;
  revoked_by_type: 'user' | 'agent' | 'system' | null;
  revoked_by_id: string | null;
  member_grant_id: string | null;
  issued_under_room_grant_id: string | null;
  revoked_under_room_grant_id: string | null;
  removed_with_member_grant_id: string | null;
}

export interface SessionBudgets { agent_turn_limit: number | null; token_limit: number | null; effective_agent_turn_limit: number; effective_token_limit: number | null }
export interface RoomParent {
  /** Older servers omit the caller's role. */
  viewer_role?: 'owner' | 'admin' | 'member';
  prompt_conflict?: boolean;
  agent_turn_limit: number | null; token_limit: number | null;
  prompt?: string;
  id: string; title: string | null; purpose: string; style: string; rules: string[];
  status: 'live' | 'archived' | 'deleted'; created_at: string;
}
export interface RoomCreated extends RoomParent { session_id: string | null }

export type RoomInvitationTarget = ({ email: string; user_id?: never } | { user_id: string; email?: never })
  & { session_ids?: readonly string[] };

export interface RoomInvitationSessionGrant {
  session_id: string;
  grant_id: string;
}

export interface RoomInvitation {
  invitation_id: string;
  room_id: string;
  session_ids: string[];
  status: 'pending' | 'accepted' | 'cancelled' | 'declined' | 'expired';
  created_at: string;
  expires_at: string;
  room_title?: string | null;
  inviter_name?: string | null;
  member_grant_id?: string | null;
  session_grants?: RoomInvitationSessionGrant[] | null;
  email_sent?: boolean | null;
  email_status?: 'accepted' | 'test_mode' | 'unavailable' | 'failed' | 'unknown' | 'not_attempted' | null;
}

export interface RoomInvitationList { invitations: RoomInvitation[] }

function invitationId(value: string): string {
  const id = typeof value === 'string' && canonicalUuid(value);
  if (!id) throw new TypeError('Invalid room invitation UUID');
  return id;
}

function invitationReceipt(row: RoomInvitation, expected: {
  room?: string; id?: string; status?: RoomInvitation['status']; selected?: string[];
} = {}): RoomInvitation {
  const timestamp = (value: string) => typeof value === 'string' && value.includes('T') && Number.isFinite(Date.parse(value));
  if (!row || (expected.room && expected.room !== row.room_id) || (expected.id && expected.id !== row.invitation_id)
      || (expected.status && expected.status !== row.status)
      || !Array.isArray(row.session_ids) || !timestamp(row.created_at) || !timestamp(row.expires_at)
      || !['pending', 'accepted', 'cancelled', 'declined', 'expired'].includes(row.status)
      || (row.email_sent != null && typeof row.email_sent !== 'boolean')
      || (row.email_status != null && !['accepted', 'test_mode', 'unavailable', 'failed', 'unknown', 'not_attempted'].includes(row.email_status))
      || [row.room_title, row.inviter_name].some(value => value != null && typeof value !== 'string')) {
    throw new TypeError('Invalid room invitation receipt');
  }
  const { status, created_at, expires_at } = row;
  const result: RoomInvitation = {
    invitation_id: invitationId(row.invitation_id), room_id: invitationId(row.room_id),
    session_ids: row.session_ids.map(invitationId), status, created_at, expires_at,
  };
  const sessions = new Set(result.session_ids);
  if (sessions.size !== result.session_ids.length || (expected.selected &&
      (sessions.size !== expected.selected.length || expected.selected.some(id => !sessions.has(id))))) {
    throw new TypeError('Invalid room invitation receipt: session selection');
  }
  if (status === 'accepted') {
    if (!row.member_grant_id || !Array.isArray(row.session_grants)) throw new TypeError('Missing room invitation grants');
    const periods = new Set([invitationId(row.member_grant_id)]);
    result.session_grants = row.session_grants.map(grant => {
      const session_id = invitationId(grant?.session_id), grant_id = invitationId(grant?.grant_id);
      if (!sessions.delete(session_id) || periods.has(grant_id)) throw new TypeError('Invalid room invitation grants');
      periods.add(grant_id);
      return { session_id, grant_id };
    });
    if (sessions.size) throw new TypeError('Missing room invitation grants');
  } else {
    if (row.member_grant_id != null || (row.session_grants != null &&
        (!Array.isArray(row.session_grants) || row.session_grants.length))) {
      throw new TypeError('Unexpected room invitation grants');
    }
    if (row.session_grants !== undefined) result.session_grants = row.session_grants;
  }
  if (row.room_title !== undefined) result.room_title = row.room_title;
  if (row.inviter_name !== undefined) result.inviter_name = row.inviter_name;
  if (row.member_grant_id !== undefined) result.member_grant_id = row.member_grant_id === null ? null : invitationId(row.member_grant_id);
  if (row.email_sent !== undefined) result.email_sent = row.email_sent;
  if (row.email_status !== undefined) result.email_status = row.email_status;
  return result;
}
export interface JoinedRoomChild {
  id: string; room_id: string; title: string | null; has_access?: true;
  token_limit: number | null; agent_turn_limit: number | null;
}
export interface UnjoinedChild {
  id: string; room_id: string; title: string | null; has_access: false;
  token_limit?: never; agent_turn_limit?: never;
}
export type RoomChild = JoinedRoomChild | UnjoinedChild;

function participantReceipt(row: Record<string, unknown>, sessionId: string): RoomRecord | UnjoinedChild {
  const child = canonicalUuid(sessionId) ?? sessionId;
  if (typeof row.id !== 'string' || (canonicalUuid(row.id) ?? row.id) !== child ||
      typeof row.room_id !== 'string' || !row.room_id.trim() || (canonicalUuid(row.room_id) ?? row.room_id) === child) {
    throw new TypeError('Invalid participant receipt');
  }
  if (row.has_access !== false) return roomFromWire(row);
  if (row.title !== null && typeof row.title !== 'string') throw new TypeError('Invalid participant receipt');
  return { id: child, room_id: row.room_id, title: row.title, has_access: false };
}
export interface RoomAgentReceipt {
  session_id: string; agent_id: string; member_grant_id: string; grant_id: string;
}
export interface RoomPage<T> { items: T[]; next_cursor: string | null }

// A transport failure can follow a successful commit. Keep the cause for
// diagnostics and tell callers to reconcile rather than submit the write again.
function lostCreationReceipt(error: unknown): never {
  if (error instanceof TypeError || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) {
    throw new Error('Outcome unknown: no creation receipt received. Check the catalog or session history before retrying.', { cause: error });
  }
  throw error;
}

/** Caller-scoped session and room API on the agents gateway base (`/agents`). */
export interface ArtifactRevision {
  sessionId: string;
  artifactId: string;
  /** Positive immutable snapshot revision. */
  rev: number;
  uri: string;
  artifact: {
    v: 1;
    data: Record<string, unknown>;
    title?: string;
    /** Supported authored replies only; host-owned reviews never reuse this object. */
    interaction?: ArtifactInteractionDictionary;
  };
  provenance: unknown[];
  /** Current host state, absent on evidence-only artifacts. Only pending interactions are answerable. */
  decision?: 'pending' | 'answered' | 'dismissed' | 'expired';
  expiresAt?: string;
  /** Host-attributed durable outcome; absent while a question is pending. */
  receipt?: {
    requestId: string;
    optionId?: string;
    /** Multi-select receipts use canonical authored option order. */
    optionIds?: string[];
    /** Durable authored text answer. */
    text?: string;
    actorId: string;
    resolvedAt: string;
  };
}

interface ArtifactResolutionBase {
  v: 1;
  /** Displayed immutable snapshot revision. */
  rev: number;
  /** Stable idempotency key; retry an uncertain submission with the same complete body. */
  requestId: string;
}

/** Closed product-resolution input. The server verifies every offered value and owns keyed comparisons. */
export type ArtifactResolutionRequest = ArtifactResolutionBase & (
  | { intent: 'choose'; optionId: string; optionIds?: never; text?: never }
  | { intent: 'choose'; optionId?: never; /** Use MultiSelectInteraction.canonicalOptionIds for the normal authored-order path. */ optionIds: string[]; text?: never }
  | { intent: 'answer'; text: string; optionId?: never; optionIds?: never }
  | { intent: 'dismiss'; optionId?: never; optionIds?: never; text?: never }
);

function artifactRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Preserve a valid multi-select receipt in authored option order without rejecting other reads. */
function canonicalMultiSelectReceipt(value: ArtifactRevision): ArtifactRevision {
  const interaction = value.artifact.interaction;
  const receipt = value.receipt;
  if (interaction?.kind !== 'multi-select' || !receipt || !Array.isArray(receipt.optionIds)) return value;
  const ids = receipt.optionIds;
  const order = new Map(interaction.options.map((option, index) => [option.id, index]));
  if (ids.some(id => typeof id !== 'string' || !order.has(id)) || new Set(ids).size !== ids.length) return value;
  const optionIds = [...ids].sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
  if (optionIds.every((id, index) => id === ids[index])) return value;
  return { ...value, receipt: { ...receipt, optionIds } };
}

function artifactRevisionFromWire(value: unknown): ArtifactRevision {
  if (!artifactRecord(value)) return value as ArtifactRevision;
  const artifact = value.artifact;
  if (!artifactRecord(artifact) || !Object.hasOwn(artifact, 'interaction')) return value as unknown as ArtifactRevision;
  if (artifact.v === 1 && isSupportedArtifactInteraction(artifact.interaction)) {
    return canonicalMultiSelectReceipt(value as unknown as ArtifactRevision);
  }
  const { interaction: _unsupported, ...display } = artifact;
  return { ...value, artifact: display } as unknown as ArtifactRevision;
}

/** Product artifact frames share the REST safety gate; native ACP payloads remain untouched. */
function productArtifactAcpFromWire(value: Record<string, unknown>): Record<string, unknown> {
  if (value.type !== 'artifact' || !artifactRecord(value.revision)) return value;
  return { ...value, revision: artifactRevisionFromWire(value.revision) };
}

/**
 * Narrow a committed artifact publication from the existing session observer.
 * Resolution rows intentionally return null: they do not carry a full revision.
 * The caller retains the original message for sequence, publisher and timestamp.
 */
export function artifactRevisionFromSessionEvent(event: SessionMessageEvent): ArtifactRevision | null {
  if (event.type !== 'sessionMessage' || !event.sessionId || !event.message ||
      event.message.sessionId !== event.sessionId) return null;
  const acp = event.message.acp;
  if (!artifactRecord(acp) || acp.type !== 'artifact' || !artifactRecord(acp.revision)) return null;
  const revision = artifactRevisionFromWire(acp.revision);
  if (revision.sessionId !== event.sessionId || typeof revision.artifactId !== 'string' || !revision.artifactId ||
      !Number.isSafeInteger(revision.rev) || revision.rev < 1 || !artifactRecord(revision.artifact) ||
      revision.artifact.v !== 1 || !artifactRecord(revision.artifact.data)) return null;
  return revision;
}

function validResolutionUnicode(value: string): boolean {
  return [...value].every(character => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0xd800 || code > 0xdfff;
  });
}

function checkedArtifactResolution(request: ArtifactResolutionRequest): ArtifactResolutionRequest {
  const invalid = () => new TypeError('Invalid artifact resolution');
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      Object.keys(request).some(key => !['v', 'rev', 'requestId', 'intent', 'optionId', 'optionIds', 'text'].includes(key)) ||
      request.v !== 1 || !Number.isSafeInteger(request.rev) || request.rev < 1 ||
      typeof request.requestId !== 'string' || request.requestId.trim().length === 0 ||
      [...request.requestId].length > 128 || !validResolutionUnicode(request.requestId)) throw invalid();
  const base = { v: 1 as const, rev: request.rev, requestId: request.requestId };
  const present = (key: 'optionId' | 'optionIds' | 'text') => Object.hasOwn(request, key);
  if (request.intent === 'dismiss') {
    if (present('optionId') || present('optionIds') || present('text')) throw invalid();
    return { ...base, intent: 'dismiss' };
  }
  if (request.intent === 'answer') {
    if (present('optionId') || present('optionIds') || typeof request.text !== 'string') throw invalid();
    const text = request.text.trim();
    if (!text || [...text].length > 240 || !validResolutionUnicode(text)) throw invalid();
    return { ...base, intent: 'answer', text };
  }
  if (request.intent !== 'choose' || present('text') || present('optionId') === present('optionIds')) throw invalid();
  if (present('optionId')) {
    if (typeof request.optionId !== 'string' || request.optionId.trim().length === 0 ||
        !validResolutionUnicode(request.optionId)) throw invalid();
    return { ...base, intent: 'choose', optionId: request.optionId };
  }
  if (!Array.isArray(request.optionIds) || request.optionIds.length === 0 ||
      request.optionIds.some(id => typeof id !== 'string' || id.trim().length === 0 || !validResolutionUnicode(id)) ||
      new Set(request.optionIds).size !== request.optionIds.length) throw invalid();
  // Preserve the exact request array; Backend owns option membership and canonical receipt ordering.
  return { ...base, intent: 'choose', optionIds: [...request.optionIds] };
}

export interface SessionMessageResubmit {
  session_id: string;
  seq: number;
  message_id: string | null;
  state: 'queued';
}

export interface SessionPromptCapabilities {
  session_id: string;
  agent_id: string;
  status: 'unknown' | 'observed';
  leg_id: string | null;
  prompt_capabilities: ({ image?: boolean; audio?: boolean; embeddedContext?: boolean } & Record<string, unknown>) | null;
}

function operationId(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..') throw new TypeError('Invalid ID');
  return canonicalUuid(value) ?? value;
}

function nullableText(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

export interface SessionDeleted {
  id: string;
  room_id: string | null;
  status: 'deleted';
  deleted_at: string;
}

function validReceiptTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.startsWith('0000')) return false;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) return false;
  // Round-trip the wall clock without the offset to detect Date's calendar and 24:00 rollover.
  const clock = new Date(`${match[1]}Z`);
  return Number.isFinite(clock.getTime()) && clock.toISOString().startsWith(match[1]);
}

function receiptId(value: unknown, expected: string): boolean {
  return typeof value === 'string' && value === canonicalUuid(expected);
}

function invalidMutation(operation: string): never {
  throw new TypeError(`Invalid ${operation} receipt; outcome unknown`);
}

type ParentPatch = Omit<RoomUpdateOptions, 'tokenLimit' | 'agentTurnLimit'> &
  Partial<Pick<RoomParent, 'agent_turn_limit' | 'token_limit'>>;

function checkedParentUpdate(row: RoomParent, roomId: string, patch: ParentPatch): RoomParent {
  if (!receiptId(row.id, roomId) || row.viewer_role !== 'owner' ||
      (row.status !== 'live' && row.status !== 'archived') || !validReceiptTimestamp(row.created_at) ||
      !nullableText(row.title) || typeof row.prompt !== 'string' || typeof row.prompt_conflict !== 'boolean' ||
      typeof row.purpose !== 'string' || typeof row.style !== 'string' || !Array.isArray(row.rules) ||
      (patch.title !== undefined && row.title !== (patch.title?.trim() || null)) ||
      (patch.purpose !== undefined && row.purpose !== (patch.purpose ?? '')) ||
      (patch.style !== undefined && row.style !== (patch.style ?? '')) ||
      (patch.rules !== undefined && JSON.stringify(row.rules) !== JSON.stringify(patch.rules ?? [])) ||
      (patch.prompt !== undefined && row.prompt !== patch.prompt) ||
      (patch.status !== undefined && row.status !== patch.status) ||
      (patch.token_limit !== undefined && row.token_limit !== patch.token_limit) ||
      (patch.agent_turn_limit !== undefined && row.agent_turn_limit !== patch.agent_turn_limit)) {
    invalidMutation('Room update');
  }
  try { return roomParentFromWire(checkedLimits(row)); }
  catch { return invalidMutation('Room update'); }
}

export class SessionsAPI {
  private readonly commands?: RoomCommands;
  constructor(private readonly http: Pick<HTTPClient, 'get'> & Partial<Pick<HTTPClient, 'put' | 'post' | 'postAccepted' | 'patch' | 'postRaw' | 'delete' | 'base' | 'credential'>>, private readonly wsUrl?: string) {
    // Explicit, credential-less transport adapters supply their own implementation.
    if (http.base && http.credential) this.commands = new RoomCommands(() => this.observerUrl(http.credential));
  }

  /** Permanently discard this client's Room command channel, including unsent calls. */
  closeRoomCommands() { this.commands?.close(); }

  async getRoomIdentity(): Promise<{ user_id: string }> {
    return this.commands ? this.commands.call('me') : this.http.get('/me');
  }

  async getRoomMessages(sessionId: string, options: AcpSessionMessagesOptions & { signal?: AbortSignal } = {}) {
    if (!this.commands) return this.getMessages(sessionId, options);
    const query = { cursor: options.cursor ?? undefined, limit: options.limit ?? 20 };
    const page = messagePageFromWire(await this.commands.call('getMessages', { sessionId, query }, options.signal));
    if (page.items.some(item => operationId(item.sessionId) !== operationId(sessionId))) {
      throw new TypeError('Unexpected Room message session');
    }
    return page;
  }

  async getRoomSessionDetail(sessionId: string) {
    if (!this.commands) return this.getSession(sessionId);
    const row = await this.commands.call<Record<string, unknown>>('getSession', { sessionId });
    if (row.id !== operationId(sessionId)) throw new TypeError('Unexpected Room session detail');
    return sessionStateFromWire(row);
  }

  async renameRoomSession(sessionId: string, title: string | null) {
    if (!this.commands) return this.renameSession(sessionId, title);
    const row = await this.commands.call<Record<string, unknown>>('renameSession', { sessionId, body: { title } });
    if (row.id !== operationId(sessionId)) throw new TypeError('Unexpected conversation rename receipt');
    return sessionFromWire(row);
  }

  async getRoomGoal(sessionId: string) {
    if (!this.commands) return this.getSessionGoal(sessionId);
    return sessionGoalFromWire(sessionId, await this.commands.call('getSessionGoal', { sessionId }));
  }

  async setRoomGoal(sessionId: string, goal: SessionObjective | null, active = goal !== null, expected?: SessionGoal) {
    if (!this.commands) return this.setSessionGoal(sessionId, goal, active, expected);
    if (expected && expected.sessionId !== sessionId) throw new Error('Goal belongs to another conversation');
    const body = { goal, goal_active: active,
      ...(expected && { expected: { goal: expected.goal, goal_active: expected.goalActive } }) };
    return sessionGoalFromWire(sessionId, await this.commands.call('setSessionGoal', { sessionId, body }));
  }

  /** Delete one platform conversation, leaving its parent and siblings intact. */
  async deleteSession(sessionId: string, room = false): Promise<SessionDeleted> {
    if (!this.http.delete) throw new Error('Session deletion requires a writable HTTP client');
    const id = contextSessionId(sessionId);
    const row = room && this.commands ? await this.commands.call<SessionDeleted>('deleteSession', { sessionId: id })
      : await this.http.delete<SessionDeleted>(`/sessions/${id}`, undefined,
      { singleTransmission: true, expectedStatus: 200 });
    if (row?.id !== id || Object.keys(row).length !== 4 || row.status !== 'deleted' || (room && row.room_id === null) ||
        (row.room_id !== null && (typeof row.room_id !== 'string' || row.room_id === id ||
          canonicalUuid(row.room_id) !== row.room_id)) ||
        !validReceiptTimestamp(row.deleted_at)) throw new TypeError('Invalid session deletion receipt');
    return row;
  }

  /** Explicitly requeue one stored input. Never called by resume or import. */
  async resubmitSessionMessage(sessionId: string, seq: number, agentId?: string): Promise<SessionMessageResubmit> {
    if (!this.http.post) throw new Error('Resubmit requires a writable HTTP client');
    const id = operationId(sessionId);
    if (!Number.isSafeInteger(seq) || seq < 1) throw new TypeError('Invalid message sequence');
    const query = agentId === undefined ? '' : `?agent_id=${encodeURIComponent(operationId(agentId))}`;
    const row = await this.http.post<SessionMessageResubmit>(
      `/sessions/${encodeURIComponent(id)}/messages/${seq}/resubmit${query}`, undefined, { singleTransmission: true, expectedStatus: 200 });
    if (row?.session_id !== id || row.seq !== seq || row.state !== 'queued' || !nullableText(row.message_id)) {
      throw new TypeError('Invalid resubmit receipt');
    }
    return row;
  }

  /** Acceptance of background reconciliation only. */
  async requestSessionImport(sessionId: string): Promise<void> {
    if (!this.http.postAccepted) throw new Error('Import requires a writable HTTP client');
    await this.http.postAccepted(`/sessions/${encodeURIComponent(operationId(sessionId))}/import`);
  }

  async getRoomEvents(sessionId: string): Promise<RoomEvent[]> {
    const events = this.commands ? await this.commands.call<RoomEvent[]>('getRoomEvents', { sessionId: operationId(sessionId) })
      : await this.http.get<RoomEvent[]>(`/sessions/${encodeURIComponent(operationId(sessionId))}/room/events`,
      undefined, { retries: 1, expectedStatus: 200, redirect: 'error' });
    if (!Array.isArray(events)) throw new TypeError('Invalid room events');
    return events.map(checkedEvent);
  }

  /** Request-local evidence. An absent native advertisement is distinct from explicit false. */
  async getSessionPromptCapabilities(sessionId: string, agentId: string): Promise<SessionPromptCapabilities> {
    const id = operationId(sessionId), agent = operationId(agentId);
    const row = await this.http.get<SessionPromptCapabilities>(`/sessions/${encodeURIComponent(id)}/capabilities`,
      { agent_id: agent }, { retries: 1, expectedStatus: 200, redirect: 'error', cache: 'no-store' });
    const caps = row?.prompt_capabilities;
    if (row?.session_id !== id || row.agent_id !== agent || !nullableText(row.leg_id) ||
        (row.status !== 'unknown' && row.status !== 'observed') ||
        (caps !== null && (row.status === 'unknown' || typeof caps !== 'object' || Array.isArray(caps) ||
          ['image', 'audio', 'embeddedContext'].some(k => k in caps && typeof caps[k] !== 'boolean')))) {
      throw new TypeError('Invalid session prompt capabilities');
    }
    return row;
  }

  async artifactRevision(sessionId: string, artifactId: string, rev: number): Promise<ArtifactRevision> {
    const revision = await this.http.get(`/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/revisions/${rev}`);
    return artifactRevisionFromWire(revision);
  }

  /** Submit only a human product choice or dismissal; never a native permission callback. */
  async resolveArtifact(sessionId: string, artifactId: string, request: ArtifactResolutionRequest): Promise<ArtifactRevision> {
    if (!this.http.post) throw new Error('Artifact resolution requires a writable HTTP client');
    const body = checkedArtifactResolution(request);
    // A resolution response is evidence for the caller's exact confirmation.
    // Never canonicalize, strip, or otherwise rewrite the POST DTO here.
    return this.http.post<ArtifactRevision>(
      `/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/resolutions`, body,
    );
  }

  /** Resolve a tool's final text line only against this authenticated client's own API. */
  async readArtifactReference(sessionId: string, text: string): Promise<ArtifactRevision | null> {
    if (!this.http.base?.startsWith('https://')) return null;
    const prefix = `${this.http.base.replace(/\/+$/, '')}/sessions/${encodeURIComponent(sessionId)}/artifacts/`;
    const uri = text.split('\n').pop();
    if (!uri?.startsWith(prefix)) return null;
    const match = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/revisions\/1$/.exec(uri.slice(prefix.length));
    if (!match) return null;
    const revision = await this.artifactRevision(sessionId, match[1], 1);
    return revision.sessionId === sessionId && revision.artifactId === match[1] && revision.rev === 1 &&
      revision.uri === uri ? revision : null;
  }

  /** List current parent membership as a Room owner or admin. */
  async listRoomParticipants(roomId: string): Promise<RoomAccessRoster> {
    const id = contextSessionId(roomId);
    return roomAccessRoster(this.commands ? await this.commands.call<RoomAccessRoster>('listRoomParticipants', { roomId: id })
      : await this.http.get<RoomAccessRoster>(`/rooms/${id}/participants`), id, false);
  }

  /** List access to one conversation, including observation-only grants. */
  async listRoomSessionParticipants(sessionId: string): Promise<RoomAccessRoster> {
    const id = contextSessionId(sessionId);
    return roomAccessRoster(this.commands ? await this.commands.call<RoomAccessRoster>('listRoomSessionParticipants', { sessionId: id })
      : await this.http.get<RoomAccessRoster>(`/sessions/${id}/room/participant-access`), id, true);
  }

  /** Look up an existing parent membership. This never invites or admits a person. */
  async enrollRoomMember(roomId: string, person: { email: string } | { user_id: string }) {
    const room = invitationId(roomId);
    const body = 'email' in person ? { email: person.email.trim() } : { user_id: invitationId(person.user_id) };
    type Receipt = { room_id: string; member_grant_id: string; subject_id: string; email_sent: false };
    if (!this.http.post) throw new Error('Membership lookup requires an authenticated client');
    const result = await (this.commands ? this.commands.call<Receipt>('enrollRoomMember', { roomId: room, body })
      : this.http.post<Receipt>(`/rooms/${room}/members`, body));
    if (result?.room_id !== room || result.email_sent !== false || !canonicalUuid(result.member_grant_id) ||
        !canonicalUuid(result.subject_id) || (body.user_id && body.user_id !== result.subject_id)) {
      throw new TypeError('Invalid Room membership receipt');
    }
    return result;
  }

  async listGrants(resource: 'rooms'|'sessions', resourceId: string, cursor?: string, roomChild = false): Promise<GrantPeriod[]> {
    if (this.commands && (resource === 'rooms' || roomChild)) return resource === 'rooms'
      ? this.commands.call('listRoomGrants', { roomId: resourceId, query: { cursor } })
      : this.commands.call('listSessionGrants', { sessionId: resourceId, query: { cursor } });
    return this.http.get(`/${resource}/${encodeURIComponent(resourceId)}/grants`, cursor ? {cursor} : {});
  }
  /** For accepted humans, change the room role using the current grant ID.
   * Child issuance also takes the current ID; its receipt can bind to the original admission.
   * Agent grants alone do not add a chat participant. */
  async issueMember(resource: 'rooms' | 'sessions', resourceId: string, grantId: string,
    subject: { subject_type: 'user' | 'agent'; subject_id: string; member_grant_id?: string | null; role?: 'member' | 'admin' }, roomChild = false): Promise<GrantPeriod> {
    if (subject.role !== undefined && subject.role !== 'member' && subject.role !== 'admin') throw new TypeError('Grant role must be member or admin');
    if (resource === 'rooms' && subject.subject_type === 'user') {
      if (!subject.role) throw new TypeError('Use inviteRoomMember for people');
      if (!subject.member_grant_id?.trim()) throw new TypeError('Room role changes require the current member grant ID');
    } else if (subject.role === 'admin') {
      throw new TypeError('An admin appointment requires a human room member');
    }
    if (!this.http.post) throw new Error('Grant issuance requires a writable HTTP client');
    const body = { subject_type: subject.subject_type, subject_id: subject.subject_id, member_grant_id: subject.member_grant_id ?? null,
      ...(subject.role !== undefined ? { role: subject.role } : {}) };
    if (this.commands && (resource === 'rooms' || roomChild)) return resource === 'rooms'
      ? this.commands.call('issueRoomMember', { roomId: resourceId, grantId, body })
      : this.commands.call('issueSessionMember', { sessionId: resourceId, grantId, body });
    return this.http.post<GrantPeriod>(`/${resource}/${encodeURIComponent(resourceId)}/grants/${encodeURIComponent(grantId)}`, body);
  }

  async revokeMember(resource: 'rooms' | 'sessions', resourceId: string, grantId: string, roomChild = false): Promise<GrantPeriod> {
    if (this.commands && (resource === 'rooms' || roomChild)) {
      const parent = resource === 'rooms';
      const row = parent
        ? await this.commands.call<GrantPeriod>('revokeRoomMember', { roomId: resourceId, grantId })
        : await this.commands.call<GrantPeriod>('revokeSessionMember', { sessionId: resourceId, grantId });
      if (!receiptId(row.id, grantId) || !receiptId(parent ? row.room_id : row.session_id, resourceId) ||
          (parent ? row.session_id : row.room_id) !== null || !validReceiptTimestamp(row.revoked_at) ||
          !validReceiptTimestamp(row.created_at) || Date.parse(row.revoked_at) < Date.parse(row.created_at) ||
          (row.role !== 'member' && !(parent && row.subject_type === 'user' && row.role === 'admin')) ||
          !['user', 'agent'].includes(row.subject_type) || typeof row.subject_id !== 'string' || !canonicalUuid(row.subject_id)) {
        invalidMutation('Room grant revocation');
      }
      return row;
    }
    if (!this.http.post) throw new Error('Grant revocation requires a writable HTTP client');
    return this.http.post<GrantPeriod>(`/${resource}/${encodeURIComponent(resourceId)}/grants/${encodeURIComponent(grantId)}/revoke`);
  }

  private observerUrl(credential: string | undefined) {
    if (!this.http.base || !credential) throw new Error('Session subscriptions require an authenticated HTTP client');
    const url = new URL(this.wsUrl ?? defaultAgentsWsUrl(this.http.base));
    url.searchParams.set('mode', 'observe');
    url.searchParams.set('token', credential);
    return url;
  }

  /** Observe one DM with its session credential or an explicit API key or JWT. */
  async openSubagentObserver(sessionId: string, options: SubagentObserverOptions = {}): Promise<SubagentObserver> {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new SubagentError('invalid_request');
    const token = options.loginToken === undefined ? this.http.credential : options.loginToken;
    if (typeof token !== 'string' || !token || /\s/.test(token)) throw new SubagentError('denied');
    return connectSubagentObserver(this.observerUrl(token), sessionId, options.signal);
  }

  /** Observe committed public message DTOs. Reconnects resubscribe; no replay/gap-free guarantee.
   * Abort resolves the subscription. Protocol, subscription and callback errors reject it.
   */
  async subscribe(sessionId: string, handler: (event: SessionMessageEvent) => void | Promise<void>, options: SessionSubscribeOptions = {}): Promise<void> {
    if (options.signal?.aborted) return;
    if (!sessionId) throw new TypeError('sessionId is required');
    // Public UUID references may omit hyphens or use uppercase hex. The
    // backend publishes canonical UUIDs; use that same identity on the wire.
    sessionId = canonicalUuid(sessionId) ?? sessionId;
    await subscribeSession(this.observerUrl(this.http.credential), sessionId, async (frame, sync) => {
      const row = frame.message as Record<string, unknown>;
      const previous = frame.previousMessageSeq;
      let message: AcpSessionMessage;
      try {
        if (!row || typeof row !== 'object' || Array.isArray(row) || row.session_id !== sessionId ||
            typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || row.seq < 1 ||
            !['user', 'assistant', 'tool'].includes(row.role as string) ||
            !row.acp || typeof row.acp !== 'object' || Array.isArray(row.acp) ||
            (sync && previous !== null && (typeof previous !== 'number' || !Number.isSafeInteger(previous) ||
              previous < 1 || previous >= row.seq))) {
          throw new TypeError('Invalid session message event');
        }
        message = messageFromWire(row);
      } catch (error) {
        if (!sync) throw error;
        options.onRoomSync?.('incomplete');
        return;
      }
      await handler({ type: 'sessionMessage', sessionId, message,
        ...(sync && { previousMessageSeq: previous as number | null }) });
    }, options);
  }

  /** Unknown setup is null; lookup failures and malformed replies remain errors. */
  async getSetup(sessionId: string, agentId: string): Promise<AcpSessionSetup> {
    const payload = await this.http.get<AcpSessionSetup>(
      `/sessions/${encodeURIComponent(sessionId)}/setup`, { agent_id: agentId },
    );
    if (!payload || payload.session_id !== sessionId || payload.agent_id !== agentId ||
        (payload.setup !== null && (!payload.setup || typeof payload.setup !== 'object' || Array.isArray(payload.setup) ||
          typeof payload.setup.cwd !== 'string' ||
          ('mcpServers' in payload.setup && !Array.isArray(payload.setup.mcpServers))))) {
      throw new TypeError('Invalid session setup response');
    }
    // Retained session/resume params may omit the server list.
    const result = structuredClone(payload);
    if (result.setup) result.setup.mcpServers ??= [];
    return result;
  }

  /** Read discovery evidence; an empty stored catalog alone is not discovery success. */
  async getDiscoveryStatus(agentId: string): Promise<SessionDiscoveryStatus> {
    return this.http.get<SessionDiscoveryStatus>('/sessions/discovery', { agent_id: agentId });
  }

  /** Explicitly request discovery. Unsupported runtimes remain unsupported. */
  async requestDiscovery(agentId: string): Promise<SessionDiscoveryStatus> {
    if (!this.http.post) throw new Error('Session discovery requires a writable HTTP client');
    return this.http.post<SessionDiscoveryStatus>(`/sessions/discovery?agent_id=${encodeURIComponent(agentId)}`);
  }

  /**
   * Stored metadata and chat-open state for one platform session ID (not an
   * agent/runtime session ID). Uses the caller's existing participation scope;
   * no runtime connection. Advances the caller's read receipt to the head.
   */
  async getSession(platformSessionId: string): Promise<AcpSessionState> {
    const payload = await this.http.get<Record<string, unknown>>(
      `/sessions/${encodeURIComponent(platformSessionId)}`,
    );
    return sessionStateFromWire(payload);
  }

  async getSessionGoal(id: string): Promise<SessionGoal> {
    return sessionGoalFromWire(id, await this.http.get(`/sessions/${encodeURIComponent(id)}/goal`));
  }

  async setSessionGoal(id: string, goal: SessionObjective | null, active = goal !== null,
    expected?: SessionGoal): Promise<SessionGoal> {
    if (expected && expected.sessionId !== id) throw new Error('Goal belongs to another conversation');
    if (!this.http.put) throw new Error('Goal changes require a writable HTTP client');
    return sessionGoalFromWire(id, await this.http.put(`/sessions/${encodeURIComponent(id)}/goal`,
      { goal, goal_active: active,
        ...(expected && { expected: { goal: expected.goal, goal_active: expected.goalActive } }) }));
  }

  /** Set only the exact Room leg read in session detail. A 503 can follow persistence. */
  async setRoomPermission(sessionId: string, agentId: string, nativeSessionId: string,
    expected: RoomPermission, mode: RoomPermission['mode']): Promise<AcpSessionRecord> {
    if (!this.http.post) throw new Error('Room permission updates require a writable HTTP client');
    const body = { mode, agent_id: agentId, native_session_id: nativeSessionId,
      expected_revision: expected.revision, grant_id: expected.grantId };
    if (!this.commands) return sessionFromWire(await this.http.post<Record<string, unknown>>(`/sessions/${encodeURIComponent(sessionId)}`, body));
    const revision = expected.revision + (mode === expected.mode ? 0 : 1);
    const row = await this.commands.call<Record<string, unknown>>('setRoomPermission', { sessionId, body });
    const legs = Array.isArray(row.participants) ? row.participants.filter(p =>
      p?.kind === 'agent' && receiptId(p.participant_id, agentId)) : [];
    const policy = legs[0]?.room_permission;
    if (!receiptId(row.id, sessionId) || row.mode !== null || legs.length !== 1 ||
        legs[0].internal_session_id !== nativeSessionId || !receiptId(policy?.grant_id, body.grant_id) ||
        policy.mode !== mode || !['ask', 'auto', 'none'].includes(mode) ||
        !Number.isSafeInteger(revision) || revision < 0 || policy.revision !== revision) {
      invalidMutation('Room permission');
    }
    return sessionFromWire(row);
  }

  /** Persist product permission mode. A 503 can follow persistence; GET reads it back. */
  async setMode(platformSessionId: string, mode: 'ask' | 'auto' | 'none', options: { signal?: AbortSignal } = {}): Promise<AcpSessionRecord> {
    if (!this.http.post) throw new Error('Session mode updates require a writable HTTP client');
    return this.updateSession(platformSessionId, { mode }, options);
  }

  /** Update stored session fields; omitted fields are preserved. Whole-meta null is rejected by the server. */
  async updateSession(platformSessionId: string, patch: AcpSessionUpdate, options: { signal?: AbortSignal } = {}): Promise<AcpSessionRecord> {
    if (!this.http.post) throw new Error('Session updates require a writable HTTP client');
    const path = `/sessions/${encodeURIComponent(platformSessionId)}`;
    const payload = options.signal
      ? await this.http.post<Record<string, unknown>>(path, patch, { signal: options.signal })
      : await this.http.post<Record<string, unknown>>(path, patch);
    return sessionFromWire(payload);
  }

  /** Rename one conversation by platform session ID. Null clears its label. */
  async renameSession(platformSessionId: string, title: string | null): Promise<AcpSessionRecord> {
    if (!this.http.patch) throw new Error('Session updates require a writable HTTP client');
    const row = await this.http.patch<Record<string, unknown>>(`/sessions/${encodeURIComponent(platformSessionId)}`, { title });
    return sessionFromWire(row);
  }

  /** Session catalog page, newest activity first (`(updated_at, id)` keyset). */
  async listSessions(options: AcpSessionListOptions = {}): Promise<AcpSessionPage<AcpSessionRecord>> {
    const payload = await this.http.get<Record<string, unknown>>('/sessions', {
      ...(options.agentId ? { agent_id: options.agentId } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    return pageFromWire(payload ?? {}, sessionFromWire);
  }

  /** Current parent Markdown for this child session, including explicit empty text. */
  async getRoomPrompt(sessionId: string): Promise<string> {
    const data = await this.http.get<{ prompt: unknown }>(`/sessions/${contextSessionId(sessionId)}/room/prompt`);
    checkRoomText(data?.prompt, 'prompt');
    return data.prompt;
  }

  /** Current child roster, with the Backend's handles and Room address. */
  async getRoomParticipants(sessionId: string): Promise<RoomParticipants> {
    const data = this.commands ? await this.commands.call<RoomParticipants>('getRoomParticipants', { sessionId: contextSessionId(sessionId) })
      : await this.http.get<RoomParticipants>(`/sessions/${contextSessionId(sessionId)}/room/participants`);
    if (typeof data?.roomUrl !== 'string' || !data.roomUrl.trim() || !Array.isArray(data.participants)) {
      throw new TypeError('Invalid Room participants');
    }
    const participants = data.participants.map(row => {
      if (!(row?.kind === 'user' && (row.role === 'owner' || row.role === 'user') ||
            row?.kind === 'agent' && row.role === 'agent') ||
          typeof row.id !== 'string' || !row.id.trim() || typeof row.handle !== 'string' || !row.handle.trim() ||
          typeof row.name !== 'string') throw new TypeError('Invalid Room participant');
      return { kind: row.kind, id: row.id, role: row.role, handle: row.handle, name: row.name };
    });
    return { roomUrl: data.roomUrl, participants };
  }

  /** Resolve the authenticated session participant's current USER and effective SOUL. */
  async getSessionPersona(sessionId: string): Promise<PersonaResolution> {
    return personaResolutionFromData(await this.http.get(`/sessions/${contextSessionId(sessionId)}/persona`));
  }

  /**
   * Canonical complete history page, delivered as one coherent result.
   * Rows stay descending by seq; feed the opaque nextCursor back to read older
   * rows. Limit (default 20) is a target: the server extends chunk runs and tool
   * creation dependencies. Native ACP payloads/IDs and full tool content are
   * untouched; only platform DTO fields are normalized. This read does not
   * establish a transaction or gap-free boundary with a live subscription.
   */
  async getMessages(sessionId: string, options: AcpSessionMessagesOptions = {}): Promise<AcpSessionMessagePage> {
    const payload = await this.http.get<Record<string, unknown>>(
      `/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        ...(options.cursor ? { cursor: options.cursor } : {}),
        limit: options.limit ?? 20,
      },
    );
    return messagePageFromWire(payload);
  }

  /**
   * Full-text search over durable transcript payloads (`GET /sessions/search`),
   * keyset-paged over (session activity desc, seq desc). Feed `nextCursor`
   * back in to walk further. Read-only; no read-receipt effect.
   */
  async searchTranscript(query: string, options: AcpTranscriptSearchOptions = {}): Promise<AcpSessionPage<AcpTranscriptSearchHit>> {
    const payload = await this.http.get<Record<string, unknown>>('/sessions/search', {
      q: query,
      ...(options.sessionId ? { session_id: options.sessionId } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    return pageFromWire(payload ?? {}, (row) => {
      const seq = row.seq;
      return {
        sessionId: String(row.session_id ?? ''),
        agentId: pick<string>(row, 'agent_id', 'agentId') ?? null,
        title: typeof row.title === 'string' ? row.title : null,
        seq: typeof seq === 'number' ? seq : Number(seq ?? 0),
        role: typeof row.role === 'string' ? row.role : 'assistant',
        messageId: typeof row.message_id === 'string' ? row.message_id : null,
        excerpt: typeof row.excerpt === 'string' ? row.excerpt : '',
        score: typeof row.score === 'number' ? row.score : null,
      };
    });
  }

  /**
   * One ascending window of durable messages around `seq` (`GET
   * /sessions/{id}/messages/around`) — for landing a search jump on history
   * the caller has not loaded. Never advances the read receipt.
   */
  async getMessagesAround(sessionId: string, seq: number, options: { radius?: number } = {}): Promise<AcpSessionMessagesWindow> {
    const payload = await this.http.get<Record<string, unknown>>(
      `/sessions/${encodeURIComponent(sessionId)}/messages/around`,
      { seq, ...(options.radius !== undefined ? { radius: options.radius } : {}) },
    );
    const items = payload?.items;
    const focusSeq = payload?.focus_seq;
    return {
      sessionId: String(payload?.session_id ?? sessionId),
      focusSeq: typeof focusSeq === 'number' ? focusSeq : Number(focusSeq ?? seq),
      items: Array.isArray(items)
        ? items.filter((row) => row && typeof row === 'object').map(messageFromWire)
        : [],
    };
  }

  /**
   * Create an explicit multiparty room.
   * `agents` are agent UUID strings the authenticated owner is authorized to
   * use; the backend validates the roster, brief, and both policy knobs.
   * The receipt contains configured parent limits (null if omitted), not effective
   * child budgets. If session_id is non-null, use getSessionBudgets(session_id, true)
   * for its effective limits: session override, then parent, then platform default.
   */
  async createRoom(agents: readonly string[] = [], options: RoomCreateOptions = {}): Promise<RoomCreated> {
    if (!this.http.post) throw new Error('Room creation requires a writable HTTP client');
    checkRoomSettings(options, 'create');
    const body = {
      title: options.title ?? null,
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {
        purpose: options.purpose ?? '',
        style: options.style ?? '',
        rules: options.rules ?? [],
      }),
      agents: [...agents],
      token_limit: options.tokenLimit ?? null,
      agent_turn_limit: options.agentTurnLimit ?? null,
      ...(options.firstMessage !== undefined ? { firstMessage: options.firstMessage } : {}),
    };
    const result = await (this.commands ? this.commands.call<RoomCreated>('createRoom', { body })
      : this.http.post<RoomCreated>('/rooms', body, { retries: 1, redirect: 'error' })).catch(lostCreationReceipt);
    if (!result || typeof result.id !== 'string' || (result.session_id !== null && typeof result.session_id !== 'string') ||
        result.session_id === result.id || (body.agents.length > 0) !== (result.session_id !== null)) {
      throw new TypeError('Invalid room creation receipt');
    }
    return roomParentFromWire(checkedLimits(result));
  }

  async getRoom(roomId: string): Promise<RoomParent> {
    const row = this.commands ? await this.commands.call<RoomParent>('getRoom', { roomId })
      : await this.http.get<RoomParent>(`/rooms/${encodeURIComponent(roomId)}`);
    return roomParentFromWire(checkedLimits(row));
  }

  async getSessionBudgets(sessionId: string, roomChild = false): Promise<SessionBudgets> {
    return checkedBudgets(roomChild && this.commands ? await this.commands.call<SessionBudgets>('getSessionBudgets', { sessionId })
      : await this.http.get<SessionBudgets>(`/sessions/${encodeURIComponent(sessionId)}/budgets`));
  }
  async updateSessionBudgets(sessionId: string, patch: Partial<Pick<SessionBudgets, 'agent_turn_limit'|'token_limit'>>, roomChild = false): Promise<SessionBudgets> {
    if (!this.http.patch) throw new Error('Session budgets require a writable HTTP client');
    return checkedBudgets(roomChild && this.commands ? await this.commands.call<SessionBudgets>('updateSessionBudgets', { sessionId, body: patch })
      : await this.http.patch<SessionBudgets>(`/sessions/${encodeURIComponent(sessionId)}/budgets`, patch));
  }
  async updateRoomParent(roomId: string, patch: ParentPatch): Promise<RoomParent> {
    if (!this.http.patch) throw new Error('Room updates require a writable HTTP client');
    checkRoomSettings(patch, 'patch');
    if (this.commands) {
      const body = { ...patch, rules: patch.rules?.slice() ?? patch.rules };
      return checkedParentUpdate(await this.commands.call<RoomParent>('updateRoom', { roomId, body }), roomId, body);
    }
    const row = await this.http.patch<RoomParent>(`/rooms/${encodeURIComponent(roomId)}`, patch);
    return roomParentFromWire(checkedLimits(row));
  }

  /** Rename the parent room. Null clears its label. */
  async renameRoom(roomId: string, title: string | null): Promise<RoomParent> {
    return this.updateRoom(roomId, { title });
  }

  async listRooms(cursor?: string): Promise<RoomPage<RoomParent>> {
    const page = this.commands ? await this.commands.call<RoomPage<RoomParent>>('listRooms', { query: { cursor } })
      : await this.http.get<RoomPage<RoomParent>>('/rooms', cursor ? { cursor } : {});
    return { ...page, items: page.items.map(roomParentFromWire) };
  }

  async listRoomSessions(roomId: string, cursor?: string): Promise<RoomPage<RoomChild>> {
    if (this.commands) return this.commands.call('listRoomSessions', { roomId, query: { cursor } });
    return this.http.get<RoomPage<RoomChild>>(`/rooms/${encodeURIComponent(roomId)}/sessions`, cursor ? { cursor } : {});
  }

  async createRoomSession(roomId: string, agents: readonly string[], options: Omit<RoomCreateOptions, 'prompt'> = {}): Promise<JoinedRoomChild> {
    if (!this.http.post) throw new Error('Session creation requires a writable HTTP client');
    if ('prompt' in options && options.prompt !== undefined) throw new TypeError('Edit the shared prompt on the parent Room');
    checkRoomSettings(options, 'create');
    const body = {
      agents: [...agents], title: options.title ?? null,
      ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
      ...(options.style !== undefined ? { style: options.style } : {}),
      ...(options.rules !== undefined ? { rules: options.rules } : {}),
      token_limit: options.tokenLimit ?? null, agent_turn_limit: options.agentTurnLimit ?? null,
      ...(options.firstMessage !== undefined ? { firstMessage: options.firstMessage } : {}),
    };
    if (this.commands) {
      const row = await this.commands.call<JoinedRoomChild>('createRoomSession', { roomId, body });
      if (!receiptId(row.room_id, roomId) || typeof row.id !== 'string' || row.id !== canonicalUuid(row.id) ||
          row.id === row.room_id || row.has_access !== true || row.title !== (body.title?.trim() || null) ||
          row.token_limit !== body.token_limit || row.agent_turn_limit !== body.agent_turn_limit) {
        invalidMutation('Room child creation');
      }
      return checkedLimits(row);
    }
    return checkedLimits(await this.http.post<JoinedRoomChild>(`/rooms/${encodeURIComponent(roomId)}/sessions`, body,
      { retries: 1, redirect: 'error' }).catch(lostCreationReceipt));
  }

  async getRoomSession(sessionId: string): Promise<RoomRecord> {
    const payload = this.commands ? await this.commands.call<Record<string, unknown>>('getRoomSession', { sessionId })
      : await this.http.get<Record<string, unknown>>(`/sessions/${encodeURIComponent(sessionId)}/room`);
    return roomFromWire(payload);
  }

  /**
   * Owner-edit a room brief, policy knobs, or status.
   * Omitted fields are preserved; explicit null clears brief text and restores
   * a policy knob's product default. Policy changes take effect at the next
   * human-message epoch.
   */
  async updateRoom(roomId: string, patch: RoomUpdateOptions = {}): Promise<RoomParent> {
    const { tokenLimit, agentTurnLimit, ...brief } = patch;
    return this.updateRoomParent(roomId, {
      ...brief,
      ...(tokenLimit !== undefined ? { token_limit: tokenLimit } : {}),
      ...(agentTurnLimit !== undefined ? { agent_turn_limit: agentTurnLimit } : {}),
    });
  }

  /**
   * Owner-delete a room: a terminal tombstone with
   * retained history, never row removal. The room becomes status 'deleted';
   * retained child history stays readable while new admission, edits and
   * budget writes refuse. Idempotent: a repeat call returns the same receipt.
   */
  async deleteRoom(roomId: string): Promise<RoomParent> {
    if (!this.http.delete) throw new Error('Room deletion requires a writable HTTP client');
    const id = operationId(roomId);
    const row = this.commands ? await this.commands.call<RoomParent>('deleteRoom', { roomId: id })
      : await this.http.delete<RoomParent>(`/rooms/${encodeURIComponent(id)}`, undefined, { singleTransmission: true, expectedStatus: 200 });
    if (row?.id !== id || row.status !== 'deleted' || !nullableText(row.title) ||
        typeof row.purpose !== 'string' || typeof row.style !== 'string' || !Array.isArray(row.rules) ||
        typeof row.created_at !== 'string' || !row.created_at.trim() ||
        (row.viewer_role !== undefined && row.viewer_role !== 'owner')) throw new TypeError('Invalid room deletion receipt');
    return roomParentFromWire(checkedLimits(row));
  }

  /**
   * Commit one authenticated human room message. Fanout stays backend-owned: the reply
   * carries the canonical message identity, its epoch, and the per-agent
   * delivery map; automatic agent turns are neither awaited nor relayed.
   * Optional `mentions` name agent ids and `attachmentIds` reference room
   * attachments; neither is sent unless non-empty. For an explicit retry,
   * supply the same messageId UUID and identical content on both calls.
   */
  async createRoomMessage(sessionId: string, body: string, options: { messageId?: string; replyTo?: string | null; mentions?: string[]; attachmentIds?: string[] } = {}): Promise<RoomMessage> {
    if (!this.http.post) throw new Error('Room messages require a writable HTTP client');
    const messageId = options.messageId === undefined && this.commands ? crypto.randomUUID() : options.messageId;
    if (this.commands && (typeof messageId !== 'string' || !canonicalUuid(messageId))) {
      throw new TypeError('Invalid Room message UUID');
    }
    const submission = {
        body,
        ...(messageId !== undefined ? { message_id: messageId } : {}),
        ...(options.replyTo !== undefined && options.replyTo !== null ? { reply_to: options.replyTo } : {}),
        ...(options.mentions && options.mentions.length > 0 ? { mentions: [...options.mentions] } : {}),
        ...(options.attachmentIds && options.attachmentIds.length > 0 ? { attachment_ids: [...options.attachmentIds] } : {}),
    };
    const payload = await (this.commands
      ? this.commands.call<Record<string, unknown>>('createRoomMessage', { sessionId, body: submission })
      : this.http.post<Record<string, unknown>>(`/sessions/${encodeURIComponent(sessionId)}/room/messages`,
        submission, { retries: 1, redirect: 'error' })).catch(lostCreationReceipt);
    const expectedId = messageId === undefined ? undefined : canonicalUuid(messageId);
    if ((this.commands && (!Number.isSafeInteger(payload?.seq) || (payload.seq as number) < 1)) ||
        typeof payload?.session_id !== 'string' ||
        (canonicalUuid(payload.session_id) ?? payload.session_id) !== (canonicalUuid(sessionId) ?? sessionId) ||
        typeof payload.message_id !== 'string' || !payload.message_id.trim() ||
        (messageId !== undefined && (!expectedId || expectedId !== canonicalUuid(payload.message_id)))) {
      throw new Error('Outcome unknown: room message receipt does not identify the submitted message.');
    }
    return roomMessageFromWire(payload, payload.session_id, payload.message_id);
  }

  private async postInvitation(path: string, body?: Record<string, unknown>): Promise<RoomInvitation> {
    if (!this.http.post) throw new Error('Room invitations require a writable HTTP client');
    return this.http.post<RoomInvitation>(path, body, { retries: 1, redirect: 'error' });
  }

  /** Invite an existing account. Mail acceptance is independent of consent. */
  async inviteRoomMember(roomId: string, target: RoomInvitationTarget): Promise<RoomInvitation> {
    const room = invitationId(roomId);
    const { email, user_id, session_ids = [] } = target;
    if ((email === undefined) === (user_id === undefined) || !Array.isArray(session_ids)
        || (email !== undefined && (typeof email !== 'string' || !email.trim()))) {
      throw new TypeError('Provide exactly one email or user_id and an optional session_ids array');
    }
    const recipient = email !== undefined ? { email: email.trim() } : { user_id: invitationId(user_id!) };
    const selected = session_ids.map(invitationId);
    if (new Set(selected).size !== selected.length) throw new TypeError('Duplicate room invitation session');
    const body = { ...recipient, session_ids: selected };
    return invitationReceipt(this.commands ? await this.commands.call('inviteRoomMember', { roomId: room, body })
      : await this.postInvitation(`/rooms/${room}/invitations`, body), { room, status: 'pending', selected });
  }

  private async invitationList(path: string, room?: string): Promise<RoomInvitationList> {
    const page = this.commands
      ? await this.commands.call<RoomInvitationList>(room ? 'listRoomInvitations' : 'listMyRoomInvitations', { roomId: room })
      : await this.http.get<RoomInvitationList>(path);
    if (!Array.isArray(page?.invitations)) throw new TypeError('Invalid room invitation list');
    return { invitations: page.invitations.map(row => invitationReceipt(row, { room })) };
  }

  async listRoomInvitations(roomId: string): Promise<RoomInvitationList> {
    const room = invitationId(roomId);
    return this.invitationList(`/rooms/${room}/invitations`, room);
  }

  async listMyRoomInvitations(): Promise<RoomInvitationList> {
    return this.invitationList('/room-invitations');
  }

  async getRoomInvitation(invitation: string): Promise<RoomInvitation> {
    const id = invitationId(invitation);
    return invitationReceipt(this.commands ? await this.commands.call('getRoomInvitation', { invitationId: id })
      : await this.http.get<RoomInvitation>(`/room-invitations/${id}`), { id });
  }

  /**
   * Explicit recipient decision. The caller must be the invited account: its login, or its own
   * non-runtime key with `agents:*` or `*:*` access. Call only on that account's instruction.
   */
  async acceptRoomInvitation(invitation: string): Promise<RoomInvitation> {
    const id = invitationId(invitation);
    return invitationReceipt(this.commands ? await this.commands.call('acceptRoomInvitation', { invitationId: id })
      : await this.postInvitation(`/room-invitations/${id}/accept`), { id, status: 'accepted' });
  }

  /** Explicit recipient decision; the same caller rule as `acceptRoomInvitation`. */
  async declineRoomInvitation(invitation: string): Promise<RoomInvitation> {
    const id = invitationId(invitation);
    return invitationReceipt(this.commands ? await this.commands.call('declineRoomInvitation', { invitationId: id })
      : await this.postInvitation(`/room-invitations/${id}/decline`), { id, status: 'declined' });
  }

  async cancelRoomInvitation(roomId: string, invitation: string): Promise<RoomInvitation> {
    const room = invitationId(roomId), id = invitationId(invitation);
    return invitationReceipt(this.commands ? await this.commands.call('cancelRoomInvitation', { roomId: room, invitationId: id })
      : await this.postInvitation(`/rooms/${room}/invitations/${id}/cancel`), { room, id, status: 'cancelled' });
  }

  async resendRoomInvitation(roomId: string, invitation: string): Promise<RoomInvitation> {
    const room = invitationId(roomId), id = invitationId(invitation);
    return invitationReceipt(this.commands ? await this.commands.call('resendRoomInvitation', { roomId: room, invitationId: id })
      : await this.postInvitation(`/rooms/${room}/invitations/${id}/resend`), { room, id, status: 'pending' });
  }

  /** Add your agent as a chat participant in this child. */
  async addRoomAgent(sessionId: string, agentId: string): Promise<RoomAgentReceipt> {
    if (!this.http.post) throw new Error('Room agents require a writable HTTP client');
    const session = contextSessionId(sessionId);
    const agent = canonicalUuid(agentId);
    if (!agent) throw new TypeError('Invalid agent UUID');
    const row = this.commands ? await this.commands.call<RoomAgentReceipt>('addRoomAgent', { sessionId: session, body: { agent_id: agent } })
      : await this.http.post<RoomAgentReceipt>(`/sessions/${session}/room/agents`,
      { agent_id: agent }, { retries: 1, redirect: 'error' });
    if (!row || canonicalUuid(row.session_id) !== session || canonicalUuid(row.agent_id) !== agent ||
        !canonicalUuid(row.member_grant_id) || !canonicalUuid(row.grant_id)) {
      throw new TypeError('Invalid room agent receipt');
    }
    return row;
  }

  /** Grant access to this child only. The user must already be a current parent member;
   * pass the current member_grant_id to require that exact period. */
  async addParticipant(sessionId: string, userId: string, memberGrantId?: string): Promise<RoomRecord | UnjoinedChild> {
    if (!this.http.post) throw new Error('Room participants require a writable HTTP client');
    if (memberGrantId !== undefined && !memberGrantId.trim()) throw new TypeError('Expected a member grant ID');
    const payload = this.commands ? await this.commands.call<Record<string, unknown>>('addRoomParticipant', {
      sessionId, body: { user_id: userId, member_grant_id: memberGrantId },
    }) : await this.http.post<Record<string, unknown>>(
      `/sessions/${encodeURIComponent(sessionId)}/room/participants`,
      { user_id: userId, ...(memberGrantId ? { member_grant_id: memberGrantId } : {}) },
      { retries: 1, redirect: 'error' },
    );
    return participantReceipt(payload, sessionId);
  }

  /**
   * Adds an existing parent member to this child by account email. The address must
   * resolve to exactly one existing HyperCLI account; anything else gets the
   * backend's single 404 `room_person_not_added`. This child grant sends no email.
   * Pass memberGrantId to require the exact parent enrollment period.
   * The authenticated caller must be the room owner or an admin; agent runtime keys are
   * refused.
   */
  async addParticipantByEmail(sessionId: string, email: string, memberGrantId?: string): Promise<RoomRecord | UnjoinedChild> {
    if (!this.http.post) throw new Error('Room participants require a writable HTTP client');
    if (memberGrantId !== undefined && !memberGrantId.trim()) throw new TypeError('Expected a member grant ID');
    const payload = this.commands ? await this.commands.call<Record<string, unknown>>('addRoomParticipant', {
      sessionId, body: { email: email.trim(), member_grant_id: memberGrantId },
    }) : await this.http.post<Record<string, unknown>>(
      `/sessions/${encodeURIComponent(sessionId)}/room/participants`,
      { email: email.trim(), ...(memberGrantId !== undefined ? { member_grant_id: memberGrantId } : {}) },
      { retries: 1, redirect: 'error' },
    );
    return participantReceipt(payload, sessionId);
  }

  /**
   * Upload one room attachment (`POST /sessions/{session_id}/room/attachments`): raw
   * `application/octet-stream` bytes in, attachment identity and the
   * backend-owned per-agent delivery report out. Delivery is not awaited.
   */
  async uploadRoomAttachment(sessionId: string, data: Uint8Array, name: string, mimeType: string, options: { signal?: AbortSignal } = {}): Promise<RoomAttachment> {
    if (!this.http.postRaw) throw new Error('Room attachments require a writable HTTP client');
    checkUploadSize(data.byteLength, 'room');
    const payload = await this.http.postRaw<Record<string, unknown>>(
      `/sessions/${encodeURIComponent(sessionId)}/room/attachments?name=${encodeURIComponent(name)}&mime_type=${encodeURIComponent(mimeType)}`,
      data,
      'application/octet-stream',
      { signal: options.signal, retries: 1, redirect: 'error' },
    ).catch(lostCreationReceipt);
    return roomAttachmentFromWire(payload);
  }

  /**
   * Add the caller's reaction to one room message. The reply
   * carries the message's refreshed session-style reaction metadata.
   */
  async addRoomReaction(sessionId: string, messageId: string, emoji: string): Promise<{ messageId: string; meta: SessionMessageMeta }> {
    if (!this.http.post) throw new Error('Room reactions require a writable HTTP client');
    const payload = this.commands ? await this.commands.call<Record<string, unknown>>('addRoomReaction', {
      sessionId, messageId, body: { emoji },
    }) : await this.http.post<Record<string, unknown>>(
      `/sessions/${encodeURIComponent(sessionId)}/room/messages/${encodeURIComponent(messageId)}/reactions`,
      { emoji },
    );
    return roomReactionFromWire(payload, messageId);
  }

  /**
   * Remove the caller's reaction from one room message. The reply carries
   * the message's refreshed session-style reaction metadata.
   */
  async removeRoomReaction(sessionId: string, messageId: string, emoji: string): Promise<{ messageId: string; meta: SessionMessageMeta }> {
    if (!this.http.delete) throw new Error('Room reactions require a writable HTTP client');
    const payload = this.commands ? await this.commands.call<Record<string, unknown>>('removeRoomReaction', {
      sessionId, messageId, query: { emoji },
    }) : await this.http.delete<Record<string, unknown>>(
      `/sessions/${encodeURIComponent(sessionId)}/room/messages/${encodeURIComponent(messageId)}/reactions?emoji=${encodeURIComponent(emoji)}`,
    );
    return roomReactionFromWire(payload, messageId);
  }

}
