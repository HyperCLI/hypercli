import { validActivityTimestamp } from './session-subscription.js';

// Product display records only. Keep the allowlist aligned with rs-sdk/src/subagents.rs.
// The producer is responsible for classifying the contents of allowed strings.
export type SubagentErrorCode = 'invalid_request' | 'denied' | 'not_found' | 'unsupported' |
  'unavailable' | 'resync_required' | 'revoked';

export class SubagentError extends Error {
  constructor(readonly code: SubagentErrorCode) {
    super('Subagent observation: ' + code);
    this.name = 'SubagentError';
  }
}

export type SubagentRun = {
  runId: string;
  order?: number;
  assignment?: { parentSessionId: string; description?: string };
  revision: number;
  state: 'running' | 'requires_action' | 'idle' | 'unknown';
  stopReason?: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | 'error' | null;
  startedAt?: string | null;
  endedAt?: string | null;
  activity?: string | null;
  resultPreview?: string | null;
  model?: string | null;
  effort?: string | null;
};

type Text = { type: 'text'; text: string };
type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
type PlanEntry = { content: string; priority: 'low' | 'medium' | 'high'; status: Exclude<ToolStatus, 'failed'> };
export type SubagentUpdate =
  | { sessionUpdate: 'agent_message_chunk'; messageId?: string | null; content: Text }
  | { sessionUpdate: 'tool_call'; toolCallId: string; title: string; status?: ToolStatus | null }
  | { sessionUpdate: 'tool_call_update'; toolCallId: string; title?: string | null; status?: ToolStatus | null }
  | { sessionUpdate: 'session_message'; messageId: string; senderSessionId: string; recipientSessionId: string;
      senderMessageId?: string | null; recipientMessageId?: string | null; content: Text[] }
  | { sessionUpdate: 'session_message_chunk'; messageId: string; content: Text }
  | { sessionUpdate: 'plan'; entries: PlanEntry[] };

export interface SubagentRow {
  seq: number;
  /** Stable logical slot, independent of revision delivery sequence. */
  order?: number;
  phase?: 'progress' | 'final';
  action?: { kind: 'command' | 'file' | 'tool'; summary: string };
  result?: string;
  exitCode?: number;
  runId: string;
  itemId: string;
  revision: number;
  acp: { type: 'session/update'; params: { sessionId: string; update: SubagentUpdate } };
}

type Page = { requestId: string; nextCursor?: string | null; hasMore: boolean };
export type SubagentListResult = Page & {
  type: 'subagentListResult';
  coverage?: 'complete' | 'partial' | 'unavailable';
  /** One verified live launch, only on the page containing this child. */
  arrivalChildId?: string;
  items: { childId: string; parentChildId?: string | null; name?: string | null }[];
};
export type SubagentReadResult = Page & SubagentRun & {
  type: 'subagentReadResult'; childId: string; asOf: string; previousRuns: SubagentRun[];
};
export type SubagentTailResult = Page & {
  type: 'subagentTailResult'; asOf: string; items: SubagentRow[]; coverage: 'complete' | 'partial' | 'unavailable';
};
export type SubagentEvent = {
  type: 'subagentEvent'; subscriptionId: string; previousPosition: string; position: string;
} & ({ item: SubagentRow } | { currentRunId: string; status: SubagentRun });
export type SubagentSummary = {
  childId: string; parentChildId?: string | null; name?: string | null;
  state: SubagentRun['state']; activity?: string | null; stopReason?: 'end_turn' | 'error' | 'cancelled' | null;
};
export type SubagentRosterEvent = {
  type: 'subagentEvent'; subscriptionId: string; previousPosition: string; position: string;
  roster: SubagentSummary[]; coverage: 'complete' | 'partial'; arrivalChildId?: string | null;
};
export type SubagentSubscribed = {
  type: 'subagentSubscribed'; requestId: string; subscriptionId: string; position: string;
};
type Frame = SubagentListResult | SubagentReadResult | SubagentTailResult | SubagentSubscribed | SubagentEvent | SubagentRosterEvent |
  { type: 'subagentUnsubscribed'; requestId: string; subscriptionId: string } |
  ({ type: 'subagentError'; code: SubagentErrorCode } & ({ requestId: string } | { subscriptionId: string }));

type Dict = Record<string, unknown>;
const object = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === 'string';
const id = (v: unknown): v is string => string(v) && v.length > 0;
const number = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const absent = (v: unknown) => v === null || v === undefined;
const optional = (v: unknown) => absent(v) || string(v);
const only = (v: Dict, ...keys: string[]) => Object.keys(v).every(key => keys.includes(key));
const oneOf = (v: unknown, ...values: string[]) => string(v) && values.includes(v);
const text = (v: unknown) => object(v) && only(v, 'type', 'text') && v.type === 'text' && string(v.text);

function update(v: unknown) {
  if (!object(v)) return false;
  switch (v.sessionUpdate) {
    case 'agent_message_chunk':
    case 'session_message_chunk':
      return only(v, 'sessionUpdate', 'messageId', 'content') && text(v.content) &&
        (v.sessionUpdate === 'agent_message_chunk' ? optional(v.messageId) : id(v.messageId));
    case 'tool_call':
    case 'tool_call_update':
      return only(v, 'sessionUpdate', 'toolCallId', 'title', 'status') && id(v.toolCallId) &&
        (v.sessionUpdate === 'tool_call' ? string(v.title) : optional(v.title)) &&
        (absent(v.status) || oneOf(v.status, 'pending', 'in_progress', 'completed', 'failed'));
    case 'session_message':
      return only(v, 'sessionUpdate', 'messageId', 'senderSessionId', 'recipientSessionId',
        'senderMessageId', 'recipientMessageId', 'content') && id(v.messageId) &&
        id(v.senderSessionId) && id(v.recipientSessionId) && optional(v.senderMessageId) &&
        optional(v.recipientMessageId) && Array.isArray(v.content) && v.content.every(text);
    case 'plan':
      return only(v, 'sessionUpdate', 'entries') && Array.isArray(v.entries) && v.entries.every(entry =>
        object(entry) && only(entry, 'content', 'priority', 'status') && string(entry.content) &&
        oneOf(entry.priority, 'low', 'medium', 'high') && oneOf(entry.status, 'pending', 'in_progress', 'completed'));
    default: return false;
  }
}

const summary = (s: unknown, limit = 1024) => string(s) && !!s.trim() && new TextEncoder().encode(s).length <= limit;

function evidence(v: Dict, u: Dict) {
  if (!number(v.order)) return false;
  if ('phase' in v && (u.sessionUpdate !== 'agent_message_chunk' || !oneOf(v.phase, 'progress', 'final'))) return false;
  if (!('action' in v || 'result' in v || 'exitCode' in v)) return true;
  if (u.sessionUpdate !== 'tool_call' || !string(u.title)) return false;
  const action = v.action;
  if ('action' in v && (!object(action) || !only(action, 'kind', 'summary') ||
      !oneOf(action.kind, 'command', 'file', 'tool') || !summary(action.summary))) return false;
  if (!('exitCode' in v || 'result' in v)) return true;
  if (!oneOf(u.status, 'completed', 'failed') && !(absent(u.status) && u.title.endsWith(' · interrupted'))) return false;
  return (!('result' in v) || summary(v.result, 4096)) &&
    (!('exitCode' in v) || (typeof v.exitCode === 'number' && Number.isInteger(v.exitCode) &&
      v.exitCode >= -2147483648 && v.exitCode <= 2147483647 && ['Command', 'Read file'].includes(u.title.split(' · ')[0])));
}

function row(v: unknown, history: boolean): v is SubagentRow {
  if (!object(v) || !only(v, 'seq', 'runId', 'itemId', 'revision', 'acp',
      ...(history ? ['order', 'phase', 'action', 'result', 'exitCode'] : [])) ||
      !number(v.seq) || !id(v.runId) || !id(v.itemId) || !number(v.revision)) return false;
  const acp = v.acp;
  return object(acp) && only(acp, 'type', 'params') && acp.type === 'session/update' &&
    object(acp.params) && only(acp.params, 'sessionId', 'update') && id(acp.params.sessionId) &&
    update(acp.params.update) && (!history || (object(acp.params.update) && evidence(v, acp.params.update)));
}

// The subagent contract additionally requires upper-case T/Z and years 0001–9999.
const timestamp = (v: unknown) => absent(v) || (string(v) && !v.startsWith('0000') &&
  v[10] === 'T' && !v.endsWith('z') && validActivityTimestamp(v));
const details = ['activity', 'resultPreview', 'model', 'effort'];
function run(v: unknown, history: boolean, extra: string[] = []) {
  return object(v) && only(v, 'runId', 'revision', 'state', 'stopReason', 'startedAt', 'endedAt', ...details, ...extra,
    ...(history ? ['order', 'assignment'] : [])) &&
    (!history || (number(v.order) && (!('assignment' in v) || (object(v.assignment) &&
      only(v.assignment, 'parentSessionId', 'description') && id(v.assignment.parentSessionId) &&
      (!('description' in v.assignment) || summary(v.assignment.description)))))) &&
    timestamp(v.startedAt) && timestamp(v.endedAt) &&
    id(v.runId) && number(v.revision) && oneOf(v.state, 'running', 'requires_action', 'idle', 'unknown') &&
    (absent(v.stopReason) || oneOf(v.stopReason, 'end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled', 'error')) &&
    details.every(field => optional(v[field]));
}

function roster(v: Dict) {
  if (!Array.isArray(v.roster) || v.roster.length > 256 || !oneOf(v.coverage, 'partial', 'complete')) return false;
  const known = new Set<string>();
  for (const child of v.roster) {
    if (!object(child) || !only(child, 'childId', 'parentChildId', 'name', 'state', 'activity', 'stopReason') ||
        !id(child.childId) || known.has(child.childId) ||
        (!absent(child.parentChildId) && (!id(child.parentChildId) || !known.has(child.parentChildId))) ||
        !optional(child.name) || !optional(child.activity) ||
        !oneOf(child.state, 'running', 'requires_action', 'idle', 'unknown') ||
        (!absent(child.stopReason) && (child.state !== 'idle' || !oneOf(child.stopReason, 'end_turn', 'error', 'cancelled')))) return false;
    known.add(child.childId);
  }
  return absent(v.arrivalChildId) || (v.coverage === 'complete' && id(v.arrivalChildId) && known.has(v.arrivalChildId));
}

const page = ['type', 'requestId', 'nextCursor', 'hasMore'];
function valid(v: unknown, history: boolean): v is Frame {
  if (!object(v)) return false;
  if (v.type === 'subagentEvent') {
    const keys = ['type', 'subscriptionId', 'previousPosition', 'position'];
    return id(v.subscriptionId) && id(v.previousPosition) && id(v.position) &&
      ((only(v, ...keys, 'roster', 'coverage', 'arrivalChildId') && roster(v)) ||
       (only(v, ...keys, 'item') && row(v.item, history)) ||
       (only(v, ...keys, 'currentRunId', 'status') && id(v.currentRunId) && run(v.status, history)));
  }
  if (v.type === 'subagentError') {
    return oneOf(v.code, 'invalid_request', 'denied', 'not_found', 'unsupported', 'unavailable', 'resync_required', 'revoked') &&
      ((only(v, 'type', 'code', 'requestId') && id(v.requestId)) ||
       (only(v, 'type', 'code', 'subscriptionId') && id(v.subscriptionId)));
  }
  if (!id(v.requestId)) return false;
  if (v.type === 'subagentSubscribed') {
    return only(v, 'type', 'requestId', 'subscriptionId', 'position') && id(v.subscriptionId) && id(v.position);
  }
  if (v.type === 'subagentUnsubscribed') {
    return only(v, 'type', 'requestId', 'subscriptionId') && id(v.subscriptionId);
  }
  if (typeof v.hasMore !== 'boolean' || (v.hasMore ? !id(v.nextCursor) : !absent(v.nextCursor))) return false;
  if (v.type === 'subagentReadResult') {
    return run(v, history, [...page, 'childId', 'asOf', 'previousRuns']) && id(v.childId) && id(v.asOf) &&
      Array.isArray(v.previousRuns) && v.previousRuns.every(item => run(item, history));
  }
  if (!Array.isArray(v.items)) return false;
  if (v.type === 'subagentListResult') {
    return only(v, ...page, 'items', 'coverage', 'arrivalChildId') &&
      (v.coverage === undefined || oneOf(v.coverage, 'complete', 'partial', 'unavailable')) &&
      (v.arrivalChildId === undefined ||
        (id(v.arrivalChildId) && (v.coverage === undefined || v.coverage === 'complete') &&
          v.items.some(child => object(child) && child.childId === v.arrivalChildId))) &&
      v.items.every(child => object(child) &&
      only(child, 'childId', 'parentChildId', 'name') && id(child.childId) && optional(child.name) &&
      (absent(child.parentChildId) || id(child.parentChildId)));
  }
  return v.type === 'subagentTailResult' && only(v, ...page, 'items', 'asOf', 'coverage') && id(v.asOf) &&
    oneOf(v.coverage, 'complete', 'partial', 'unavailable') && v.items.every(item => row(item, history)) &&
    v.items.every((item, index, items) => index === 0 || items[index - 1].seq > item.seq);
}

export function subagentFrame(value: unknown, history = false): Frame {
  if (!valid(value, history)) throw new SubagentError('invalid_request');
  return value;
}
