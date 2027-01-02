/**
 * HyperClaw agents API - typed agent lifecycle, files, and exec. Agent chat
 * and sessions are driven over ACP (see acp.ts) through the backend /ws
 * bridge; the SDK no longer talks to runtime-internal gateway processes.
 */
import { randomFillSync } from 'node:crypto';
import NodeWebSocket from 'ws';
import { SessionsAPI, sessionMessageMetaFromWire } from './sessions.js';
import { isHostedAgent } from './agent-placement.js';
import { AGENT_FILE_MAX_BYTES, AGENT_FILE_WRITE_MAX_BYTES, RUNNER_FILE_MAX_BYTES } from './file-limits.js';
export { AGENT_FILE_MAX_BYTES, AGENT_FILE_WRITE_MAX_BYTES, RUNNER_FILE_MAX_BYTES,
  SESSION_FILE_MAX_BYTES, ATTACHMENT_INLINE_IMAGE_MAX_BYTES } from './file-limits.js';

// undici's native WebSocket (Node 18+) drops a permessage-deflate frame when
// the peer's close frame and FIN land in the same TCP chunk, surfacing as a
// 1006 with the final message lost. In Node always use the `ws` package;
// everywhere else use the native implementation. Resolved per connection (not
// module-load), and an overridden globalThis.WebSocket (e.g. a test stub) is
// honored in every runtime.
function preferredWebSocket(): typeof WebSocket {
  const global = globalThis.WebSocket;
  if (typeof process !== 'undefined' && typeof process.versions?.node === 'string' && global !== undefined) {
    // Node's built-in WebSocket is `class _WebSocket extends EventTarget`
    // (undici); anything else is a deliberate override.
    if (Function.prototype.toString.call(global).startsWith('class _WebSocket')) {
      return NodeWebSocket as unknown as typeof WebSocket;
    }
    return global;
  }
  return global ?? (NodeWebSocket as unknown as typeof WebSocket);
}
export { preferredWebSocket };
import {
  agentSlotFromDict,
  isAgentSlotSize,
  type AgentSlot,
  type AgentSlotInventory,
  type AgentSlotSize,
} from './agent-slots.js';
export {
  agentSlotFromDict,
  largestAvailableSize,
  parseAgentSlotSize,
  type AgentSlot,
  type AgentSlotInventory,
  type AgentSlotSize,
} from './agent-slots.js';
import {
  defaultAcpProxyWsUrl,
  defaultAgentsWsUrl,
  defaultHyperAcpWsUrl,
  resolveAgentsApiBase,
} from './agent-urls.js';
import { getAgentsApiBaseUrl } from './config.js';
export {
  parseControlUiAllowedOrigins,
} from './openclaw-control-ui-origin.js';
import {
  subscribeBuzzActivity,
  subscribeBuzzActivityRoute,
  type BuzzActivityHandlers,
  type BuzzActivityRouteHandlers,
  type BuzzActivitySubscription,
} from './buzz-activity.js';
import {
  CodingAgentAcpClient,
  type CodingAgentAcpConnectOptions,
} from './acp.js';
import { CodingAgentAcpPool } from './acp-pool.js';
import { AcpTurnDriver, type AcpTurnDriverOptions } from './acp-driver.js';
export {
  CodingAgentAcpClient,
  CodingAgentAcpConnectionError,
  CodingAgentAcpRequestError,
  CodingAgentSessionStartupError,
  CodingAgentAcpAttachmentError,
  CodingAgentAcpUnavailableError,
  ACP_RECONNECT_DELAYS_MS,
  type CodingAgentAcpConnectOptions,
  type CodingAgentAcpStage,
  type CodingAgentAcpDiagnostic,
  type CodingAgentAcpDiagnosticError,
} from './acp.js';
export {
  AcpTurnDriver,
  type AcpTurnBundle,
  type AcpTurnDriverOptions,
  type AcpTurnDriverState,
  type AcpTurnOutcome,
} from './acp-driver.js';
export { CodingAgentAcpPool, type AcpLease } from './acp-pool.js';
// Activity-transport error classes, re-exported here so consumers can classify
// failures without pulling the SDK root entry into their bundle.
export {
  BuzzActivityGapError,
  BuzzActivityRouteUnavailableError,
} from './buzz-activity.js';
import { APIError } from './errors.js';
import { HTTPClient, type RequestOverrides } from './http.js';
import { normalizeSlackRelayBaseUrl } from './slack-relay.js';
const DEPLOYMENTS_API_PREFIX = '/deployments';
// Production aliases remain available for explicit overrides.
export const DEFAULT_OPENCLAW_IMAGE = 'ghcr.io/hypercli/hypercli-openclaw:prod';
export const DEFAULT_HERMES_AGENT_IMAGE = 'ghcr.io/hypercli/hypercli-hermes:prod';
export const DEFAULT_OPENCODE_IMAGE = 'ghcr.io/hypercli/hypercli-opencode:prod';
export const DEFAULT_CODEX_IMAGE = 'ghcr.io/hypercli/hypercli-codex:prod';
export const DEFAULT_CLAUDE_CODE_IMAGE = 'ghcr.io/hypercli/hypercli-claude:prod';
export const DEFAULT_GOOSE_IMAGE = 'ghcr.io/hypercli/hypercli-goose:prod';
export const DEFAULT_KIMI_CODE_IMAGE = 'ghcr.io/hypercli/hypercli-kimi-code:prod';
export const DEFAULT_PI_IMAGE = 'ghcr.io/hypercli/hypercli-pi:prod';
export const DEFAULT_BUZZ_AGENT_IMAGE = 'ghcr.io/hypercli/hypercli-buzz-agent:prod';
export const DEFAULT_AGENT_RUNTIME_SCOPES = Object.freeze([
  'agents:none',
  'files:*',
  'flows:*',
  'models:*',
  'voice:*',
  'web:*',
]) as readonly string[];
export const DEFAULT_CODING_AGENT_SYNC_ROOT = '/home/node';
// Runner-docker bind-mount cap; matches the Backend wire model
// (AssignmentDockerOptions.volumes max_length).
export const MAX_DOCKER_VOLUMES = 64;
// Canonical runtime labels only: the legacy wire spellings (`openclaw`,
// `hermes-agent`) are folded to their *_acp successors by the Backend at
// create/patch (launch_contract.py LEGACY_RUNTIME_MIGRATIONS) and are
// deliberately not in this union.
export type ManagedAgentRuntime =
  | 'generic'
  | 'openclaw_acp'
  | 'hermes_acp'
  | 'buzz-agent'
  | 'opencode'
  | 'codex'
  | 'claude-code'
  | 'goose'
  | 'kimi-code'
  | 'pi';
export type CodingAgentRuntime = Extract<ManagedAgentRuntime, 'buzz-agent' | 'opencode' | 'codex' | 'claude-code' | 'goose' | 'kimi-code' | 'pi'>;
export const DEFAULT_CODING_AGENT_IMAGES: Readonly<Record<CodingAgentRuntime, string>> = {
  'buzz-agent': DEFAULT_BUZZ_AGENT_IMAGE,
  opencode: DEFAULT_OPENCODE_IMAGE,
  codex: DEFAULT_CODEX_IMAGE,
  'claude-code': DEFAULT_CLAUDE_CODE_IMAGE,
  goose: DEFAULT_GOOSE_IMAGE,
  'kimi-code': DEFAULT_KIMI_CODE_IMAGE,
  pi: DEFAULT_PI_IMAGE,
};
export const DEFAULT_CODING_AGENT_SYNC_INCLUDES: Readonly<Record<CodingAgentRuntime, readonly string[] | null>> = {
  'buzz-agent': null,
  opencode: [
    '.config/opencode',
    '.local/share/opencode',
    '.local/state/opencode',
    '.cache/opencode',
  ],
  codex: ['.codex'],
  'claude-code': ['.claude', '.claude.json'],
  goose: ['.goose'],
  'kimi-code': ['.kimi-code'],
  // Native agent state and pi-acp metadata (~/.pi/pi-acp).
  pi: ['.pi'],
};
const BUZZ_RUNTIME_COMMANDS: Record<CodingAgentRuntime, {
  command: string;
  args: string[];
}> = {
  'buzz-agent': {
    command: '/usr/local/bin/buzz-agent',
    args: [],
  },
  opencode: {
    command: '/opt/hypercli/bin/opencode',
    args: ['acp'],
  },
  codex: {
    command: '/opt/hypercli/bin/codex',
    args: [],
  },
  'claude-code': {
    command: '/opt/hypercli/bin/claude',
    args: [],
  },
  goose: {
    command: '/usr/local/bin/goose',
    args: ['acp'],
  },
  'kimi-code': {
    command: '/opt/hypercli/bin/kimi',
    args: ['acp'],
  },
  pi: {
    command: '/opt/hypercli/bin/pi-acp',
    args: [],
  },
};
export const DEFAULT_BUZZ_RUST_LOG =
  'hyper_acp=info,buzz_acp=info,pool::prompt=info,acp::stream=off';
// Sync direction: this set mirrors the provider's AUTHORITATIVE_ENV_KEYS
// (acp/buzz-backend-provider) — the boundary enforcer — and rs-sdk
// BUZZ_RESERVED_ENV; a provider-side parity test asserts the three key sets
// are identical. Keys the provider deliberately passes through as caller
// policy (BUZZ_ACP_MODEL
// — typed buzz config mints overwrite caller
// values) are excluded on purpose: they remain caller-settable launch policy
// at the boundary.
const BUZZ_RESERVED_ENV_KEYS = new Set([
  'HYPER_AGENTS_API_KEY',
  'BUZZ_PRIVATE_KEY',
  'NOSTR_PRIVATE_KEY',
  'BUZZ_AUTH_TAG',
  'BUZZ_API_TOKEN',
  'BUZZ_ACP_PRIVATE_KEY',
  'BUZZ_ACP_API_TOKEN',
  'BUZZ_RELAY_URL',
  'BUZZ_ACP_AGENT_OWNER',
  'BUZZ_ACP_AGENT_COMMAND',
  'BUZZ_ACP_AGENT_ARGS',
  'BUZZ_ACP_MCP_COMMAND',
  'BUZZ_ACP_MULTIPLE_EVENT_HANDLING',
  'BUZZ_ACP_RELAY_OBSERVER',
  'BUZZ_ACP_RESPOND_TO',
  'BUZZ_ACP_RESPOND_TO_ALLOWLIST',
  'BUZZ_ACP_SETUP_PAYLOAD',
  'BUZZ_MANAGED_AGENT',
  'BUZZ_MANAGED_AGENT_START_NONCE',
  // No longer minted anywhere (dead: nothing reads them); kept listed so
  // caller-supplied values are stripped.
  'BUZZ_ACP_DISPLAY_NAME',
  'BUZZ_ACP_TEXT_MENTIONS',
  'BUZZ_ACP_REQUIRE_REPLY',
  'BUZZ_AGENT_REQUIRE_REPLY',
  'BUZZ_ACP_SYSTEM_PROMPT',
  'BUZZ_ACP_SYSTEM_PROMPT_FILE',
  'HYPER_ACP_WS_LISTEN',
  'HYPER_ACP_LOG',
  'HYPER_ACP_WS_TOKEN',
  'HYPER_ACP_WS_URL',
  'HYPER_ACP_AGENT_COMMAND',
  'HYPER_ACP_AGENT_ARGS',
  'HYPER_ACP_PERMISSIONS',
  'HYPER_ACP_PERMISSION_MODE',
  'HYPER_ACP_AUTO_APPROVE_PERMISSION',
  'HYPER_ACP_TRACE_DB',
  'HYPER_ACP_CORS_ORIGIN',
  'CLAUDE_CODE_EXECUTABLE',
]);
export const OPENCLAW_MEMORY_SEARCH_ENV_DEFAULTS = {
  OPENCLAW_MEMORY_SEARCH_ENABLED: '1',
  OPENCLAW_MEMORY_SEARCH_SYNC_ON_SESSION_START: '0',
  OPENCLAW_MEMORY_SEARCH_SYNC_ON_SEARCH: '0',
  OPENCLAW_MEMORY_SEARCH_SYNC_WATCH: '0',
  OPENCLAW_MEMORY_SEARCH_SYNC_WATCH_DEBOUNCE_MS: '30000',
  OPENCLAW_MEMORY_SEARCH_SYNC_INTERVAL_MINUTES: '0',
} as const;
export const OPENCLAW_CRON_ENV_DEFAULTS = {
  OPENCLAW_CRON_ENABLED: '1',
} as const;
export const HERMES_CRON_ENV_DEFAULTS = {
  HERMES_CRON_ENABLED: '1',
} as const;
const DEFAULT_OPENCLAW_SYNC_EXCLUDE = [
  '.openclaw/npm/**/node_modules/**',
  '.openclaw/agents/**/agent/*.sqlite.memory-reindex-*',
  '.openclaw/agents/**/agent/*.sqlite.reindex-lock.sqlite*',
  '.openclaw/browser/**/Code Cache/**',
  '.openclaw/browser/**/GPUCache/**',
  '.openclaw/browser/**/ShaderCache/**',
  '.openclaw/browser/**/GrShaderCache/**',
  '.openclaw/browser/**/optimization_guide_model_store/**',
] as const;
const LAUNCH_CONFIG_KEYS = new Set([
  'image',
  'env',
  'secrets',
  'routes',
  'command',
  'entrypoint',
  'sync_root',
  'sync_include',
  'sync_exclude',
  'sync_uid',
  'sync_gid',
  'registry_url',
  'registry_auth',
  'restart',
  'runtime_scopes',
  'executor',
  'cwd',
  'docker',
]);
const DEFAULT_OPENCLAW_SYNC_ROOT = '/home/node';
export const DEFAULT_HERMES_AGENT_SYNC_ROOT = '/home/hermes';
export const DEFAULT_HERMES_AGENT_SYNC_EXCLUDE = [] as const;
export const DEFAULT_HERMES_AGENT_SYNC_UID = 10000;
export const DEFAULT_HERMES_AGENT_SYNC_GID = 10000;
export const AGENT_FILE_TRANSFER_CHUNK_BYTES = 64 * 1024;
export const AGENT_FILE_OPERATION_TIMEOUT_MS = 300_000;

export interface AgentExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Buffered exec stdin cap, mirrored by the backend exec protocol. */
export const AGENT_EXEC_STDIN_MAX_BYTES = 262_144;

export interface AgentMetricsResult {
  event: 'agent_metrics_result';
  ok: true;
  cpu: string;
  memory: string;
  timestamp: number;
}

export interface AgentOperationTokenResponse {
  agent_id: string;
  token: string;
  expires_at: string;
  ws_url: string;
}

export interface AgentTokenResponse {
  agent_id?: string;
  token: string;
  expires_at?: string | null;
  desktop_viewport?: { width: number; height: number } | null;
}

export interface BrowserDesktopUrlOptions {
  redirect?: string | null;
  resize?: string | null;
}

export interface AgentEnvResponse {
  agent_id: string;
  env: Record<string, string>;
  launch_epoch: number;
}

/** Minimal response from mutating one stored launch-environment key. */
export interface AgentEnvMutationResponse {
  agent_id: string;
  key: string;
  present: boolean;
  launch_epoch: number;
}

/** Minimal response from mutating one stored launch secret; values are never returned. */
export type AgentSecretMutationResponse = AgentEnvMutationResponse;

export interface AgentSecretNamesResponse {
  agent_id: string;
  names: string[];
  launch_epoch: number;
}

export interface AgentSecretResponse {
  agent_id: string;
  key: string;
  value: string;
  launch_epoch: number;
}

export interface AgentShellTokenResponse {
  agent_id: string;
  token: string;
  expires_at: string;
  ws_url: string;
  shell: string;
}

export interface AgentShellConnectOptions {
  signal?: AbortSignal;
  tokenTimeoutMs?: number;
  openTimeoutMs?: number;
}

function shellAbortError(): Error {
  const error = new Error('Shell connection cancelled');
  error.name = 'AbortError';
  return error;
}

function runShellOperation<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortOperation);
    };
    const finish = (error?: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value as T);
    };
    const abortOperation = () => {
      controller.abort(signal?.reason);
      finish(shellAbortError());
    };
    const timer = setTimeout(() => {
      controller.abort();
      finish(new Error(timeoutMessage));
    }, timeoutMs);

    if (signal?.aborted) {
      abortOperation();
      return;
    }
    signal?.addEventListener('abort', abortOperation, { once: true });
    void operation(controller.signal).then(
      (value) => finish(undefined, value),
      (error) => {
        if (error instanceof Error && error.name === 'AbortError' && !signal?.aborted) {
          finish(new Error(timeoutMessage));
        } else {
          finish(error);
        }
      },
    );
  });
}

export interface AgentLogsTokenResponse {
  agent_id?: string;
  token: string;
  expires_at?: string | null;
  ws_url?: string;
}

/** Captured runner-file provenance, matching AssignmentLogResult's product projection. */
export interface AgentLogCapture {
  assignment_id: string;
  source: 'stdout' | 'stderr';
  generation: 'current' | 'previous';
  file_generation: string | null;
  launch_epoch: number | null;
  /** Exact bytes. Empty string is an available empty file; null is unavailable. */
  content_base64: string | null;
  truncated: boolean;
  unavailable: 'unavailable' | 'not_supported' | 'invalid_limit' | 'io_error' | null;
  capture: { state: 'unknown' | 'capturing' | 'complete' | 'unavailable'; dropped_bytes: number } | null;
  diagnostics_dropped: number;
  runner_version: string;
  runner_revision: string | null;
  executable_sha256: string | null;
}

export interface AgentCapturedLogsSnapshot {
  agent_id: string;
  transport: 'runner';
  /** Lossy UTF-8 display projection, stdout then stderr; not chronological merging. */
  logs: string | null;
  unavailable: AgentLogCapture['unavailable'] | 'unsupported' | 'offline' | 'timeout' | 'busy';
  captures: AgentLogCapture[];
}
export interface AgentCapturedLogsEvent extends AgentCapturedLogsSnapshot { event: 'captured_logs' }
export type AgentLogsResponse = { agent_id: string; logs: string; transport?: undefined } | AgentCapturedLogsSnapshot;
export interface AgentLogsReadOptions {
  source?: 'both' | 'stdout' | 'stderr';
  generation?: 'current' | 'previous';
  /** Per-source bound, 1..65536. Omitted uses the backend default. */
  maxBytes?: number;
  /** Per-source bound, 1..1000. Omitted uses the backend default. */
  maxLines?: number;
}
export class AgentCapturedLogsError extends APIError {
  constructor(error: APIError, public readonly snapshot: AgentCapturedLogsSnapshot) {
    super(error.statusCode, error.detail, error.method, error.url, error.responseText, error.retryAfterSeconds);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'AgentCapturedLogsError';
    this.cause = error;
  }
}

function isCapturedLogsSnapshot(value: unknown): value is AgentCapturedLogsSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as AgentCapturedLogsSnapshot;
  return snapshot.transport === 'runner' && typeof snapshot.agent_id === 'string'
    && (typeof snapshot.logs === 'string' || snapshot.logs === null)
    && (snapshot.unavailable === null || typeof snapshot.unavailable === 'string')
    && Array.isArray(snapshot.captures);
}

function agentLogQuery(options: AgentLogsReadOptions): Record<string, string | number> {
  return {
    ...(options.source !== undefined ? { source: options.source } : {}),
    ...(options.generation !== undefined ? { generation: options.generation } : {}),
    ...(options.maxBytes !== undefined ? { max_bytes: options.maxBytes } : {}),
    ...(options.maxLines !== undefined ? { max_lines: options.maxLines } : {}),
  };
}

/**
 * One decoded frame from the agent logs WebSocket.
 *
 * The socket opens with the replayed history as `log` frames, sends
 * `history_end` once replay is complete, then streams live `log` frames. A
 * frame that is not a recognisable envelope degrades to a log line rather than
 * vanishing, so a pre-envelope or plain-text server stays readable. Unknown
 * envelope events are ignored so future control frames never reach the log view.
 */
export type AgentLogFrame =
  | { kind: 'log'; line: string }
  | { kind: 'capturedLogs'; snapshot: AgentCapturedLogsEvent }
  | { kind: 'historyEnd' }
  | { kind: 'error'; detail: string }
  | { kind: 'ignore' };

export function parseAgentLogFrame(raw: string): AgentLogFrame {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { kind: 'log', line: raw };
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { kind: 'log', line: raw };
  }
  const frame = payload as { event?: unknown; log?: unknown; detail?: unknown };
  if (typeof frame.event !== 'string') return { kind: 'log', line: raw };
  switch (frame.event) {
    case 'captured_logs':
      return isCapturedLogsSnapshot(payload)
        ? { kind: 'capturedLogs', snapshot: payload as AgentCapturedLogsEvent }
        : { kind: 'error', detail: 'Invalid captured logs snapshot' };
    case 'log':
      return {
        kind: 'log',
        line: typeof frame.log === 'string' ? frame.log : String(frame.log ?? ''),
      };
    case 'history_end':
      return { kind: 'historyEnd' };
    case 'error':
      return {
        kind: 'error',
        detail:
          typeof frame.detail === 'string' && frame.detail
            ? frame.detail
            : 'Log stream failed',
      };
    default:
      return { kind: 'ignore' };
  }
}

export interface AgentLogsConnectOptions extends AgentLogsReadOptions {
  /** Historical lines to replay before live frames. 0 replays the whole buffer. */
  tailLines?: number;
  container?: string;
  signal?: AbortSignal;
}
export interface AgentLogsSubscribeOptions extends AgentLogsConnectOptions {
  /** Runs after socket authentication and before any frame is read. */
  onReady?: () => void | Promise<void>;
  /** Runs once replay is complete, before any live frame is delivered. */
  onHistoryEnd?: () => void | Promise<void>;
  /** Replace the captured-tail view. Never append these overlapping snapshots as lines. */
  onCapturedLogs?: (snapshot: AgentCapturedLogsEvent) => void | Promise<void>;
  /**
   * Runs when the peer closes the socket, carrying the close code. Reconnect
   * policy lives with the caller, so the caller needs the code that decides it:
   * an auth-scoped close must not be retried, a transport drop may be.
   */
  onClose?: (event: { code: number; reason: string }) => void;
  /**
   * Keep the socket open after replay. With `follow: false` the returned
   * promise resolves at `history_end` or after the first captured snapshot:
   * its socket is snapshot-then-silence and would otherwise hang.
   */
  follow?: boolean;
}

export interface AgentRelayKey {
  key_id?: string | null;
  key_name?: string | null;
  tags?: string[];
  api_key?: string | null;
  api_key_preview?: string | null;
  last4?: string | null;
  [key: string]: any;
}

export interface AgentAvatarAudio {
  id: string;
  avatar_audio_url: string | null;
  s3_key: string | null;
}

function avatarAudioPath(id: string): string {
  if (!/^[\w-]+$/.test(id)) throw new TypeError('Expected a deployment ID');
  return `${DEPLOYMENTS_API_PREFIX}/${id}/avatar-audio`;
}

function avatarAudioCheck(id: string) {
  return (value: unknown) => {
    const data = value as Partial<AgentAvatarAudio> | null;
    if (data?.id !== id
      || (data.avatar_audio_url !== null && typeof data.avatar_audio_url !== 'string')
      || (data.s3_key !== null && typeof data.s3_key !== 'string')) {
      throw new Error('Invalid deployment avatar audio response');
    }
  };
}

export interface AgentProfileImageUploadResult {
  id: string;
  avatar_url: string | null;
  s3_key: string | null;
}

export interface ListAgentsOptions extends RequestOverrides {
  state?: string | null;
  handle?: string | null;
  name?: string | null;
  query?: string | null;
  includeDeleted?: boolean | null;
}

export interface AgentCapacity {
  items: Agent[];
  totalAgents: number;
  maxAgentsPerAccount: number;
  runningAgents: number;
  slots: Record<string, AgentSlotInventory>;
  agentSlots: AgentSlot[];
  pooledTpd: number;
}

export interface SlackOAuthStartOptions {
  relayBaseUrl: string;
  token: string;
}

export interface SlackOAuthStartResult {
  authorizeUrl: string;
  expiresAt?: string | null;
}

export interface SlackInstallStatusOptions {
  relayBaseUrl: string;
  token: string;
}

export interface SlackInstallStatus {
  connected: boolean;
  teamId?: string | null;
  teamName?: string | null;
  botUserId?: string | null;
  installerUserId?: string | null;
  updatedAt?: string | null;
}

export interface SlackDirectoryOptions {
  relayBaseUrl: string;
  token: string;
  cursor?: string | null;
  limit?: number | null;
}

export interface SlackDirectoryConversationsOptions extends SlackDirectoryOptions {
  types?: string | null;
}

export interface SlackDirectoryConversation {
  id: string;
  name?: string | null;
  isChannel?: boolean | null;
  isGroup?: boolean | null;
  isIm?: boolean | null;
  isMpim?: boolean | null;
  isMember?: boolean | null;
  isPrivate?: boolean | null;
}

export interface SlackDirectoryUser {
  id: string;
  name?: string | null;
  realName?: string | null;
  teamId?: string | null;
  isBot?: boolean | null;
  deleted?: boolean | null;
}

export interface SlackDirectoryConversationsResult {
  conversations: SlackDirectoryConversation[];
  nextCursor?: string | null;
}

export interface SlackDirectoryUsersResult {
  users: SlackDirectoryUser[];
  nextCursor?: string | null;
}

export interface AttachSlackRelayAgentOptions {
  relayBaseUrl: string;
  token: string;
  agentId: string;
}

export interface AttachSlackRelayAgentResult {
  connected: boolean;
  agentId: string;
  gatewayId: string;
  restartRequired: boolean;
  teamId?: string | null;
  teamName?: string | null;
  botUserId?: string | null;
}

export interface AttachDeploymentSlackRelayAgentOptions {
  relayBaseUrl: string;
  token?: string;
}

export interface BraveWebSearchOptions {
  count?: number;
  country?: string;
  searchLang?: string;
  uiLang?: string;
  freshness?: string;
}

export interface BraveWebSearchResponse {
  query?: Record<string, any>;
  web?: {
    results?: Array<Record<string, any>>;
    [key: string]: any;
  };
  [key: string]: any;
}

export interface AgentRouteConfig {
  port: number;
  prefix?: string;
  auth?: boolean;
  /** Request headers to remove before forwarding upstream. */
  remove_headers?: string[];
}

export interface AgentCorsConfig {
  allowed_origins: string[];
  allow_credentials?: boolean;
  allowed_headers?: string[];
  allowed_methods?: string[];
  max_age?: number;
}

function routeConfigBody(route: AgentRouteConfig): Record<string, unknown> {
  const body: Record<string, unknown> = { port: route.port };
  if (route.auth !== undefined) body.auth = route.auth;
  if (route.prefix !== undefined) body.prefix = route.prefix;
  if (route.remove_headers?.length) body.remove_headers = route.remove_headers;
  return body;
}

function routesConfigBody(routes: Record<string, AgentRouteConfig> | null | undefined): Record<string, AgentRouteConfig> {
  return Object.fromEntries(
    Object.entries(routes ?? {}).map(([name, route]) => [name, routeConfigBody(route) as unknown as AgentRouteConfig]),
  );
}

export interface AgentRoutesState {
  agentId: string;
  routes: Record<string, AgentRouteConfig>;
  cors: AgentCorsConfig | null;
  routeStatuses: Record<string, Record<string, unknown>>;
}

interface AgentRoutesHydrationData {
  agent_id?: string;
  routes?: Record<string, AgentRouteConfig> | null;
  cors?: AgentCorsConfig | null;
  route_statuses?: Record<string, Record<string, unknown>> | null;
}

export interface SetRoutesOptions {
  cors?: AgentCorsConfig | null;
}

/**
 * What the presented credential is, as the Backend resolves it.
 *
 * `agentId` is set for an Agent runtime key or a key with exactly one explicit
 * agent binding; it is null for an owner user credential or an unbound key.
 */
export interface AgentAccessIdentity {
  userId: string;
  authType: string;
  /** The one Agent this key speaks for; null when no unique agent can be inferred. */
  agentId: string | null;
  tags: string[];
  capabilities: string[];
  keyId: string | null;
  keyName: string | null;
  teamId: string | null;
  planId: string | null;
  /** True when this credential is one Agent's own runtime key. */
  isAgentRuntimeKey: boolean;
}

interface AgentAccessIdentityHydrationData {
  user_id?: string | null;
  auth_type?: string | null;
  agent_id?: string | null;
  tags?: string[] | null;
  capabilities?: string[] | null;
  key_id?: string | null;
  key_name?: string | null;
  team_id?: string | null;
  plan_id?: string | null;
}

export interface AgentDesktopConfigSource {
  launchConfig?: unknown;
  launch_config?: unknown;
  routes?: unknown;
}

export interface RegistryAuth {
  username: string;
  password: string;
}

/** Runner-docker launch options; bind mounts use Compose short syntax (`source:target[:ro]`). */
export interface AgentDockerOptions {
  volumes?: string[];
}

/** Runner executor; required for runner-placed agents, forbidden for hosted agents. */
export type AgentExecutor = 'process' | 'docker' | 'vm';

/** Complete Backend launch_config replacement contract. */
export interface AgentLaunchConfig {
  config?: Record<string, any>;
  image: string | null;
  env: Record<string, string>;
  secrets: Record<string, string>;
  routes: Record<string, AgentRouteConfig>;
  cors?: AgentCorsConfig | null;
  command: string[];
  entrypoint: string[];
  restart: boolean;
  sync_root: string | null;
  sync_include?: string[] | null;
  sync_exclude?: string[] | null;
  sync_uid: number | null;
  sync_gid: number | null;
  registry_url: string | null;
  registry_auth: RegistryAuth | Record<string, never>;
  runtime_scopes: string[];
  executor?: AgentExecutor;
  /** Retained Runner workspace; resolved on the Runner host. */
  cwd?: string | null;
  docker?: AgentDockerOptions | null;
}

const REQUIRED_START_LAUNCH_CONFIG_KEYS: ReadonlyArray<keyof AgentLaunchConfig> = [
  'image',
  'env',
  'secrets',
  'routes',
  'command',
  'entrypoint',
  'restart',
  'sync_root',
  'sync_uid',
  'sync_gid',
  'registry_url',
  'registry_auth',
  'runtime_scopes',
];

const OPENCLAW_SECRET_ONLY_ENV_KEYS = [
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'SLACK_USER_TOKEN',
  'SLACK_SIGNING_SECRET',
  'SLACK_RELAY_AUTH_TOKEN',
] as const;

function rejectOpenClawSecretOnlyEnv(env: Record<string, unknown>, noun = 'env'): void {
  const matches = OPENCLAW_SECRET_ONLY_ENV_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(env, key));
  if (matches.length > 0) {
    throw new Error(`${matches.join(', ')} must be supplied through secrets, not ${noun}`);
  }
}

function cloneCompleteLaunchConfig(value: AgentLaunchConfig): AgentLaunchConfig {
  if (!isPlainRecord(value)) throw new Error('launchConfig must be a complete object');
  const missing = REQUIRED_START_LAUNCH_CONFIG_KEYS.filter(
    (key) => !Object.prototype.hasOwnProperty.call(value, key),
  );
  if (missing.length > 0) {
    throw new Error(`launchConfig is incomplete; missing: ${missing.join(', ')}`);
  }
  if (
    Object.prototype.hasOwnProperty.call(value, 'sync_include')
    && Object.prototype.hasOwnProperty.call(value, 'sync_exclude')
  ) {
    throw new Error('launchConfig cannot carry both sync policies');
  }
  if (Array.isArray(value.sync_include) && value.sync_include.length === 0) {
    throw new Error('syncInclude must contain at least one path; omit it to sync all');
  }
  if (Array.isArray(value.sync_exclude) && (value.sync_exclude.includes('*') || value.sync_exclude.includes('**'))) {
    throw new Error('syncExclude cannot exclude the entire sync root; omit it to sync all');
  }
  if (typeof value.restart !== 'boolean') {
    throw new Error('launchConfig restart must be a boolean');
  }
  const executor = value.executor;
  if (executor !== undefined && executor !== null && executor !== 'process' && executor !== 'docker' && executor !== 'vm') {
    throw new Error("launchConfig executor must be 'process', 'docker' or 'vm'");
  }
  if (executor === 'process' && value.docker != null) {
    throw new Error('docker launch options require the docker executor');
  }
  return structuredClone(value) as AgentLaunchConfig;
}

export interface BuildAgentConfigOptions {
  /** Absolute Runner-host workspace. Omission selects the Runner OS owner's home. */
  cwd?: string | null;
  env?: Record<string, string>;
  secrets?: Record<string, string>;
  routes?: Record<string, AgentRouteConfig> | null;
  command?: string[] | null;
  entrypoint?: string[] | null;
  image?: string | null;
  /** Absolute runtime mount path for retained PVC storage. */
  syncRoot?: string | null;
  /**
   * Relative paths selected for steady upload and cold restore. Must contain at
   * least one path when supplied; null selects the whole sync root.
   */
  syncInclude?: readonly string[] | null;
  /**
   * Relative patterns excluded from whole-root mode. An empty array excludes
   * nothing. Ignored when a non-null include policy is supplied.
   */
  syncExclude?: readonly string[] | null;
  syncUid?: number | null;
  syncGid?: number | null;
  registryUrl?: string | null;
  registryAuth?: RegistryAuth | null;
  /** Route-plane CORS policy reconciled onto the agent's public routes. */
  cors?: AgentCorsConfig | null;
  restart?: boolean;
  runtimeScopes?: readonly string[] | null;
  /** Runner executor (process runs the command on the runner host, docker runs the image). */
  executor?: AgentExecutor;
  /** Runner-docker launch options (Compose-shape bind volumes); runner placements only. */
  docker?: AgentDockerOptions | null;
}

export interface OpenClawRouteOptions {
  includeDesktop?: boolean;
  desktopPort?: number;
  desktopAuth?: boolean;
  desktopPrefix?: string;
}

export const OPENCLAW_TRUSTED_PROXIES_ENV = 'OPENCLAW_TRUSTED_PROXIES';

export function buildOpenClawTrustedProxiesEnv(trustedProxies: readonly string[] | null | undefined): Record<string, string> {
  const proxies = (trustedProxies ?? []).map((proxy) => proxy.trim()).filter(Boolean);
  return proxies.length > 0 ? { [OPENCLAW_TRUSTED_PROXIES_ENV]: proxies.join(',') } : {};
}

export interface OpenClawMemoryIndexOptions {
  enabled?: boolean | null;
  onSessionStart?: boolean | null;
  onSearch?: boolean | null;
  watch?: boolean | null;
  watchDebounceMs?: number | null;
  intervalMinutes?: number | null;
}

export interface OpenClawHeartbeatConfig {
  every?: string;
  model?: string;
  session?: string;
  target?: string;
  directPolicy?: 'allow' | 'block';
  to?: string;
  accountId?: string;
  prompt?: string;
  includeSystemPromptSection?: boolean;
  ackMaxChars?: number;
  suppressToolErrorWarnings?: boolean;
  timeoutSeconds?: number;
  lightContext?: boolean;
  isolatedSession?: boolean;
  includeReasoning?: boolean;
  activeHours?: Record<string, any>;
  [key: string]: any;
}

export interface AgentUiAvatarMeta {
  image?: string | null;
  icon_index?: number | null;
}

export interface AgentUiRuntimeModelsMeta {
  /** Exact native model value chosen in the UI; not evidence of native acknowledgement. */
  selected?: string | null;
  /** Absent/null means all advertised models; an empty array explicitly includes none. */
  included?: string[] | null;
}

export interface AgentUiPebbleMeta {
  shape: 'Peak' | 'Cushion' | 'Drift' | 'Dome';
  finish: 'Ivory' | 'Silver' | 'Opal' | 'Glacier' | 'Apricot' | 'Pistachio' | 'Graphite';
  expression: 'Happy' | 'Curious' | 'Focused' | 'Delighted' | 'Thinking' | 'Surprised' | 'Sleepy' | 'Wink';
}

export interface AgentUiMetadataMeta {
  pebble?: AgentUiPebbleMeta;
  /** UI model preferences keyed by the exact runtime identifier. */
  models?: Record<string, AgentUiRuntimeModelsMeta>;
}

export interface AgentUiMeta {
  description?: string | null;
  /**
   * Write-compat only: PATCHes still accept it (a strict string of at most
   * 2000 characters; null clears it), but reads no longer project it.
   */
  intro?: string | null;
  /**
   * Suggested first messages shown as chips. Backend accepts at most 6 unique
   * nonblank strings of at most 120 characters each; null on write clears it.
   */
  suggestions?: string[] | null;
  avatar?: AgentUiAvatarMeta | null;
  /** Product UI metadata; unrelated stored namespaces are preserved on nested writes. */
  meta?: AgentUiMetadataMeta | null;
  /** @deprecated Legacy read/write alias; canonical soul is AgentMeta.soul. */
  soul?: string | null;
  user?: string | null;
  [key: string]: any;
}

/**
 * Per-provider integration toggle stored under meta.integrations; semantics
 * per the backend model (agents/backend/agents/launch_contract.py
 * AgentIntegrationMeta): enabled ?? true, `enabled: null` on write unsets.
 */
export interface AgentIntegrationMeta {
  enabled?: boolean | null;
}

/**
 * Canonical stored SOUL, distinct from PersonasAPI.resolve's effective persona:
 * `meta.soul` when present, else `meta.ui.soul` when present, else null (no
 * SOUL was ever authored). An empty string is an authored-empty SOUL; a
 * present value that is neither a string nor null is malformed.
 */
export function canonicalSoul(meta: AgentMeta | null | undefined): string | null {
  const source = meta?.soul !== undefined ? meta : meta?.ui;
  const value = source?.soul;
  if (value === undefined) return null;
  if (value === null || typeof value === 'string') return value;
  throw new Error('Invalid stored SOUL value');
}

export interface AgentMeta {
  /** Canonical semantic Markdown; null on write clears only this field. */
  soul?: string | null;
  /** Exact dynamic persona selector. Absent/null selects canonical SOUL; blank is invalid. */
  persona?: string | null;
  /** Canonical nonblank role identifier, at most 64 characters; null on write clears it. */
  role?: string | null;
  ui?: AgentUiMeta | null;
  status?: DeploymentMetaStatus | null;
  integrations?: Record<string, AgentIntegrationMeta> | null;
  [key: string]: any;
}

export type OpenClawModelApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'openai-codex-responses'
  | 'anthropic-messages'
  | 'google-generative-ai'
  | 'github-copilot'
  | 'bedrock-converse-stream'
  | 'ollama';

export type OpenClawModelProviderAuthMode = 'api-key' | 'aws-sdk' | 'oauth' | 'token';

export type OpenClawSecretInput =
  | string
  | {
      source?: string;
      provider?: string;
      id?: string;
      [key: string]: any;
    };

export interface OpenClawModelCompatConfig {
  thinkingFormat?: string;
  supportsTools?: boolean;
  toolSchemaProfile?: string;
  nativeWebSearchTool?: boolean;
  toolCallArgumentsEncoding?: string;
  requiresMistralToolIds?: boolean;
  requiresOpenAiAnthropicToolPayload?: boolean;
  [key: string]: any;
}

export interface OpenClawModelDefinitionConfig {
  id: string;
  name?: string;
  api?: OpenClawModelApi;
  reasoning?: boolean;
  input?: Array<'text' | 'image'>;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    [key: string]: any;
  };
  contextWindow?: number;
  maxTokens?: number;
  headers?: Record<string, string>;
  compat?: OpenClawModelCompatConfig;
  [key: string]: any;
}

export interface OpenClawModelProviderConfig {
  baseUrl: string;
  apiKey?: OpenClawSecretInput;
  auth?: OpenClawModelProviderAuthMode;
  api?: OpenClawModelApi;
  injectNumCtxForOpenAICompat?: boolean;
  headers?: Record<string, OpenClawSecretInput>;
  authHeader?: boolean;
  models?: OpenClawModelDefinitionConfig[];
  [key: string]: any;
}

export type OpenClawModelProviderPatch =
  & Partial<Omit<OpenClawModelProviderConfig, 'baseUrl'>>
  & Pick<OpenClawModelProviderConfig, 'baseUrl'>;

/**
 * Self-hosted runner placement for POST /deployments
 * (monorepo acp/hyper-runner/RUNNER.md). Tags match runner tags for the same owner;
 * runnerId pins one runner when tags are ambiguous.
 */
export interface RunnerTargetOptions {
  tags?: string[];
  runnerId?: string | null;
}

export type SessionImportPolicy = 'all' | 'none' | 'hypercli';

function sessionImportPolicy(value: unknown): SessionImportPolicy {
  if (value === 'all' || value === 'none' || value === 'hypercli') return value;
  throw new Error('Invalid session_import policy');
}

function confirmSessionImport(data: AgentHydrationData, requested?: SessionImportPolicy): void {
  if (requested !== undefined && data.session_import !== requested) {
    throw new Error('Deployment did not confirm the requested session_import policy');
  }
}

export interface CreateAgentOptions extends BuildAgentConfigOptions {
  sessionImport?: SessionImportPolicy;
  name?: string;
  handle?: string | null;
  size?: string;
  config?: Record<string, any>;
  meta?: AgentMeta | null;
  tags?: string[];
  runner?: RunnerTargetOptions | null;
  dryRun?: boolean;
  runtime?: ManagedAgentRuntime;
  /**
   * Private sessions (087): the creation-only, immutable agent marker. Its
   * sessions are end-to-end encrypted through the wire-level leg; the
   * platform never holds the key. Omit (or false) for today's public
   * behavior; there is no post-creation switch in either direction.
   */
  private?: boolean;
  kind?: 'host' | 'agent';
}

function placementKind(data: { kind?: unknown; private?: unknown }): 'host' | 'agent' {
  if (!('kind' in data) || data.kind === 'host') return 'host';
  if (data.kind === 'agent' && data.private === true) return 'agent';
  throw new Error('Invalid deployment placement kind');
}

export interface StartAgentOptions {
  dryRun?: boolean;
}

/**
 * Options for the deployment lifecycle actions stop, archive, restore, and
 * delete. Mirrors the Backend's LifecycleActionRequest (extra="forbid").
 */
export interface LifecycleActionOptions {
  /**
   * Validate the action only. The Backend returns the current Agent record
   * unchanged -- nothing mutates and the state stays as it was (the Agent is
   * not stopped, archived, restored, or deleted).
   */
  dryRun?: boolean;
}

export interface AgentUiUpdate {
  description?: string | null;
  intro?: string | null;
  suggestions?: string[] | null;
  soul?: string | null;
  user?: string | null;
  avatar?: { icon_index: number | null } | null;
  /** Nested per-runtime/per-field merge; null selected/included fields clear only that field. */
  meta?: AgentUiMetadataMeta;
}

export interface UpdateAgentOptions {
  /** Owner-only native history policy. Omit to keep the current value. */
  sessionImport?: SessionImportPolicy;
  /** Backend requires agents:* owner access; runtime self-writes are denied. Null clears. */
  soul?: string | null;
  /** Exact live persona selector; null selects canonical SOUL. Same owner permission as soul. */
  persona?: string | null;
  /** Omit to preserve; a nonblank string <=64 chars replaces verbatim; null clears. */
  role?: string | null;
  ui?: AgentUiUpdate;
  name?: string;
  handle?: string | null;
  size?: string;
  launchConfig?: Record<string, any> | null;
  /**
   * Change the runtime of a stopped agent. Switching to a managed container
   * runtime selects its default image unless this update supplies `launchConfig.image`.
   */
  runtime?: ManagedAgentRuntime;
  /** @deprecated Backend ignores this flag. Use `resetRuntimeDefaults` for a full launch reset. */
  resetImage?: boolean;
  /**
   * Per-provider integration overrides (meta.integrations): shallow-merged
   * per provider; `enabled: null` removes the provider key (unset → default
   * enabled). See {@link AgentIntegrationMeta} for the effective semantics.
   */
  integrations?: Record<string, AgentIntegrationMeta>;
  /** @deprecated Not accepted by the backend (UpdateAgentRequest is extra="forbid"); ignored. */
  refreshFromLagoon?: boolean;
  /** @deprecated Not accepted by the backend (UpdateAgentRequest is extra="forbid"); ignored. */
  error?: string | null;
}

export interface ResetRuntimeDefaultsOptions {
  runtime: ManagedAgentRuntime;
  /** Clear saved environment variables and secrets. Atlas rotates its managed key either way. */
  resetEnv?: boolean;
}

export interface ResetRuntimeDefaultsResult {
  agent: Agent;
  droppedLaunchKeys: string[];
}

function canonicalResetRuntime(value: string | null | undefined): ManagedAgentRuntime | undefined {
  if (value === 'openclaw') return 'openclaw_acp';
  if (value === 'hermes-agent') return 'hermes_acp';
  if (value === 'generic' || value === 'openclaw_acp' || value === 'hermes_acp' || supportsBuzzRuntime(value)) {
    return value;
  }
}

function confirmRuntimeReset(data: AgentHydrationData, agentId: string, requested?: ManagedAgentRuntime): void {
  const runtime = canonicalResetRuntime(data?.runtime);
  if (typeof data?.id !== 'string' || !data.id.trim() || data.id.toLowerCase() !== agentId.toLowerCase()
      || (data.dry_run !== undefined && data.dry_run !== false)
      || !runtime || (requested !== undefined && runtime !== canonicalResetRuntime(requested))) {
    throw new Error('Deployment did not confirm the runtime reset');
  }
}

function droppedLaunchConfigKeys(data: { warnings?: unknown }): string[] {
  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  return warnings
    .filter((warning): warning is { code?: unknown; dropped_keys?: unknown } => (
      Boolean(warning) && typeof warning === 'object'
    ))
    .filter((warning) => warning.code === 'unsupported_launch_config_keys_dropped')
    .flatMap((warning) => (
      Array.isArray(warning.dropped_keys) ? warning.dropped_keys.map(String) : []
    ));
}

/**
 * Folded create options for {@link Deployments.createAgent}: the generic
 * launch contract plus every per-runtime facade knob
 * (openClawRoutes/trustedProxies/cronEnabled/memoryIndex/
 * permissionMode/buzz). A runtime's
 * own launch branch reads the knobs it understands and ignores the rest,
 * exactly as the old per-runtime facades ignored fields outside their type.
 *
 * There is no Slack knob: hosted Slack is relay-attached after create
 * (`attachSlackRelayAgent`); the agents never dial a channel relay, so no
 * Slack launch env exists to set here.
 */
export interface ManagedAgentCreateOptions extends CreateAgentOptions {
  openClawRoutes?: OpenClawRouteOptions | null;
  /** Trusted proxies written as OPENCLAW_TRUSTED_PROXIES, replacing gateway.trustedProxies. */
  trustedProxies?: string[] | null;
  cronEnabled?: boolean | null;
  memoryIndex?: OpenClawMemoryIndexOptions | null;
  /**
   * @deprecated Launch permission presets are rejected. Select an advertised
   * native session configuration instead.
   */
  permissionMode?: string;
  /** @deprecated Use the typed `buzz` launch contract. */
  buzzEnabled?: boolean;
  /** Launch Buzz ACP with runtime-specific harness and MCP defaults. */
  buzz?: BuzzLaunchConfig | null;
}

export interface BuzzLaunchConfig {
  privateKeyNsec: string;
  relayUrl: string;
  authTag?: string | null;
  model?: string | null;
  respondTo?: string | null;
  respondToAllowlist?: string[];
  rustLog?: string;
}

function buildBuzzLaunchEnv(
  runtime: CodingAgentRuntime,
  buzz: BuzzLaunchConfig,
): Record<string, string> {
  if (!buzz.privateKeyNsec.trim()) throw new Error('buzz.privateKeyNsec is required');
  if (!buzz.relayUrl.trim()) throw new Error('buzz.relayUrl is required');
  const harness = BUZZ_RUNTIME_COMMANDS[runtime];
  const env: Record<string, string> = {
    BUZZ_RELAY_URL: buzz.relayUrl,
    BUZZ_ACP_AGENT_COMMAND: harness.command,
    BUZZ_ACP_AGENT_ARGS: harness.args.join(','),
  };
  if (buzz.rustLog) env.RUST_LOG = buzz.rustLog;
  const optional: Record<string, string | undefined | null> = {
    BUZZ_ACP_MODEL: buzz.model,
    BUZZ_ACP_RESPOND_TO: buzz.respondTo,
    BUZZ_ACP_RESPOND_TO_ALLOWLIST: buzz.respondToAllowlist?.length
      ? buzz.respondToAllowlist.join(',')
      : undefined,
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value) env[key] = value;
  }
  return env;
}

function buildBuzzLaunchSecrets(buzz: BuzzLaunchConfig): Record<string, string> {
  if (!buzz.privateKeyNsec.trim()) throw new Error('buzz.privateKeyNsec is required');
  const secrets: Record<string, string> = {
    BUZZ_PRIVATE_KEY: buzz.privateKeyNsec,
  };
  // The NIP-OA attestation is a bearer credential: keep it in the k8s-backed
  // secrets projection (unrolled to env at launch) rather than plaintext env.
  if (buzz.authTag) secrets.BUZZ_AUTH_TAG = buzz.authTag;
  return secrets;
}

/** Construct the Buzz-owned launch fields for create or a stopped deployment update.
 * Callers retain all other stored launch fields. No network or identity generation.
 */
export function buildBuzzLaunchConfig(
  runtime: CodingAgentRuntime,
  buzz: BuzzLaunchConfig | null,
  apiBase: string,
  stored: Record<string, any> = {},
): Record<string, any> {
  if (!Object.prototype.hasOwnProperty.call(BUZZ_RUNTIME_COMMANDS, runtime)) {
    throw new Error('Buzz requires a coding runtime');
  }
  const env = { ...(stored.env ?? {}) };
  const secrets = { ...(stored.secrets ?? {}) };
  if (buzz) {
    for (const key of BUZZ_RESERVED_ENV_KEYS) { delete env[key]; delete secrets[key]; }
    Object.assign(env, buildBuzzLaunchEnv(runtime, buzz));
    Object.assign(secrets, buildBuzzLaunchSecrets(buzz));
  }
  env.RUST_LOG ??= DEFAULT_BUZZ_RUST_LOG;
  for (const key of [
    'HYPER_ACP_WS_LISTEN', 'HYPER_ACP_LOG', 'HYPER_ACP_WS_TOKEN',
    'BUZZ_ACP_RELAY_OBSERVER', 'HYPER_ACP_AGENT_COMMAND', 'HYPER_ACP_AGENT_ARGS',
    'HYPER_ACP_AUTO_APPROVE_PERMISSION', 'HYPER_ACP_PERMISSIONS', 'HYPER_ACP_PERMISSION_MODE',
  ]) { delete env[key]; delete secrets[key]; }
  env.HYPER_ACP_WS_URL = defaultHyperAcpWsUrl(apiBase);
  return { ...stored, env, secrets, routes: {}, restart: false,
    command: [stored.executor === 'process' ? 'hyper-acp' : '/usr/local/bin/hyper-acp'] };
}

/** Whether the runtime has a Buzz coding harness launch mapping. */
export function supportsBuzzRuntime(runtime: string | null | undefined): runtime is CodingAgentRuntime {
  return typeof runtime === 'string' && Object.prototype.hasOwnProperty.call(BUZZ_RUNTIME_COMMANDS, runtime);
}

export interface RuntimeAuthMethod {
  id: string;
  kind: string;
  command: string[];
  metadata: Record<string, unknown>;
}

export interface RuntimeAuthStatus {
  authenticated: boolean;
  provider?: string | null;
  account?: string | null;
  method?: string | null;
  detail: Record<string, unknown>;
}

export interface RuntimeAuthLoginOptions {
  method?: string;
  provider?: string;
  providerMethod?: string;
  email?: string;
  challengeTimeoutMs?: number;
}

export interface AgentExecOptions {
  timeout?: number;
  dryRun?: boolean;
  /**
   * Optional buffered stdin delivered to the command, then closed (stdin EOF).
   * Omit on interactive callers; the pod command sees stdin attached only
   * when this is set.
   */
  stdin?: string | Uint8Array;
}

export interface AgentFileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  size_formatted?: string;
  mime_type?: string;
  mimeType?: string;
  content_type?: string;
  contentType?: string;
  last_modified?: string;
  checksum?: string;
  checksum_algorithm?: string;
  checksumAlgorithm?: string;
  hash?: string;
  hash_algorithm?: string;
  hashAlgorithm?: string;
  sha256?: string;
  sha_256?: string;
  md5?: string;
  etag?: string;
  version_id?: string;
  versionId?: string;
  [key: string]: any;
}

export interface AgentFileReadOptions {
  maxBytes?: number;
  signal?: AbortSignal;
}

/** Tuning for {@link Deployments.waitForFileApiReady}. */
export interface AgentFileApiReadyOptions {
  /** Give up after this long. Default 90s. */
  timeoutMs?: number;
  /** Successful reads required in a row before declaring ready. Default 2. */
  consecutive?: number;
  /** Delay between attempts. Default 1s. */
  pollMs?: number;
}

export interface AgentFileReadBytesResult {
  content: Uint8Array;
  mimeType?: string;
}

export interface AgentFileTokenResponse {
  url: string;
  token: string;
  expires_at: string;
}

type ReefFileAccess = { url: string; token: string };
type AgentFileAccess = ReefFileAccess | { transport: 'runner'; maxBytes: number; chunkBytes: number };

function nativeFilePath(path: string): string {
  if (!path || encodeUtf8(path).byteLength > 4096 || /[\\:\0]/.test(path)
    || path.split('/').some((part) => !part || part === '.' || part === '..' || /[ .]$/.test(part))) {
    throw new Error('Runner file paths must be portable paths relative to the assignment root');
  }
  return path;
}

function resolveSyncRootFilePath(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized) || normalized.includes('\0')) {
    throw new Error('agent file paths must be relative to the sync root');
  }
  const parts = normalized.split('/');
  if (parts.includes('..')) {
    throw new Error('agent file paths must stay within the sync root');
  }
  return parts.filter((part) => part && part !== '.').join('/');
}

function normalizeWritableBackendFilePath(path: string): string {
  return resolveSyncRootFilePath(path);
}

function isUuidRef(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.trim());
}

function isDirectAgentIdRef(value: string): boolean {
  const raw = value.trim();
  return isUuidRef(raw) || /^[0-9a-f]{6,}$/i.test(raw) || /^(agent|external)[-_:]/i.test(raw);
}

function isSelfAgentRef(value: string): boolean {
  return value.trim().toLowerCase() === 'self';
}

function agentRoutesStateFromData(data: AgentRoutesHydrationData): AgentRoutesState {
  const routes = data?.routes;
  if (!routes || typeof routes !== 'object' || Array.isArray(routes)) {
    throw new Error('Invalid route snapshot');
  }
  return {
    agentId: String(data.agent_id ?? ''),
    routes: structuredClone(routes),
    cors: data.cors === null || data.cors === undefined ? null : structuredClone(data.cors),
    routeStatuses: structuredClone(data.route_statuses ?? {}),
  };
}

function agentAccessIdentityFromData(
  data: AgentAccessIdentityHydrationData,
): AgentAccessIdentity {
  const payload = data ?? {};
  const agentId = payload.agent_id ? String(payload.agent_id) : null;
  return {
    userId: String(payload.user_id ?? ''),
    authType: String(payload.auth_type ?? ''),
    agentId,
    tags: (payload.tags ?? []).map((tag) => String(tag)),
    capabilities: (payload.capabilities ?? []).map((item) => String(item)),
    keyId: payload.key_id ? String(payload.key_id) : null,
    keyName: payload.key_name ? String(payload.key_name) : null,
    teamId: payload.team_id ? String(payload.team_id) : null,
    planId: payload.plan_id ? String(payload.plan_id) : null,
    isAgentRuntimeKey: Boolean(
      agentId
      && (payload.tags ?? []).includes('runtime=agent')
      && (payload.tags ?? []).includes(`runtime_agent=${agentId}`),
    ),
  };
}

/** Backend-discovered file access scoped to an agent's retained storage root. */
export class AgentFiles {
  constructor(
    private readonly agent: Agent,
    private readonly deployments: Deployments,
  ) {}

  async list(path = ''): Promise<AgentFileEntry[]> {
    return this.deployments.filesList(this.agent, path);
  }

  async readBytes(path: string, options?: AgentFileReadOptions): Promise<Uint8Array> {
    return this.deployments.fileReadBytes(this.agent, path, options);
  }

  async readBytesWithMetadata(path: string, options?: AgentFileReadOptions): Promise<AgentFileReadBytesResult> {
    return this.deployments.fileReadBytesWithMetadata(this.agent, path, options);
  }

  async read(path: string, options?: AgentFileReadOptions): Promise<string> {
    return this.deployments.fileRead(this.agent, path, options);
  }

  async writeBytes(path: string, content: Uint8Array | ArrayBuffer | string, options: { signal?: AbortSignal } = {}): Promise<Record<string, any>> {
    return this.deployments.fileWriteBytes(this.agent, path, content, options);
  }

  async write(path: string, content: string): Promise<Record<string, any>> {
    return this.deployments.fileWrite(this.agent, path, content);
  }

  async delete(path: string, options: { recursive?: boolean } = {}): Promise<Record<string, any>> {
    return this.deployments.fileDelete(this.agent, path, options);
  }
}

export interface AgentDirectoryListing {
  type: 'directory';
  prefix: string;
  directories: AgentFileEntry[];
  files: AgentFileEntry[];
  truncated?: boolean;
  [key: string]: any;
}

export type AgentState =
  | 'CREATING'
  | 'STARTING'
  | 'RESTORING'
  | 'RUNNING'
  | 'STOPPING'
  | 'STOPPED'
  | 'ARCHIVING'
  | 'ARCHIVED'
  | 'FAILED'
  | 'NO_NAMESPACE'
  | 'DELETED'
  | (string & {});

/** Canonical states understood by this SDK. AgentState remains forward-open. */
export const CANONICAL_AGENT_STATES = [
  'CREATING',
  'STARTING',
  'RESTORING',
  'RUNNING',
  'STOPPING',
  'STOPPED',
  'ARCHIVING',
  'ARCHIVED',
  'FAILED',
  'NO_NAMESPACE',
  'DELETED',
] as const satisfies readonly AgentState[];

export const AGENT_TRANSITIONAL_STATES: ReadonlySet<AgentState> = new Set([
  'CREATING',
  'STARTING',
  'RESTORING',
  'STOPPING',
  'ARCHIVING',
]);

export const AGENT_RUNTIME_INACTIVE_STATES: ReadonlySet<AgentState> = new Set([
  'STOPPED',
  'ARCHIVING',
  'ARCHIVED',
  'FAILED',
  'NO_NAMESPACE',
  'DELETED',
]);

export function isAgentTransitionalState(state: string): boolean {
  return AGENT_TRANSITIONAL_STATES.has(state.toUpperCase());
}

export function isAgentRuntimeInactiveState(state: string): boolean {
  return AGENT_RUNTIME_INACTIVE_STATES.has(state.toUpperCase());
}

/** Agent states that make waitRunning fail before its deadline, instead of timing out. */
export const AGENT_WAIT_RUNNING_FAILURE_STATES: ReadonlySet<AgentState> = new Set([
  'STOPPED',
  'ARCHIVED',
  'DELETED',
  'FAILED',
  'NO_NAMESPACE',
]);

/**
 * Fixed local hostname-settle delay (ms) after an agent reaches RUNNING. A new
 * agent's hostname DNS record is committed before the API responds, but edge
 * propagation can still NXDOMAIN transiently; callers avoid that window by
 * waiting locally instead of holding a backend transaction open.
 *
 * This is a fixed guess, not a readiness signal. When the next step is a file
 * operation, prefer the file-API readiness poll, which observes the API
 * actually serving instead of assuming a duration.
 */
export const DEFAULT_HOSTNAME_SETTLE_DELAY_MS = 15_000;

/**
 * Convert a human-facing agent name into the stable DNS-safe deployment name
 * accepted by the managed-agent API. The identity suffix avoids collisions
 * without changing the display name published to chat surfaces.
 */
export function canonicalDeploymentName(displayName: string, identity: string): string {
  const SUFFIX_LEN = 8;
  const MAX_NAME_LEN = 32;
  let base = '';
  let previousHyphen = false;
  for (const character of displayName.toLowerCase()) {
    if ((character >= 'a' && character <= 'z') || (character >= '0' && character <= '9')) {
      base += character;
      previousHyphen = false;
    } else if (base && !previousHyphen) {
      base += '-';
      previousHyphen = true;
    }
  }
  while (base.endsWith('-')) base = base.slice(0, -1);
  if (!/^[a-z]/.test(base)) base = `buzz-${base}`;
  const suffix = identity.slice(0, Math.min(identity.length, SUFFIX_LEN));
  const maxBaseLen = MAX_NAME_LEN - suffix.length - 1;
  if (base.length > maxBaseLen) base = base.slice(0, maxBaseLen);
  while (base.endsWith('-')) base = base.slice(0, -1);
  if (base.length < 2) base = 'buzz';
  return `${base}-${suffix}`;
}

export type DeploymentMetaObservedState = 'RUNNING' | 'STOPPED';

export interface DeploymentMetaStatus {
  status: 'ok' | 'error' | string;
  clusterId: string | null;
  namespace: string | null;
  observedState: DeploymentMetaObservedState | null;
  reason: string | null;
  message: string | null;
  observedAt: string | null;
}

export interface DeploymentTransitionEvent {
  type: 'deployment.transition';
  agent_id: string;
  state?: AgentState;
  reason?: string | null;
  error?: string | null;
  message?: string | null;
}

export interface DeploymentImportStatusEvent {
  type: 'deployment.import_status';
  agent_id: string;
  status: 'ok' | 'error' | string;
  namespace: string;
  observed_state?: AgentState | null;
  reason?: string | null;
  message?: string | null;
  observed_at: string;
}

export interface RunnerPresenceEvent {
  type: 'runner.presence';
  runner_id: string;
  presence: 'connected' | 'disconnected' | 'registered' | 'deregistered';
  at: string;
}

/** The keychain registry's `keys.changed` tick (087): a refresh trigger for
 * keychain-derived state. The payload names what changed — a registration
 * (with its superseded placement keys), key 0, a revocation, a session bag
 * write, a recorded pairing admission, or a generation reset. Consumers
 * re-read current state over REST; nothing here is applied directly. */
export interface KeysChangedEvent {
  type: 'keys.changed';
  registered?: string;
  superseded?: string[];
  key0?: string;
  p0_generation?: number;
  revoked?: string;
  bag?: string;
  epoch?: number;
  pairing?: string;
  reset?: boolean;
  invalidated_generation?: number;
  next_generation?: number;
}

export interface RoomCreatedEvent {
  type: 'roomCreated';
  room_id: string;
  session_id?: string;
  title?: string | null;
}

/** Invalidate invitation lists. */
export interface RoomInvitationsChangedEvent { type: 'roomInvitationsChanged' }
/** Invalidate room access projections. */
export interface RoomAccessChangedEvent { type: 'roomAccessChanged' }
export interface RoomCatalogChangedEvent { type: 'roomCatalogChanged' }
export interface RoomTitleChangedEvent { type: 'roomTitleChanged'; room_id: string }
export interface RoomMessageCommittedEvent {
  type: 'roomMessageCommitted';
  room_id: string;
  session_id: string;
  message_id: string;
  seq: number;
}

function isRoomNotice(frame: Record<string, unknown>): boolean {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  if (typeof frame.room_id !== 'string' || !uuid.test(frame.room_id)) return false;
  if (frame.type === 'roomTitleChanged') return Object.keys(frame).length === 2;
  return frame.type === 'roomMessageCommitted' && Object.keys(frame).length === 5
    && typeof frame.session_id === 'string' && uuid.test(frame.session_id)
    && typeof frame.message_id === 'string' && frame.message_id.trim().length > 0
    && Number.isSafeInteger(frame.seq) && (frame.seq as number) > 0;
}
/** A committed child-title change. */
export interface RoomSessionTitleChangedEvent {
  type: 'roomSessionTitleChanged';
  room_id: string;
  session_id: string;
}

const KEYS_CHANGED_EVENT_FIELDS: Record<string, 'string' | 'string[]' | 'number' | 'boolean'> = {
  registered: 'string',
  superseded: 'string[]',
  key0: 'string',
  p0_generation: 'number',
  revoked: 'string',
  bag: 'string',
  epoch: 'number',
  pairing: 'string',
  reset: 'boolean',
  invalidated_generation: 'number',
  next_generation: 'number',
};

/** The closed `keys.changed` wire frame: every payload key is a known field
 * with its exact type, and at least one payload field is present (the
 * backend's tick never travels bare). */
function isKeysChangedFrame(frame: Record<string, unknown>): boolean {
  let payload = 0;
  for (const [key, value] of Object.entries(frame)) {
    if (key === 'type') continue;
    const kind = KEYS_CHANGED_EVENT_FIELDS[key];
    if (kind === undefined) return false;
    if (kind === 'string[]') {
      if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return false;
    } else if (typeof value !== kind) {
      return false;
    }
    payload += 1;
  }
  return payload > 0;
}

export type DeploymentEvent = DeploymentTransitionEvent | DeploymentImportStatusEvent | RunnerPresenceEvent | KeysChangedEvent | RoomCreatedEvent | RoomInvitationsChangedEvent | RoomAccessChangedEvent | RoomCatalogChangedEvent | RoomSessionTitleChangedEvent | RoomTitleChangedEvent | RoomMessageCommittedEvent | import('./sessions.js').SessionReactionOperation | import('./sessions.js').RoomReactionTick;

export interface DeploymentSubscribeOptions {
  /** Request body-free Room notices. Only an explicit ready echo enables them. */
  roomChanges?: boolean;
  signal?: AbortSignal;
  /** Runs after socket authentication and before transition frames are read. */
  onReady?: () => void | Promise<void>;
}

export type DeploymentSize = AgentSlotSize | 'atlas';

export interface AgentStateFields {
  id: string;
  userId: string;
  state: AgentState;
  name?: string | null;
  handle?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
  avatarAudioUrl?: string | null;
  displayIdentity?: Record<string, any> | null;
  runtime?: string | null;
  hyperAcpVersion?: number | null;
  managed?: boolean | null;
  isLaunchable?: boolean;
  gatewayId?: string | null;
  relayKey?: AgentRelayKey | null;
  cpu: number;
  memory: number;
  requestedSize?: DeploymentSize | null;
  slotType?: 'atlas' | null;
  /**
   * Private sessions (087): the creation-only, immutable agent marker. A
   * session's privacy is derived from it (enc_epoch), never chosen. Older
   * Backends without the field hydrate as `false` — never a silent absence.
   */
  private: boolean;
  kind: 'host' | 'agent';
  sessionImport?: SessionImportPolicy;
  hostname?: string | null;
  tags?: string[];
  jwtToken?: string | null;
  jwtExpiresAt?: Date | null;
  startedAt?: Date | null;
  stoppedAt?: Date | null;
  archivedAt?: Date | null;
  archivePrefix?: string | null;
  deletedAt?: Date | null;
  disconnectedAt?: Date | null;
  agentSlotId?: string | null;
  clusterId?: string | null;
  /** Pinned self-hosted runner placement, when the Agent deployment is runner-bound. */
  runner?: { tags: string[]; runnerId: string | null } | null;
  launchEpoch?: number;
  createdAt?: Date | null;
  updatedAt?: Date | null;
  /**
   * Whole seconds since the Backend last accepted a write of this row. Not a
   * state-entry age: an ordinary edit moves it too, and a re-projected state
   * does not. The Backend computed it when it serialized the response, so it
   * is stale by however long the caller has held the object.
   */
  sinceSeconds?: number | null;
  launchConfig?: Record<string, any> | null;
  meta?: AgentMeta | null;
  routes: Record<string, AgentRouteConfig>;
  command: string[];
  entrypoint: string[];
  dryRun: boolean;
}

export interface AgentHydrationData {
  session_import?: unknown;
  id?: string;
  user_id?: string;
  state?: AgentState;
  name?: string | null;
  handle?: string | null;
  display_name?: string | null;
  avatar_url?: string | null;
  avatar_audio_url?: string | null;
  display_identity?: Record<string, any> | null;
  runtime?: string | null;
  hyper_acp_version?: number | null;
  managed?: boolean | null;
  is_launchable?: boolean;
  gateway_id?: string | null;
  relay_key?: AgentRelayKey | null;
  cpu?: number;
  memory?: number;
  requested_size?: unknown;
  slot_type?: unknown;
  /** Private sessions (087): creation-only marker; absent on an older Backend hydrates as false. */
  private?: boolean;
  kind?: unknown;
  hostname?: string | null;
  tags?: string[] | null;
  jwt_token?: string | null;
  jwt_expires_at?: string | null;
  started_at?: string | null;
  stopped_at?: string | null;
  archived_at?: string | null;
  archive_prefix?: string | null;
  deleted_at?: string | null;
  disconnected_at?: string | null;
  agent_slot_id?: string | null;
  cluster_id?: string | null;
  runner?: { tags?: string[]; runner_id?: string | null } | null;
  launch_epoch?: number;
  created_at?: string | null;
  updated_at?: string | null;
  since_seconds?: number | null;
  launch_config?: Record<string, any> | null;
  meta?: Record<string, any> | null;
  routes?: Record<string, AgentRouteConfig> | null;
  command?: string[] | null;
  entrypoint?: string[] | null;
  dry_run?: boolean;
  [key: string]: any;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value) return null;
  return new Date(value.replace('Z', '+00:00'));
}

function parseSinceSeconds(value: unknown): number | null {
  // Absent on an older Backend, and null when the row has no last write:
  // both mean "age unknown", which no caller may read as zero.
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function metaStatusFromDict(data: unknown): DeploymentMetaStatus | null {
  if (!isPlainRecord(data)) return null;
  const observed = data.observed_state === 'RUNNING' || data.observed_state === 'STOPPED'
    ? data.observed_state
    : null;
  return {
    status: typeof data.status === 'string' ? data.status : '',
    clusterId: typeof data.cluster_id === 'string' ? data.cluster_id : null,
    namespace: typeof data.namespace === 'string' ? data.namespace : null,
    observedState: observed,
    reason: typeof data.reason === 'string' ? data.reason : null,
    message: typeof data.message === 'string' ? data.message : null,
    observedAt: typeof data.observed_at === 'string' ? data.observed_at : null,
  };
}

function agentMetaFromDict(data: unknown): AgentMeta | null {
  if (!isPlainRecord(data)) return null;
  const meta = structuredClone(data) as AgentMeta;
  if (Object.prototype.hasOwnProperty.call(data, 'status')) {
    meta.status = metaStatusFromDict(data.status);
  }
  return meta;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTruthyEnv(value: unknown): boolean {
  return ['1', 'true', 'yes', 'on', 'enabled'].includes(String(value ?? '').trim().toLowerCase());
}

function isFalseyEnv(value: unknown): boolean {
  return ['0', 'false', 'no', 'off', 'disabled'].includes(String(value ?? '').trim().toLowerCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pathParts(path: string | Array<string | number>): Array<string | number> {
  if (Array.isArray(path)) return path;
  const parts: Array<string | number> = [];
  for (const part of path.replace(/\[(\d+)\]/g, '.$1').split('.')) {
    if (!part) continue;
    parts.push(/^\d+$/.test(part) ? Number(part) : part);
  }
  return parts;
}

export function getLaunchConfigValue(launchConfig: unknown, path: string | Array<string | number>): unknown {
  let current = launchConfig;
  for (const part of pathParts(path)) {
    if (typeof part === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[part];
      continue;
    }
    if (!isPlainRecord(current)) return undefined;
    current = current[part];
  }
  return current;
}

export function routesHaveDesktop(routes: unknown): boolean {
  if (!isPlainRecord(routes)) return false;
  if (isPlainRecord(routes.desktop)) return true;
  return Object.values(routes).some((route) => isPlainRecord(route) && route.prefix === 'desktop');
}

export function launchConfigHasDesktop(launchConfig: unknown): boolean {
  if (!isPlainRecord(launchConfig)) return false;
  const desktopEnabled = getLaunchConfigValue(launchConfig, 'env.HYPER_DESKTOP_ENABLED');
  if (isFalseyEnv(desktopEnabled)) return false;
  if (isTruthyEnv(desktopEnabled)) return true;
  return routesHaveDesktop(getLaunchConfigValue(launchConfig, 'routes'));
}

export function agentConfigHasDesktop(source: AgentDesktopConfigSource | null | undefined): boolean {
  if (!source) return false;
  const launchConfig = source.launchConfig ?? source.launch_config;
  const desktopEnabled = getLaunchConfigValue(launchConfig, 'env.HYPER_DESKTOP_ENABLED');
  if (isFalseyEnv(desktopEnabled)) return false;
  return (
    launchConfigHasDesktop(launchConfig) ||
    routesHaveDesktop(source.routes)
  );
}

function browserDesktopRedirectPath(options: BrowserDesktopUrlOptions = {}): string {
  const redirect = (options.redirect ?? 'vnc_lite.html').trim() || 'vnc_lite.html';
  if (redirect.includes('\\')) {
    throw new Error('Desktop redirect must be a relative path');
  }

  const base = 'https://desktop.local';
  const parsed = new URL(redirect, `${base}/`);
  if (parsed.origin !== base) {
    throw new Error('Desktop redirect must be a relative path');
  }

  if (options.resize !== null) {
    const resize = options.resize ?? 'scale';
    if (resize.trim()) {
      // vnc_lite.html (the default viewer) takes `scale=true`; the full vnc.html
      // UI takes `resize=scale`. Emit the parameter for whichever page the
      // redirect targets.
      const targetsLite = (parsed.pathname.endsWith('vnc_lite.html') || parsed.pathname.endsWith('vnc_auto.html'));
      if (targetsLite) parsed.searchParams.set('scale', resize === 'scale' ? 'true' : resize);
      else parsed.searchParams.set('resize', resize);
    }
  }

  const pathname = parsed.pathname.replace(/^\/+/, '') || 'vnc_lite.html';
  return `${pathname}${parsed.search}${parsed.hash}`;
}

export function buildBrowserDesktopUrl(
  desktopBaseUrl: string,
  token: string,
  options: BrowserDesktopUrlOptions = {},
): string {
  const jwt = token.trim();
  if (!jwt) throw new Error('Desktop token is required');

  const url = new URL('/_jwt_auth', desktopBaseUrl);
  url.searchParams.set('jwt', jwt);
  url.searchParams.set('redirect', browserDesktopRedirectPath(options));
  return url.toString();
}

function isDirectoryListingPayload(value: unknown): value is AgentDirectoryListing {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Record<string, unknown>;
  return (
    payload.type === 'directory' &&
    Array.isArray(payload.directories) &&
    Array.isArray(payload.files)
  );
}

export { defaultAcpProxyWsUrl, defaultHyperAcpWsUrl, resolveAgentsApiBase } from './agent-urls.js';

function randomHexToken(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(buffer);
  } else {
    randomFillSync(bytes ? buffer.subarray(0, bytes) : buffer);
  }
  return Array.from(buffer, (value) => value.toString(16).padStart(2, '0')).join('');
}

function encodeFilePath(path: string): string {
  return path
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function decodeUtf8(content: Uint8Array): string {
  return new TextDecoder().decode(content);
}

function encodeUtf8(content: string): Uint8Array {
  return new TextEncoder().encode(content);
}

function encodeBase64(data: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(data).toString('base64');
  }
  // Browser fallback: btoa over chunked binary string (avoids arg-limit blowups)
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < data.length; i += CHUNK) {
    binary += String.fromCharCode(...data.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function fileReadLimitError(path: string, maxBytes: number): Error {
  return new Error(`File ${path} exceeds the ${maxBytes / 1024 / 1024} MiB read limit`);
}

async function readResponseBytes(response: Response, path: string, maxBytes?: number): Promise<Uint8Array> {
  if (maxBytes === undefined) return new Uint8Array(await response.arrayBuffer());
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('maxBytes must be a non-negative safe integer');
  }

  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel();
    throw fileReadLimitError(path, maxBytes);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw fileReadLimitError(path, maxBytes);
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw fileReadLimitError(path, maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function toUint8Array(content: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof content === 'string') return encodeUtf8(content);
  if (content instanceof Uint8Array) return content;
  return new Uint8Array(content);
}

function execResultFromDict(data: any): AgentExecResult {
  return {
    exitCode: data.exit_code ?? -1,
    stdout: data.stdout || '',
    stderr: data.stderr || '',
  };
}

function ownKeysEqual(value: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length
    && keys.every((key, index) => key === [...expected].sort()[index]);
}

function validateAgentWsToken(
  value: unknown,
  agentId: string,
  purpose: 'metrics' | 'exec' | 'shell',
  shell?: string,
): AgentOperationTokenResponse | AgentShellTokenResponse {
  const base = purpose === 'shell'
    ? ['agent_id', 'expires_at', 'shell', 'ws_url']
    : ['agent_id', 'expires_at', 'ws_url'];
  const invalid = () => new Error(`Backend returned an invalid Agent ${purpose} token response`);
  if (!isPlainRecord(value)) throw invalid();
  if (!ownKeysEqual(value, [...base, 'token']) || typeof value.token !== 'string' || !value.token) {
    throw invalid();
  }
  if (
    value.agent_id !== agentId
    || typeof value.expires_at !== 'string'
    || !value.expires_at
    || typeof value.ws_url !== 'string'
    || !value.ws_url
    || (purpose === 'shell' && value.shell !== shell)
  ) {
    throw invalid();
  }
  let parsed: URL;
  try {
    parsed = new URL(value.ws_url);
  } catch {
    throw invalid();
  }
  if (
    !['ws:', 'wss:'].includes(parsed.protocol)
    || !parsed.hostname
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || !parsed.pathname.endsWith(`/ws/${purpose}/${agentId}`)
  ) {
    throw invalid();
  }
  return value as unknown as
    AgentOperationTokenResponse | AgentShellTokenResponse;
}

function validateDeploymentEventToken(value: unknown): { token: string; ws_url: string } {
  const invalid = () => new Error('Backend returned an invalid deployment event token response');
  if (!isPlainRecord(value) || !ownKeysEqual(value, ['token', 'ws_url'])) throw invalid();
  if (typeof value.token !== 'string' || !value.token || typeof value.ws_url !== 'string' || !value.ws_url) {
    throw invalid();
  }
  let parsed: URL;
  try {
    parsed = new URL(value.ws_url);
  } catch {
    throw invalid();
  }
  if (!['ws:', 'wss:'].includes(parsed.protocol) || !parsed.hostname || parsed.search || parsed.hash) {
    throw invalid();
  }
  return { token: value.token, ws_url: value.ws_url };
}

function validateAgentLogsToken(value: unknown): AgentLogsTokenResponse {
  const invalid = () => new Error('Backend returned an invalid Agent logs token response');
  if (!isPlainRecord(value)) throw invalid();
  if (!ownKeysEqual(value, ['agent_id', 'expires_at', 'token', 'ws_url'])) throw invalid();
  if (typeof value.token !== 'string' || !value.token) throw invalid();
  if (typeof value.agent_id !== 'string' || !value.agent_id) throw invalid();
  if (typeof value.expires_at !== 'string' || !value.expires_at) throw invalid();
  if (typeof value.ws_url !== 'string' || !value.ws_url) throw invalid();
  if (typeof value.ws_url === 'string') {
    let parsed: URL;
    try {
      parsed = new URL(value.ws_url);
    } catch {
      throw invalid();
    }
    if (!['ws:', 'wss:'].includes(parsed.protocol) || !parsed.hostname || parsed.search || parsed.hash) {
      throw invalid();
    }
  }
  return value as unknown as AgentLogsTokenResponse;
}

function validateAgentMetricsResult(value: unknown): AgentMetricsResult {
  if (!isPlainRecord(value) || value.event !== 'agent_metrics_result') {
    throw new Error('Agent metrics WebSocket returned an invalid result frame');
  }
  if (value.ok === false && ownKeysEqual(value, ['error', 'event', 'ok'])
    && typeof value.error === 'string' && value.error) {
    throw new Error(value.error);
  }
  if (
    value.ok !== true
    || !ownKeysEqual(value, ['cpu', 'event', 'memory', 'ok', 'timestamp'])
    || typeof value.cpu !== 'string'
    || typeof value.memory !== 'string'
    || !Number.isInteger(value.timestamp)
  ) {
    throw new Error('Agent metrics WebSocket returned an invalid result frame');
  }
  return value as unknown as AgentMetricsResult;
}

function validateAgentExecResult(value: unknown): AgentExecResult {
  if (!isPlainRecord(value) || value.event !== 'agent_exec_result') {
    throw new Error('Agent exec WebSocket returned an invalid result frame');
  }
  if (value.ok === false && ownKeysEqual(value, ['error', 'event', 'ok'])
    && typeof value.error === 'string' && value.error) {
    throw new Error(value.error);
  }
  if (
    value.ok !== true
    || !ownKeysEqual(value, ['event', 'exit_code', 'ok', 'stderr', 'stdout'])
    || !Number.isInteger(value.exit_code)
    || typeof value.stdout !== 'string'
    || typeof value.stderr !== 'string'
  ) {
    throw new Error('Agent exec WebSocket returned an invalid result frame');
  }
  return execResultFromDict(value);
}

function parseDeploymentSize(value: unknown): DeploymentSize | null {
  if (value == null) return null;
  if (value === 'atlas' || isAgentSlotSize(value)) return value;
  throw new Error('Agent requested_size must be one of: small, medium, large, atlas');
}

function rejectReservedSize(size: unknown, config?: Record<string, unknown> | null): void {
  if ([size, config?.size].some(value => typeof value === 'string' && value.trim().toLowerCase() === 'atlas')) {
    throw new Error("The 'atlas' size is reserved");
  }
}

function agentStateFromDict(data: AgentHydrationData): AgentStateFields {
  const launchConfig = isPlainRecord(data.launch_config) ? structuredClone(data.launch_config) : null;
  if (data.private === true && (data.runner != null || launchConfig?.executor != null)) {
    const id = data.runner?.runner_id;
    const executor = launchConfig?.executor;
    const validExecutor = executor === 'process' || (executor === 'docker' && data.kind === 'agent') ||
      (executor == null && !('kind' in data));
    if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id) || !validExecutor) {
      throw new Error('Invalid private Runner placement');
    }
  }
  if (launchConfig) {
    delete launchConfig.secrets;
  }
  return {
    id: data.id ?? '',
    userId: data.user_id ?? '',
    state: data.state ?? 'unknown',
    name: data.name ?? null,
    handle: data.handle ?? null,
    displayName: data.display_name ?? data.name ?? null,
    avatarUrl: data.avatar_url ?? null,
    avatarAudioUrl: data.avatar_audio_url ?? null,
    displayIdentity: data.display_identity ? structuredClone(data.display_identity) : null,
    runtime: data.runtime ?? null,
    hyperAcpVersion: data.hyper_acp_version ?? null,
    managed: data.managed ?? null,
    isLaunchable: data.is_launchable ?? data.managed !== false,
    gatewayId: data.gateway_id ?? null,
    relayKey: data.relay_key ?? null,
    cpu: data.cpu ?? 0,
    memory: data.memory ?? 0,
    requestedSize: parseDeploymentSize(data.requested_size),
    slotType: data.slot_type === 'atlas' ? 'atlas' : null,
    // Absent on an older Backend: only an explicit true is private.
    private: data.private === true,
    kind: placementKind(data),
    sessionImport: sessionImportPolicy('session_import' in data ? data.session_import : 'all'),
    hostname: data.hostname ?? null,
    tags: Array.isArray(data.tags) ? data.tags : [],
    jwtToken: data.jwt_token ?? null,
    jwtExpiresAt: parseDate(data.jwt_expires_at),
    startedAt: parseDate(data.started_at),
    stoppedAt: parseDate(data.stopped_at),
    archivedAt: parseDate(data.archived_at),
    // Independently nullable from archivedAt: SPEC has a new Agent with
    // neither, an ARCHIVED Agent with both, and a restored Agent with a
    // prefix but no archivedAt. Dropping it made that tri-state unreadable.
    archivePrefix: typeof data.archive_prefix === 'string' ? data.archive_prefix : null,
    deletedAt: parseDate(data.deleted_at),
    disconnectedAt: parseDate(data.disconnected_at),
    agentSlotId: typeof data.agent_slot_id === 'string' ? data.agent_slot_id : null,
    clusterId: data.cluster_id ?? null,
    runner: isPlainRecord(data.runner)
      ? {
          tags: Array.isArray(data.runner.tags) ? data.runner.tags.map(String) : [],
          runnerId: typeof data.runner.runner_id === 'string' ? data.runner.runner_id : null,
        }
      : null,
    launchEpoch: data.launch_epoch ?? 0,
    createdAt: parseDate(data.created_at),
    updatedAt: parseDate(data.updated_at),
    sinceSeconds: parseSinceSeconds(data.since_seconds),
    launchConfig,
    meta: agentMetaFromDict(data.meta),
    routes: data.routes ?? (
      isPlainRecord(launchConfig?.routes)
        ? launchConfig.routes as Record<string, AgentRouteConfig>
        : {}
    ),
    command: data.command ?? (
      Array.isArray(launchConfig?.command) ? launchConfig.command as string[] : []
    ),
    entrypoint: data.entrypoint ?? (
      Array.isArray(launchConfig?.entrypoint) ? launchConfig.entrypoint as string[] : []
    ),
    dryRun: Boolean(data.dry_run),
  };
}

function normalizeExecutor(executor: string | null | undefined): AgentExecutor | undefined {
  // undefined/null leaves the stored executor alone; the Backend treats
  // pre-existing runner rows without one as docker.
  if (executor === undefined || executor === null) return undefined;
  if (executor !== 'process' && executor !== 'docker' && executor !== 'vm') {
    throw new Error("executor must be 'process', 'docker' or 'vm'");
  }
  return executor;
}

function normalizeDockerOptions(docker: AgentDockerOptions | null | undefined): AgentDockerOptions | null | undefined {
  // undefined leaves stored runner docker options alone; null (or an empty
  // volumes list) clears them, because the Backend treats provided-but-empty
  // docker as absent on a replacement write.
  if (docker === undefined) return undefined;
  if (docker === null) return null;
  if (!isPlainRecord(docker)) throw new Error('docker accepts only a volumes list');
  const extra = Object.keys(docker).filter((key) => key !== 'volumes');
  if (extra.length > 0) throw new Error(`Unsupported docker settings: ${extra.sort().join(', ')}`);
  const volumes = docker.volumes ?? [];
  if (!Array.isArray(volumes) || volumes.some((volume) => typeof volume !== 'string')) {
    throw new Error('docker volumes must be a list of strings');
  }
  if (volumes.length > MAX_DOCKER_VOLUMES) {
    throw new Error(`docker volumes accept at most ${MAX_DOCKER_VOLUMES} entries`);
  }
  for (const volume of volumes) {
    const segments = volume.split(':');
    if (segments.length < 2 || segments.length > 3) {
      throw new Error(`docker volume must be source:target[:ro]: ${volume}`);
    }
    const [source, target] = segments;
    if (!source || !target || volume.includes('\0')) {
      throw new Error(`docker volume paths must be non-empty and NUL-free: ${volume}`);
    }
    if (!source.startsWith('/') || !target.startsWith('/')) {
      throw new Error(`docker volume source and target must be absolute: ${volume}`);
    }
    if (segments.length === 3 && segments[2] !== 'ro') {
      throw new Error(`docker volume mode must be ro or omitted: ${volume}`);
    }
  }
  if (volumes.length === 0) return null;
  return { volumes: [...volumes] };
}

export function buildAgentConfig(
  config: Record<string, any> = {},
  options: BuildAgentConfigOptions = {},
): { config: AgentLaunchConfig } {
  const preparedConfig = structuredClone(config);
  const nestedLaunchKeys = Object.keys(preparedConfig).filter((key) => LAUNCH_CONFIG_KEYS.has(key));
  if (nestedLaunchKeys.length) {
    throw new Error(`Launch settings must be top-level fields, not nested under config: ${nestedLaunchKeys.join(', ')}`);
  }
  const env = { ...(options.env ?? {}) } as Record<string, string>;
  const secrets = { ...(options.secrets ?? {}) } as Record<string, string>;
  const collidingKeys = Object.keys(env).filter((key) => Object.prototype.hasOwnProperty.call(secrets, key));
  if (collidingKeys.length > 0) {
    throw new Error(`Launch keys cannot appear in both env and secrets: ${collidingKeys.join(', ')}`);
  }

  const normalizeSyncOwner = (value: number | null | undefined, field: string): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (!Number.isSafeInteger(value) || value < 0 || value > 4_294_967_294) {
      throw new Error(`${field} must be an integer between 0 and 4294967294`);
    }
    return value;
  };
  const syncUid = normalizeSyncOwner(options.syncUid, 'syncUid');
  const syncGid = normalizeSyncOwner(options.syncGid, 'syncGid');

  let registryAuth: RegistryAuth | Record<string, never> = {};
  if (options.registryAuth !== undefined && options.registryAuth !== null) {
    const keys = Object.keys(options.registryAuth).sort();
    if (keys.length !== 2 || keys[0] !== 'password' || keys[1] !== 'username') {
      throw new Error('registryAuth requires exactly username and password');
    }
    const username = options.registryAuth.username.trim();
    if (!username) throw new Error('registryAuth username must be non-empty');
    if (!options.registryAuth.password) throw new Error('registryAuth password must be non-empty');
    registryAuth = { username, password: options.registryAuth.password };
  }

  const prepared: AgentLaunchConfig = {
    image: options.image ?? null,
    env,
    secrets,
    routes: routesConfigBody(options.routes),
    command: [...(options.command ?? [])],
    entrypoint: [...(options.entrypoint ?? [])],
    restart: options.restart ?? false,
    sync_root: options.syncRoot ?? null,
    sync_uid: syncUid ?? null,
    sync_gid: syncGid ?? null,
    registry_url: options.registryUrl ?? null,
    registry_auth: registryAuth,
    runtime_scopes: [...(options.runtimeScopes ?? DEFAULT_AGENT_RUNTIME_SCOPES)],
  };
  if (Object.keys(preparedConfig).length > 0) prepared.config = preparedConfig;
  if (options.cors !== undefined) prepared.cors = options.cors === null ? null : structuredClone(options.cors);
  if (options.syncInclude !== undefined) {
    if (options.syncInclude !== null && options.syncInclude.length === 0) {
      throw new Error('syncInclude must contain at least one path; omit it to sync all');
    }
    prepared.sync_include = options.syncInclude === null ? null : [...options.syncInclude];
  }
  if (options.syncInclude === undefined && options.syncExclude !== undefined) {
    if (options.syncExclude !== null && (options.syncExclude.includes('*') || options.syncExclude.includes('**'))) {
      throw new Error('syncExclude cannot exclude the entire sync root; omit it to sync all');
    }
    prepared.sync_exclude = options.syncExclude === null ? null : [...options.syncExclude];
  }
  const docker = normalizeDockerOptions(options.docker);
  const executor = normalizeExecutor(options.executor);
  if (executor === 'process' && docker != null) {
    throw new Error('docker launch options require the docker executor');
  }
  if (docker !== undefined) prepared.docker = docker;
  if (executor !== undefined) prepared.executor = executor;
  if (options.cwd !== undefined) prepared.cwd = options.cwd;
  return { config: prepared };
}

function buildAgentCreateConfig(
  config: Record<string, any>,
  options: BuildAgentConfigOptions,
): Record<string, any> {
  const complete = buildAgentConfig(config, options).config;
  const prepared: Record<string, any> = {};
  if (complete.config && Object.keys(complete.config).length > 0) prepared.config = complete.config;
  if (Object.keys(complete.env).length > 0) prepared.env = complete.env;
  if (Object.keys(complete.secrets).length > 0) prepared.secrets = complete.secrets;
  if (options.routes !== undefined && options.routes !== null) prepared.routes = complete.routes;
  if (options.command !== undefined && options.command !== null) prepared.command = complete.command;
  if (options.entrypoint !== undefined && options.entrypoint !== null) prepared.entrypoint = complete.entrypoint;
  if (options.image !== undefined && options.image !== null) prepared.image = complete.image;
  if (options.syncRoot !== undefined && options.syncRoot !== null) prepared.sync_root = complete.sync_root;
  if (Object.prototype.hasOwnProperty.call(complete, 'sync_include')) {
    prepared.sync_include = complete.sync_include;
  } else if (Object.prototype.hasOwnProperty.call(complete, 'sync_exclude')) {
    prepared.sync_exclude = complete.sync_exclude;
  }
  if (options.syncUid !== undefined && options.syncUid !== null) prepared.sync_uid = complete.sync_uid;
  if (options.syncGid !== undefined && options.syncGid !== null) prepared.sync_gid = complete.sync_gid;
  if (options.registryUrl !== undefined && options.registryUrl !== null) prepared.registry_url = complete.registry_url;
  if (options.registryAuth !== undefined && options.registryAuth !== null) prepared.registry_auth = complete.registry_auth;
  if (Object.prototype.hasOwnProperty.call(complete, 'cors') && complete.cors != null) {
    prepared.cors = complete.cors;
  }
  prepared.restart = complete.restart;
  if (options.runtimeScopes !== undefined && options.runtimeScopes !== null) prepared.runtime_scopes = complete.runtime_scopes;
  if (complete.docker) prepared.docker = complete.docker;
  if (complete.executor !== undefined) prepared.executor = complete.executor;
  if (complete.cwd !== undefined) prepared.cwd = complete.cwd;
  return prepared;
}

export async function startSlackOAuth(options: SlackOAuthStartOptions): Promise<SlackOAuthStartResult> {
  const relayBaseUrl = normalizeSlackRelayBaseUrl(options.relayBaseUrl);
  if (!relayBaseUrl) throw new Error('Slack relay base URL is required');
  if (!options.token) throw new Error('Slack OAuth requires an app token');
  const response = await fetch(`${relayBaseUrl}/slack/oauth/start`, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${options.token}`,
    },
  });
  if (!response.ok) {
    let detail = response.statusText || 'Slack OAuth start failed';
    try {
      const payload = await response.json() as { detail?: unknown };
      if (typeof payload.detail === 'string' && payload.detail) detail = payload.detail;
    } catch {
      // Keep the HTTP status text when the error body is not JSON.
    }
    throw new APIError(response.status, detail);
  }
  const payload = await response.json() as { authorize_url?: unknown; expires_at?: unknown };
  const authorizeUrl = typeof payload.authorize_url === 'string' ? payload.authorize_url : '';
  if (!authorizeUrl) throw new Error('Slack OAuth start did not return an authorization URL');
  return {
    authorizeUrl,
    expiresAt: typeof payload.expires_at === 'string' ? payload.expires_at : null,
  };
}

export async function getSlackInstallStatus(options: SlackInstallStatusOptions): Promise<SlackInstallStatus> {
  const relayBaseUrl = normalizeSlackRelayBaseUrl(options.relayBaseUrl);
  if (!relayBaseUrl) throw new Error('Slack relay base URL is required');
  if (!options.token) throw new Error('Slack install status requires an app token');
  const response = await fetch(`${relayBaseUrl}/slack/install`, {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${options.token}` },
  });
  if (!response.ok) {
    let detail = response.statusText || 'Slack install status failed';
    try {
      const payload = await response.json() as { detail?: unknown };
      if (typeof payload.detail === 'string' && payload.detail) detail = payload.detail;
    } catch {
      // Keep the HTTP status text when the error body is not JSON.
    }
    throw new APIError(response.status, detail);
  }
  const payload = await response.json() as Record<string, unknown>;
  return {
    connected: payload.connected === true,
    teamId: typeof payload.team_id === 'string' ? payload.team_id : null,
    teamName: typeof payload.team_name === 'string' ? payload.team_name : null,
    botUserId: typeof payload.bot_user_id === 'string' ? payload.bot_user_id : null,
    installerUserId: typeof payload.installer_user_id === 'string' ? payload.installer_user_id : null,
    updatedAt: typeof payload.updated_at === 'string' ? payload.updated_at : null,
  };
}

function slackRelayAuthorizedUrl(path: string, options: SlackDirectoryOptions): URL {
  const relayBaseUrl = normalizeSlackRelayBaseUrl(options.relayBaseUrl);
  if (!relayBaseUrl) throw new Error('Slack relay base URL is required');
  if (!options.token) throw new Error('Slack directory lookup requires an app token');
  const url = new URL(path, `${relayBaseUrl}/`);
  if (options.cursor) url.searchParams.set('cursor', options.cursor);
  if (typeof options.limit === 'number' && Number.isFinite(options.limit)) {
    url.searchParams.set('limit', String(Math.trunc(options.limit)));
  }
  return url;
}

export async function listSlackDirectoryConversations(
  options: SlackDirectoryConversationsOptions,
): Promise<SlackDirectoryConversationsResult> {
  const url = slackRelayAuthorizedUrl('/slack/directory/conversations', options);
  if (options.types) url.searchParams.set('types', options.types);
  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${options.token}` },
  });
  if (!response.ok) {
    let detail = response.statusText || 'Slack conversation lookup failed';
    try {
      const payload = await response.json() as { detail?: unknown };
      if (typeof payload.detail === 'string' && payload.detail) detail = payload.detail;
    } catch {
      // Keep the HTTP status text when the error body is not JSON.
    }
    throw new APIError(response.status, detail);
  }
  const payload = await response.json() as Record<string, unknown>;
  const conversations = Array.isArray(payload.conversations) ? payload.conversations : [];
  return {
    conversations: conversations
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).id === 'string'))
      .map((item) => ({
        id: item.id as string,
        name: typeof item.name === 'string' ? item.name : null,
        isChannel: typeof item.is_channel === 'boolean' ? item.is_channel : null,
        isGroup: typeof item.is_group === 'boolean' ? item.is_group : null,
        isIm: typeof item.is_im === 'boolean' ? item.is_im : null,
        isMpim: typeof item.is_mpim === 'boolean' ? item.is_mpim : null,
        isMember: typeof item.is_member === 'boolean' ? item.is_member : null,
        isPrivate: typeof item.is_private === 'boolean' ? item.is_private : null,
      })),
    nextCursor: typeof payload.next_cursor === 'string' ? payload.next_cursor : null,
  };
}

export async function listSlackDirectoryUsers(options: SlackDirectoryOptions): Promise<SlackDirectoryUsersResult> {
  const url = slackRelayAuthorizedUrl('/slack/directory/users', options);
  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${options.token}` },
  });
  if (!response.ok) {
    let detail = response.statusText || 'Slack user lookup failed';
    try {
      const payload = await response.json() as { detail?: unknown };
      if (typeof payload.detail === 'string' && payload.detail) detail = payload.detail;
    } catch {
      // Keep the HTTP status text when the error body is not JSON.
    }
    throw new APIError(response.status, detail);
  }
  const payload = await response.json() as Record<string, unknown>;
  const users = Array.isArray(payload.users) ? payload.users : [];
  return {
    users: users
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).id === 'string'))
      .map((item) => ({
        id: item.id as string,
        name: typeof item.name === 'string' ? item.name : null,
        realName: typeof item.real_name === 'string' ? item.real_name : null,
        teamId: typeof item.team_id === 'string' ? item.team_id : null,
        isBot: typeof item.is_bot === 'boolean' ? item.is_bot : null,
        deleted: typeof item.deleted === 'boolean' ? item.deleted : null,
      })),
    nextCursor: typeof payload.next_cursor === 'string' ? payload.next_cursor : null,
  };
}

export async function attachSlackRelayAgent(options: AttachSlackRelayAgentOptions): Promise<AttachSlackRelayAgentResult> {
  const relayBaseUrl = normalizeSlackRelayBaseUrl(options.relayBaseUrl);
  const agentId = options.agentId.trim();
  if (!relayBaseUrl) throw new Error('Slack relay base URL is required');
  if (!options.token) throw new Error('Slack relay attach requires an app token');
  if (!agentId) throw new Error('Slack relay attach requires an agent id');
  const response = await fetch(`${relayBaseUrl}/slack/agents/${encodeURIComponent(agentId)}/relay`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${options.token}` },
  });
  if (!response.ok) {
    let detail = response.statusText || 'Slack relay attach failed';
    try {
      const payload = await response.json() as { detail?: unknown };
      if (typeof payload.detail === 'string' && payload.detail) detail = payload.detail;
    } catch {
      // Keep the HTTP status text when the error body is not JSON.
    }
    throw new APIError(response.status, detail);
  }
  const payload = await response.json() as Record<string, unknown>;
  const agentIdValue = typeof payload.agent_id === 'string' ? payload.agent_id : '';
  const gatewayIdValue = typeof payload.gateway_id === 'string' ? payload.gateway_id : '';
  if (!agentIdValue || !gatewayIdValue) throw new Error('Slack relay attach response is missing agent identity');
  return {
    connected: payload.connected === true,
    agentId: agentIdValue,
    gatewayId: gatewayIdValue,
    restartRequired: payload.restart_required !== false,
    teamId: typeof payload.team_id === 'string' ? payload.team_id : null,
    teamName: typeof payload.team_name === 'string' ? payload.team_name : null,
    botUserId: typeof payload.bot_user_id === 'string' ? payload.bot_user_id : null,
  };
}

export function buildOpenClawDesktopRoute(options: OpenClawRouteOptions = {}): Record<string, AgentRouteConfig> {
  return {
    desktop: {
      port: options.desktopPort ?? 3000,
      auth: options.desktopAuth ?? true,
      prefix: options.desktopPrefix ?? 'desktop',
    },
  };
}

function envBool(value: unknown): string {
  return value ? '1' : '0';
}

function envNonNegativeInteger(name: string, value: unknown): string {
  const integer = Number(value);
  if (!Number.isInteger(integer) || integer < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return String(integer);
}

export function buildOpenClawMemoryIndexEnv(memoryIndex: OpenClawMemoryIndexOptions | null = null): Record<string, string> {
  if (!memoryIndex) return {};
  const env: Record<string, string> = { ...OPENCLAW_MEMORY_SEARCH_ENV_DEFAULTS };
  if (memoryIndex.enabled !== undefined && memoryIndex.enabled !== null) {
    env.OPENCLAW_MEMORY_SEARCH_ENABLED = envBool(memoryIndex.enabled);
  }
  if (memoryIndex.onSessionStart !== undefined && memoryIndex.onSessionStart !== null) {
    env.OPENCLAW_MEMORY_SEARCH_SYNC_ON_SESSION_START = envBool(memoryIndex.onSessionStart);
  }
  if (memoryIndex.onSearch !== undefined && memoryIndex.onSearch !== null) {
    env.OPENCLAW_MEMORY_SEARCH_SYNC_ON_SEARCH = envBool(memoryIndex.onSearch);
  }
  if (memoryIndex.watch !== undefined && memoryIndex.watch !== null) {
    env.OPENCLAW_MEMORY_SEARCH_SYNC_WATCH = envBool(memoryIndex.watch);
  }
  if (memoryIndex.watchDebounceMs !== undefined && memoryIndex.watchDebounceMs !== null) {
    env.OPENCLAW_MEMORY_SEARCH_SYNC_WATCH_DEBOUNCE_MS = envNonNegativeInteger(
      'watchDebounceMs',
      memoryIndex.watchDebounceMs,
    );
  }
  if (memoryIndex.intervalMinutes !== undefined && memoryIndex.intervalMinutes !== null) {
    env.OPENCLAW_MEMORY_SEARCH_SYNC_INTERVAL_MINUTES = envNonNegativeInteger(
      'intervalMinutes',
      memoryIndex.intervalMinutes,
    );
  }
  return env;
}

export function buildOpenClawCronEnv(enabled: boolean | null = null): Record<string, string> {
  return {
    ...OPENCLAW_CRON_ENV_DEFAULTS,
    ...(enabled !== null ? { OPENCLAW_CRON_ENABLED: envBool(enabled) } : {}),
  };
}

export function buildHermesCronEnv(enabled: boolean | null = null): Record<string, string> {
  return {
    ...HERMES_CRON_ENV_DEFAULTS,
    ...(enabled !== null ? { HERMES_CRON_ENABLED: envBool(enabled) } : {}),
  };
}

async function getFsPromises() {
  return import('node:fs/promises');
}

function bindAgent<T extends Agent>(agent: T, deployments: Deployments): T {
  agent._deployments = deployments;
  return agent;
}

export class Agent {
  public readonly id: string;
  public readonly userId: string;
  public readonly state: string;
  public readonly name: string | null;
  public readonly handle: string | null;
  public readonly displayName: string | null;
  public readonly avatarUrl: string | null;
  public readonly avatarAudioUrl: string | null;
  public readonly displayIdentity: Record<string, any> | null;
  public readonly runtime: string | null;
  public readonly hyperAcpVersion: number | null;
  public readonly managed: boolean | null;
  public readonly isLaunchable: boolean;
  public readonly gatewayId: string | null;
  public readonly relayKey: AgentRelayKey | null;
  public readonly cpu: number;
  public readonly memory: number;
  public readonly requestedSize: DeploymentSize | null;
  public readonly slotType: 'atlas' | null;
  /** Private sessions (087): the creation-only marker; false on an older Backend. */
  public readonly private: boolean;
  public readonly kind: 'host' | 'agent';
  public readonly sessionImport: SessionImportPolicy;
  public readonly hostname: string | null;
  public readonly tags: string[];
  public jwtToken: string | null;
  public jwtExpiresAt: Date | null;
  public readonly startedAt: Date | null;
  public readonly stoppedAt: Date | null;
  public readonly archivedAt: Date | null;
  public readonly archivePrefix: string | null;
  public readonly deletedAt: Date | null;
  public readonly disconnectedAt: Date | null;
  public readonly agentSlotId: string | null;
  public readonly clusterId: string | null;
  public readonly runner: { tags: string[]; runnerId: string | null } | null;
  public readonly launchEpoch: number;
  public readonly createdAt: Date | null;
  public readonly updatedAt: Date | null;
  public readonly sinceSeconds: number | null;
  public launchConfig: Record<string, any> | null;
  public readonly meta: AgentMeta | null;
  public routes: Record<string, AgentRouteConfig>;
  public command: string[];
  public entrypoint: string[];
  public readonly dryRun: boolean;
  _deployments: Deployments | null = null;

  constructor(fields: AgentStateFields) {
    this.id = fields.id;
    this.userId = fields.userId;
    this.state = fields.state;
    this.name = fields.name ?? null;
    this.handle = fields.handle ?? null;
    this.displayName = fields.displayName ?? this.name;
    this.avatarUrl = fields.avatarUrl ?? null;
    this.avatarAudioUrl = fields.avatarAudioUrl ?? null;
    this.displayIdentity = fields.displayIdentity ? structuredClone(fields.displayIdentity) : null;
    this.runtime = fields.runtime ?? null;
    this.hyperAcpVersion = fields.hyperAcpVersion ?? null;
    this.managed = fields.managed ?? null;
    this.isLaunchable = fields.isLaunchable ?? true;
    this.gatewayId = fields.gatewayId ?? null;
    this.relayKey = fields.relayKey ? structuredClone(fields.relayKey) : null;
    this.cpu = fields.cpu;
    this.memory = fields.memory;
    this.requestedSize = fields.requestedSize ?? null;
    this.slotType = fields.slotType ?? null;
    this.private = fields.private;
    this.kind = placementKind(fields);
    this.sessionImport = fields.sessionImport ?? 'all';
    this.hostname = fields.hostname ?? null;
    this.tags = [...(fields.tags ?? [])];
    this.jwtToken = fields.jwtToken ?? null;
    this.jwtExpiresAt = fields.jwtExpiresAt ?? null;
    this.startedAt = fields.startedAt ?? null;
    this.stoppedAt = fields.stoppedAt ?? null;
    this.archivedAt = fields.archivedAt ?? null;
    this.archivePrefix = fields.archivePrefix ?? null;
    this.deletedAt = fields.deletedAt ?? null;
    this.disconnectedAt = fields.disconnectedAt ?? null;
    this.agentSlotId = fields.agentSlotId ?? null;
    this.clusterId = fields.clusterId ?? null;
    this.runner = fields.runner ?? null;
    this.launchEpoch = fields.launchEpoch ?? 0;
    this.createdAt = fields.createdAt ?? null;
    this.updatedAt = fields.updatedAt ?? null;
    this.sinceSeconds = fields.sinceSeconds ?? null;
    this.launchConfig = fields.launchConfig ?? null;
    this.meta = fields.meta ? structuredClone(fields.meta) : null;
    this.routes = { ...fields.routes };
    this.command = [...fields.command];
    this.entrypoint = [...fields.entrypoint];
    this.dryRun = fields.dryRun;
  }

  static fromDict(data: AgentHydrationData): Agent {
    return new Agent(agentStateFromDict(data));
  }

  get publicUrl(): string | null {
    return this.hostname ? `https://${this.hostname}` : null;
  }

  protected routePrefix(routeName: string, defaultPrefix: string | null = null): string | null {
    const route = this.routes[routeName] ?? {};
    const prefix = route.prefix;
    if (typeof prefix === 'undefined' || prefix === null) {
      return defaultPrefix;
    }
    return String(prefix);
  }

  routeUrl(routeName: string, defaultPrefix: string | null = null): string | null {
    if (!this.hostname) return null;
    const prefix = this.routePrefix(routeName, defaultPrefix);
    if (prefix === null) return null;
    return prefix === '' ? `https://${this.hostname}` : `https://${prefix}-${this.hostname}`;
  }

  get desktopUrl(): string | null {
    return this.routeUrl('desktop', 'desktop');
  }

  get vncUrl(): string | null {
    return this.desktopUrl;
  }

  browserDesktopUrl(token: string, options: BrowserDesktopUrlOptions = {}): string | null {
    if (!this.desktopUrl) return null;
    return buildBrowserDesktopUrl(this.desktopUrl, token, options);
  }

  get shellUrl(): string | null {
    return this.routeUrl('shell');
  }

  get isRunning(): boolean {
    return this.state.toLowerCase() === 'running';
  }

  get isTransitioning(): boolean {
    return isAgentTransitionalState(this.state);
  }

  /** True when the agent is cold-restorable from its verified archive. */
  get isArchived(): boolean {
    return this.state.toUpperCase() === 'ARCHIVED';
  }

  /** True only for an explicitly included deletion tombstone. */
  get isDeleted(): boolean {
    return this.state.toUpperCase() === 'DELETED';
  }

  /** True for platform-hosted agents, regardless of runtime state. */
  get isHosted(): boolean {
    return isHostedAgent(this);
  }

  get hasDesktop(): boolean {
    return agentConfigHasDesktop({
      launchConfig: this.launchConfig,
      routes: this.routes,
    });
  }

  protected requireDeployments(): Deployments {
    if (!this._deployments) {
      throw new Error('Agent is not bound to a Deployments client');
    }
    return this._deployments;
  }

  /** Runtime auth flows for this agent's pod (coding runtimes only). */
  get auth(): RuntimeAuthClient {
    return new RuntimeAuthClient(this);
  }

  /**
   * Connect to this agent's ACP surface through the backend session proxy.
   *
   * Default (`options.transport` unset): dials `/ws/acp` — the client-facing
   * ACP session authority (sessions/README §14). The proxy owns the backend
   * session record `{session_id → legs}`, fans runtime frames out to every
   * attached session client, and answers `session/new` with the backend
   * session id (backend-keyed, not the pod-side ACP id). Create-or-attach
   * semantics key on `options.sessionId`:
   *
   * - omitted: the socket starts session-less; `newSession()` runs the
   *   proxy's `session/new`, minting the backend session.
   * - provided: the dial itself is session-less; AFTER the `initialize`
   * handshake the client resumes the session over the connected socket
   * (`session/resume` on v1), without replay. History uses the separate
   * platform sessions API. A refused resume rejects acpConnect with the
   * original error and closes its client; it never creates a replacement
   * session.
   *
   * `transport: 'direct'` dials the agent-keyed `/ws` bridge instead
   * (`?agent_id&token`), the pre-proxy path. Infra/debug only: the raw
   * `/ws` client lane serves the agent-owner class — the owner and
   * owner-bound keys, entitlement-filtered by the per-session grant
   * check — and combining it with `sessionId` throws (the bridge has no
   * session binding).
   *
   * The ACP `initialize` handshake offers protocol version 1 only
   * (see `client.negotiatedProtocolVersion`). The proxy authority is
   * v1-only and the client closes on any answered version other than 1.
   * The `cwd` default comes from the runtime's validated launch-directory
   * advertisement, never from the pod sync root or the caller's machine.
    *
    * Session MCP setup is not composed here: unspecified lists are sent as
    * `[]` and the Hyper-ACP host supplies the built-in entries.
    * Explicit `mcpServers` pass through verbatim, and resume
    * recovery (proxy transport) resolves only the original `cwd`.
    *
    * Auth: the dial carries the client API key on the `token` query param;
    * `options.token` overrides that credential.
    */
  async acpConnect(options: CodingAgentAcpConnectOptions = {}): Promise<CodingAgentAcpClient> {
    const deployments = this.requireDeployments();
    const transport = options.transport ?? 'proxy';
    if (transport === 'direct' && options.sessionId) {
      throw new Error(
        "acpConnect: sessionId is a proxy-transport option; the direct /ws bridge " +
        "has no session binding (drop sessionId or use the default 'proxy' transport)",
      );
    }
    const url = new URL(
      transport === 'direct'
        ? defaultHyperAcpWsUrl(deployments.agentApiBase)
        : defaultAcpProxyWsUrl(deployments.agentApiBase),
    );
    url.searchParams.set('agent_id', this.id);
    url.searchParams.set('token', options.token ?? deployments.agentApiKey);
    const client = await CodingAgentAcpClient.connect(
      { url: url.toString(), token: '' },
      { ...options,
        // Hyper-ACP supplies built-ins. Explicit caller lists pass through verbatim;
        // recovery below resolves the original cwd only.
        resolveSessionSetup: options.resolveSessionSetup ?? (transport === 'proxy'
          ? async (sessionId, room) => (await deployments.sessionSetup(sessionId, this.id, room)).setup
          : undefined),
        resolveDefaultCwd: options.resolveDefaultCwd ?? (async () => (await deployments.runtimePaths(this.id, { signal: options.signal })).cwd),
      },
    );
    if (options.sessionId) {
      try {
        await client.resumeSession(options.sessionId);
      } catch (error) {
        client.close();
        throw error;
      }
    }
    return client;
  }

  private acpPoolValue: CodingAgentAcpPool | null = null;

  /**
   * Lazily created connection pool for this agent's ACP surface. Two
   * clients dialed to the same agent share one pod-side stdio session, so all
   * ACP consumers (chat panes, session sweeps, turn drivers) must ride ONE
   * pooled connection via leases instead of dialing their own — the bridge
   * rejects a duplicate runtime attach. The pool closes the connection when
   * the last lease releases, so a lease taken by a long-lived consumer (a
   * turn driver) outlives callers that unmount (a chat pane) and vice versa.
   *
   * Under the default proxy transport the pooled connection dials session-less:
   * prompting a session id the proxy has never seen (a stored id whose
   * runtime was evicted backend-side) fails with an unknown-session error.
   * Prompt against ids created through this proxy, or attach first with a
   * dedicated `acpConnect({ sessionId })`.
   */
  get acpPool(): CodingAgentAcpPool {
    if (this.acpPoolValue === null) {
      this.acpPoolValue = new CodingAgentAcpPool({ connect: (_key, options) => this.acpConnect(options) });
    }
    return this.acpPoolValue;
  }

  /**
   * Acquire a lease on this agent's pooled ACP connection and return a ready
   * per-session {@link AcpTurnDriver} bound to it. `options.sessionId` is the
   * pinned ACP session id (the id the app persists, e.g. under
   * `localStorage["acp-session:<agentId>"]`); drivers are cheap — one per
   * session, all sharing the same lease-held connection. The driver holds
   * its lease until
   * `driver.close()`; the pooled connection stays up for other leaseholders.
   */
  async acpTurnDriver(options: AcpTurnDriverOptions): Promise<AcpTurnDriver> {
    const lease = await this.acpPool.acquire(this.id);
    try {
      return new AcpTurnDriver(lease, options);
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  routeRequiresAuth(routeName: string, defaultValue = true): boolean {
    const route = this.routes[routeName];
    if (!route || typeof route.auth === 'undefined') {
      return defaultValue;
    }
    return Boolean(route.auth);
  }

  async refreshToken(): Promise<AgentTokenResponse> {
    const data = await this.requireDeployments().refreshToken(this.id);
    this.jwtToken = data.token ?? null;
    this.jwtExpiresAt = parseDate(data.expires_at);
    return data;
  }

  async waitRunning(timeoutMs = 300_000, pollIntervalMs = 5_000): Promise<Agent> {
    return this.requireDeployments().waitRunning(
      this.id,
      timeoutMs,
      pollIntervalMs,
      this.launchEpoch > 0 ? this.launchEpoch : undefined,
    );
  }

  /** Agent wrapper of {@link Deployments.waitRunningSettled}; same settle-delay and epoch rules. */
  async waitRunningSettled(timeoutMs = 300_000, settleDelayMs: number | undefined = undefined): Promise<Agent> {
    return this.requireDeployments().waitRunningSettled(
      this.id,
      timeoutMs,
      settleDelayMs,
      5_000,
      this.launchEpoch > 0 ? this.launchEpoch : undefined,
    );
  }

  async update(options: UpdateAgentOptions): Promise<Agent> {
    return this.requireDeployments().update(this.id, options);
  }

  async resetRuntimeDefaults(options: ResetRuntimeDefaultsOptions): Promise<ResetRuntimeDefaultsResult> {
    return this.requireDeployments().resetRuntimeDefaults(this.id, options);
  }

  async resize(options: Pick<UpdateAgentOptions, 'size'>): Promise<Agent> {
    return this.requireDeployments().resize(this.id, options);
  }

  /** Accept background archival and return its transitional Agent projection. */
  async archive(options?: LifecycleActionOptions): Promise<Agent> {
    return this.requireDeployments().archive(this.id, options);
  }

  async env(): Promise<Record<string, string>> {
    const response = await this.requireDeployments().env(this.id);
    if (response.launch_epoch < this.launchEpoch) {
      throw new Error('agent env belongs to an older launch epoch');
    }
    return response.env;
  }

  async setEnv(key: string, value: string): Promise<AgentEnvMutationResponse> {
    return this.requireDeployments().setEnv(this.id, key, value);
  }

  async deleteEnv(key: string): Promise<AgentEnvMutationResponse> {
    return this.requireDeployments().deleteEnv(this.id, key);
  }

  async secretNames(): Promise<string[]> {
    const response = await this.requireDeployments().secretNames(this.id);
    if (response.launch_epoch < this.launchEpoch) {
      throw new Error('agent Secret names belong to an older launch epoch');
    }
    return response.names;
  }

  async secret(key: string): Promise<string> {
    const response = await this.requireDeployments().secret(this.id, key);
    if (response.launch_epoch < this.launchEpoch) {
      throw new Error('agent Secret belongs to an older launch epoch');
    }
    return response.value;
  }

  async setSecret(key: string, value: string): Promise<AgentSecretMutationResponse> {
    return this.requireDeployments().setSecret(this.id, key, value);
  }

  async deleteSecret(key: string): Promise<AgentSecretMutationResponse> {
    return this.requireDeployments().deleteSecret(this.id, key);
  }

  async exec(command: string[], options: AgentExecOptions = {}): Promise<AgentExecResult> {
    return this.requireDeployments().exec(this, command, options);
  }

  /** Reef-backed files scoped to this agent's configured sync root. */
  get files(): AgentFiles {
    return new AgentFiles(this, this.requireDeployments());
  }

  async filesList(path: string = ''): Promise<AgentFileEntry[]> {
    return this.files.list(path);
  }

  async fileReadBytes(path: string, options?: AgentFileReadOptions): Promise<Uint8Array> {
    return this.files.readBytes(path, options);
  }

  async fileReadBytesWithMetadata(
    path: string,
    options?: AgentFileReadOptions,
  ): Promise<AgentFileReadBytesResult> {
    return this.files.readBytesWithMetadata(path, options);
  }

  async fileRead(path: string, options?: AgentFileReadOptions): Promise<string> {
    return this.files.read(path, options);
  }

  async fileWriteBytes(path: string, content: Uint8Array | ArrayBuffer | string): Promise<Record<string, any>> {
    return this.files.writeBytes(path, content);
  }

  async fileWrite(path: string, content: string): Promise<Record<string, any>> {
    return this.files.write(path, content);
  }

  async fileDelete(path: string, options: { recursive?: boolean } = {}): Promise<Record<string, any>> {
    return this.files.delete(path, options);
  }

  async cpTo(localPath: string, remotePath: string): Promise<Record<string, any>> {
    return this.requireDeployments().cpTo(this, localPath, remotePath);
  }

  async cpFrom(remotePath: string, localPath: string): Promise<string> {
    return this.requireDeployments().cpFrom(this, remotePath, localPath);
  }

  async shellConnect(shell?: string, options?: AgentShellConnectOptions): Promise<WebSocket> {
    return this.requireDeployments().shellConnect(this.id, shell, options);
  }
}

type RuntimeAuthConfig = {
  agentCommand: string[];
  statusCommand: string[] | null;
  logoutCommand: string[] | null;
  nativeMethods: RuntimeAuthMethod[];
};

// Runtime auth surfaces are launch-shape data per runtime label, not class
// behavior. openclaw/hermes-agent pods have no in-pod login flow and carry
// no table entry.
const RUNTIME_AUTH_CONFIG: Record<CodingAgentRuntime, RuntimeAuthConfig> = {
  'buzz-agent': {
    agentCommand: ['buzz-agent'],
    statusCommand: null,
    logoutCommand: null,
    nativeMethods: [],
  },
  opencode: {
    agentCommand: ['opencode', 'acp'],
    statusCommand: ['opencode', 'auth', 'list'],
    logoutCommand: ['opencode', 'auth', 'logout'],
    nativeMethods: [],
  },
  codex: {
    agentCommand: ['codex'],
    statusCommand: ['codex', 'login', 'status'],
    logoutCommand: ['codex', 'logout'],
    nativeMethods: [{
      id: 'device',
      kind: 'native',
      command: ['codex', 'login', '--device-auth'],
      metadata: {},
    }],
  },
  'claude-code': {
    agentCommand: ['claude'],
    statusCommand: ['claude', 'auth', 'status', '--json'],
    logoutCommand: ['claude', 'auth', 'logout'],
    nativeMethods: [
      { id: 'claude-ai', kind: 'native', command: ['claude', 'auth', 'login', '--claudeai'], metadata: {} },
      { id: 'console', kind: 'native', command: ['claude', 'auth', 'login', '--console'], metadata: {} },
      { id: 'sso', kind: 'native', command: ['claude', 'auth', 'login', '--sso'], metadata: {} },
    ],
  },
  goose: {
    agentCommand: ['goose', 'acp'],
    statusCommand: null,
    logoutCommand: null,
    nativeMethods: [],
  },
  'kimi-code': {
    agentCommand: ['kimi', 'acp'],
    statusCommand: null,
    logoutCommand: null,
    nativeMethods: [],
  },
  pi: {
    agentCommand: ['pi-acp'],
    statusCommand: null,
    logoutCommand: null,
    nativeMethods: [],
  },
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function commandString(command: string[]): string {
  return command.map(shellQuote).join(' ');
}

// Terminal control-sequence matching intentionally includes ESC and BEL.
/* eslint-disable no-control-regex */
const TERMINAL_ESCAPE_PATTERN = new RegExp(
  '\\x1B(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\x07]*(?:\\x07|\\x1B\\\\))',
  'g',
);
/* eslint-enable no-control-regex */

function stripTerminalCodes(value: string): string {
  return value.replace(TERMINAL_ESCAPE_PATTERN, '').replace(/\r/g, '');
}

async function websocketMessageText(data: unknown): Promise<string> {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return decodeUtf8(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) return decodeUtf8(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.text();
  return String(data ?? '');
}

export class RuntimeLoginSession {
  public output = '';
  public verificationUrl: string | null = null;
  public userCode: string | null = null;
  public interactiveRequired = false;
  private rawOutput = '';
  private exitCode: number | null = null;
  private readonly marker: string;
  private readonly completion: Promise<void>;
  private readonly ready: Promise<void>;
  private complete!: () => void;
  private markReady!: () => void;

  private constructor(
    private readonly authClient: RuntimeAuthClient,
    public readonly socket: WebSocket,
    command: string[],
    private readonly requiresDeviceChallenge: boolean,
  ) {
    this.marker = `__HYPERCLI_AUTH_EXIT_${randomHexToken(12)}__=`;
    this.completion = new Promise((resolve) => { this.complete = resolve; });
    this.ready = new Promise((resolve) => { this.markReady = resolve; });
    socket.onmessage = (event) => {
      void websocketMessageText(event.data).then((chunk) => this.consume(chunk));
    };
    socket.onclose = () => {
      this.markReady();
      this.complete();
    };
    socket.send(`${commandString(command)}; _hypercli_auth_rc=$?; printf '\\n${this.marker}%s\\n' "$_hypercli_auth_rc"\n`);
  }

  static async start(
    authClient: RuntimeAuthClient,
    command: string[],
    challengeTimeoutMs = 45_000,
    requiresDeviceChallenge = false,
  ): Promise<RuntimeLoginSession> {
    const socket = await authClient.agent.shellConnect();
    const session = new RuntimeLoginSession(authClient, socket, command, requiresDeviceChallenge);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        session.ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out waiting for runtime login instructions')), challengeTimeoutMs);
        }),
      ]);
      return session;
    } catch (error) {
      session.cancel();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private consume(chunk: string): void {
    this.rawOutput += chunk;
    this.output = stripTerminalCodes(this.rawOutput);
    const markerIndex = this.output.lastIndexOf(this.marker);
    if (markerIndex >= 0) {
      const match = this.output.slice(markerIndex + this.marker.length).match(/^(-?\d+)/);
      if (match) {
        this.exitCode = Number(match[1]);
        this.markReady();
        this.complete();
      }
    }
    this.verificationUrl ??= this.output.match(/https?:\/\/[^\s"'<>]+(?=[\s"'<>])/)?.[0] ?? null;
    this.userCode ??= this.output.match(/\b(?:user|device|verification|one[- ]time)\s+code\b\s*(?:is|:)?\s*(?:\([^\r\n)]*\)\s*)*((?!authorization\b)[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?)(?=[\s.,;:)\]])/i)?.[1] ?? null;
    this.interactiveRequired ||= /\b(select|choose)\b.*\b(provider|login method)\b/i.test(this.output);
    const challengeReady = this.requiresDeviceChallenge
      ? Boolean(this.verificationUrl && this.userCode)
      : Boolean(this.verificationUrl || this.userCode);
    if (challengeReady || this.interactiveRequired) this.markReady();
  }

  send(text: string): void {
    this.socket.send(text.endsWith('\n') ? text : `${text}\n`);
  }

  async wait(timeoutMs = 600_000): Promise<RuntimeAuthStatus> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.completion,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Runtime authentication timed out')), timeoutMs);
        }),
      ]);
    } catch (error) {
      this.cancel();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (this.exitCode !== null && this.exitCode !== 0) {
      throw new Error(`Runtime authentication failed (${this.exitCode}): ${this.output.trim()}`);
    }
    return this.authClient.status();
  }

  cancel(): void {
    // The SDK supports Node runtimes where the socket is supplied by `ws` and
    // no global WebSocket constructor exists. OPEN is the protocol state 1.
    if (this.socket.readyState === 1) this.socket.send('\x03');
    this.socket.close();
  }
}

export class RuntimeAuthClient {
  private readonly config: RuntimeAuthConfig;

  constructor(public readonly agent: Agent) {
    const config = RUNTIME_AUTH_CONFIG[agent.runtime as CodingAgentRuntime];
    if (!config) {
      throw new Error(`Runtime authentication is not available for runtime '${agent.runtime ?? 'generic'}'`);
    }
    this.config = config;
  }

  async methods(): Promise<RuntimeAuthMethod[]> {
    const discovered: RuntimeAuthMethod[] = [];
    if (this.agent.runtime === 'opencode' && discovered.length === 0) {
      discovered.push({
        id: 'provider',
        kind: 'native',
        command: ['opencode', 'auth', 'login'],
        metadata: {},
      });
    }
    const seen = new Set(discovered.map((method) => method.id));
    for (const method of this.config.nativeMethods) {
      if (!seen.has(method.id)) discovered.push({ ...method, command: [...method.command], metadata: { ...method.metadata } });
    }
    return discovered;
  }

  async status(): Promise<RuntimeAuthStatus> {
    if (!this.config.statusCommand) {
      throw new Error(`Runtime authentication status is unsupported for '${this.agent.runtime}'; use the runtime's native authentication interface`);
    }
    const result = await this.agent.exec([...this.config.statusCommand]);
    const output = stripTerminalCodes([result.stdout, result.stderr].filter(Boolean).join('\n')).trim();
    const detail: Record<string, unknown> = { exitCode: result.exitCode, output };
    if (this.agent.runtime === 'claude-code') {
      try {
        const payload = JSON.parse(stripTerminalCodes(result.stdout)) as Record<string, unknown>;
        Object.assign(detail, payload);
        const loginMethod = payload.loginMethod ?? payload.authMethod;
        return {
          authenticated: payload.loggedIn === true || payload.authenticated === true ||
            (typeof loginMethod === 'string' && loginMethod.toLowerCase() !== 'none'),
          provider: typeof (payload.subscriptionType ?? payload.provider ?? payload.apiProvider) === 'string'
            ? String(payload.subscriptionType ?? payload.provider ?? payload.apiProvider) : null,
          account: typeof payload.email === 'string' ? payload.email : null,
          method: typeof loginMethod === 'string' ? loginMethod : null,
          detail,
        };
      } catch {
        // Fall through to the generic status parser.
      }
    }
    const negative = /\b(not logged|not authenticated|unauthenticated|no credentials|0 credentials)\b/i.test(output);
    return { authenticated: result.exitCode === 0 && !negative, detail };
  }

  async login(options: RuntimeAuthLoginOptions = {}): Promise<RuntimeLoginSession> {
    const methods = await this.methods();
    const method = options.method
      ? methods.find((candidate) => candidate.id === options.method)
      : methods.find((candidate) => candidate.command.length > 0) ?? methods[0];
    if (!method) {
      throw new Error(options.method
        ? `Unknown authentication method: ${options.method}`
        : 'No authentication methods are available');
    }
    let command = [...method.command];
    if (!command.length) {
      throw new Error(`Authentication method '${method.id}' has no native login command`);
    }
    if (this.agent.runtime === 'opencode') {
      if (options.provider) command.push('--provider', options.provider);
      if (options.providerMethod) command.push('--method', options.providerMethod);
    }
    if (this.agent.runtime === 'claude-code' && options.email) command.push('--email', options.email);
    const requiresDeviceChallenge = method.kind === 'device'
      || method.id === 'device'
      || command.some((part) => part.toLowerCase().includes('device-auth'));
    return RuntimeLoginSession.start(
      this,
      command,
      options.challengeTimeoutMs,
      requiresDeviceChallenge,
    );
  }

  async logout(provider?: string): Promise<RuntimeAuthStatus> {
    if (this.config.logoutCommand === null) {
      const reason = this.agent.runtime === 'goose'
        ? 'uses its injected deployment credential'
        : 'does not expose a noninteractive logout command';
      throw new Error(`${this.agent.runtime} ${reason} and cannot log out`);
    }
    const command = [...this.config.logoutCommand];
    if (this.agent.runtime === 'opencode' && provider) command.push(provider);
    const result = await this.agent.exec(command);
    if (result.exitCode !== 0) {
      throw new Error(`Runtime logout failed (${result.exitCode}): ${stripTerminalCodes(result.stderr || result.stdout).trim()}`);
    }
    return this.status();
  }
}

/**
 * One canonical ACP launch path; per-family differences are data. `generic`
 * is absent by design — it launches raw through {@link Deployments.create}.
 */
interface AcpRuntimeRow {
  syncRoot: string;
  syncUid: number;
  syncGid: number;
  /**
   * Bare agent-runtime command + args (PATH-resolved on the runner host),
   * corresponding to the image's HYPER_ACP_AGENT_COMMAND/AGENT_ARGS env
   * pair. Runner-verbatim-spawn contract: the process executor spawns
   * launch_config.command unchanged, so the SDK builds the full hyper-acp
   * argv from this at create time (see createAcpAgentDeployment); container
   * launches never read it — their image ENV already selects the child.
   */
  agentCommand: readonly string[];

  /** Cron env builder for this family, driven by options.cronEnabled. */
  cronEnv?: (enabled: boolean | null) => Record<string, string>;
  /** Default sync_exclude when the caller passes neither sync policy key. */
  syncExclude?: readonly string[];
  /** Coding-harness runtimes: BUZZ key promotion, buzz launch, default command. */
  codingHarness?: boolean;
  /** Strip the generic `config` bag from the create payload (openclaw family). */
  stripConfigBag?: boolean;
  /** Control-UI wildcard origin + trusted-proxies env (openclaw family). */
  openclawControlUi?: boolean;
  /** Memory-index env knobs (openclaw family). */
  openclawMemoryIndex?: boolean;
}
const OPENCLAW_ACP_ROW: AcpRuntimeRow = {
  syncRoot: DEFAULT_OPENCLAW_SYNC_ROOT,
  syncUid: 1000,
  syncGid: 1000,
  // Mirrors the openclaw image ENV (`openclaw` resolves via PATH on the
  // runner host; the image pins it in ENV for the container instead).
  agentCommand: ['openclaw', 'acp'],
  cronEnv: buildOpenClawCronEnv,
  syncExclude: DEFAULT_OPENCLAW_SYNC_EXCLUDE,
  stripConfigBag: true,
  openclawControlUi: true,
  openclawMemoryIndex: true,
  // openclaw.json reseeds on boot; the openclaw.sqlite trio clears
  // device_pairing_paired/device_auth_tokens/device_pairing_pending rows so a
  // stale scope-capped pairing (operator.pairing-only → FORBIDDEN on
  // operator.read/write) can never survive a runtime reset — the in-pod ACP
  // client re-pairs on loopback with silent auto-approve (operator.admin).
  // The sqlite holds only disposable metadata (audit/diagnostic events,
  // boot-reseeded cron, config tables); chat history lives in the agent db.
  // (Legacy per-device pairing records were inert and are gone with the
  // reset-time client-side deletes.)
};
const ACP_RUNTIME_TABLE: Record<Exclude<ManagedAgentRuntime, 'generic'>, AcpRuntimeRow> = {
  openclaw_acp: OPENCLAW_ACP_ROW,
  hermes_acp: {
    syncRoot: DEFAULT_HERMES_AGENT_SYNC_ROOT,
    syncUid: DEFAULT_HERMES_AGENT_SYNC_UID,
    syncGid: DEFAULT_HERMES_AGENT_SYNC_GID,
    // The hermes image ENV pins the venv absolute path; on the runner host
    // the hermes-acp binary resolves via PATH instead.
    agentCommand: ['hermes-acp'],
    cronEnv: buildHermesCronEnv,
    syncExclude: DEFAULT_HERMES_AGENT_SYNC_EXCLUDE,
  },
  'buzz-agent': {
    syncRoot: DEFAULT_CODING_AGENT_SYNC_ROOT,
    syncUid: 1000,
    syncGid: 1000,
    // Coding harnesses share their agent command with the runtime-auth table.
    agentCommand: RUNTIME_AUTH_CONFIG['buzz-agent'].agentCommand,
    codingHarness: true,
  },
  opencode: {
    syncRoot: DEFAULT_CODING_AGENT_SYNC_ROOT,
    syncUid: 1000,
    syncGid: 1000,
    agentCommand: RUNTIME_AUTH_CONFIG.opencode.agentCommand,
    codingHarness: true,
  },
  codex: {
    syncRoot: DEFAULT_CODING_AGENT_SYNC_ROOT,
    syncUid: 1000,
    syncGid: 1000,
    agentCommand: RUNTIME_AUTH_CONFIG.codex.agentCommand,
    codingHarness: true,
  },
  'claude-code': {
    syncRoot: DEFAULT_CODING_AGENT_SYNC_ROOT,
    syncUid: 1000,
    syncGid: 1000,
    agentCommand: RUNTIME_AUTH_CONFIG['claude-code'].agentCommand,
    codingHarness: true,
  },
  goose: {
    syncRoot: DEFAULT_CODING_AGENT_SYNC_ROOT,
    syncUid: 1000,
    syncGid: 1000,
    agentCommand: RUNTIME_AUTH_CONFIG.goose.agentCommand,
    codingHarness: true,
  },
  'kimi-code': {
    syncRoot: DEFAULT_CODING_AGENT_SYNC_ROOT,
    syncUid: 1000,
    syncGid: 1000,
    agentCommand: RUNTIME_AUTH_CONFIG['kimi-code'].agentCommand,
    codingHarness: true,
  },
  pi: {
    syncRoot: DEFAULT_CODING_AGENT_SYNC_ROOT,
    syncUid: 1000,
    syncGid: 1000,
    agentCommand: RUNTIME_AUTH_CONFIG.pi.agentCommand,
    codingHarness: true,
  },
};

export class Deployments {
  private readonly apiKey: string;
  private readonly apiBase: string;
  private readonly agentsWsUrl: string;
  private readonly sessionReads: SessionsAPI;
  private readonly agentHttp: Pick<HTTPClient, 'get' | 'getStream' | 'post' | 'postRaw' | 'put' | 'patch' | 'delete'>;

  constructor(
    http: HTTPClient,
    agentApiKey?: string,
    agentApiBase?: string,
    agentsWsUrl?: string,
    requestTimeout?: number,
    sessions?: SessionsAPI,
  ) {
    this.apiKey = agentApiKey || (http as any).apiKey;
    this.apiBase = resolveAgentsApiBase(agentApiBase || getAgentsApiBaseUrl(), true);
    this.agentsWsUrl = agentsWsUrl || defaultAgentsWsUrl(this.apiBase);
    const agentTimeout = requestTimeout ?? (http instanceof HTTPClient ? (http as any).timeout : undefined);
    this.agentHttp = http instanceof HTTPClient ? new HTTPClient(this.apiBase, this.apiKey, agentTimeout) : http;
    this.sessionReads = sessions ?? new SessionsAPI(this.agentHttp, this.agentsWsUrl);
  }

  get agentApiKey(): string {
    return this.apiKey;
  }

  get agentApiBase(): string {
    return this.apiBase;
  }

  /** Stored setup scoped to the authenticated platform session and agent leg. */
  sessionSetup(sessionId: string, agentId: string, room = false) {
    return this.sessionReads.getSetup(sessionId, agentId, room);
  }

  /** Authoritative runtime-host launch directory, resolved by the platform. */
  runtimePaths(agentId: string, requestOptions: RequestOverrides = {}): Promise<{ cwd: string }> {
    return this.agentHttp.get(`/deployments/${encodeURIComponent(agentId)}/runtime-paths`, undefined, requestOptions);
  }

  private hydrateAgent(data: AgentHydrationData): Agent {
    // One flat Agent for every runtime; the peer determines ACP availability.
    return bindAgent(Agent.fromDict(data), this);
  }

  private async getById(agentId: string, requestOptions: RequestOverrides = {}): Promise<Agent> {
    const path = `${DEPLOYMENTS_API_PREFIX}/${agentId}`;
    const data = Object.keys(requestOptions).length === 0
      ? await this.agentHttp.get<AgentHydrationData>(path)
      : await this.agentHttp.get<AgentHydrationData>(path, undefined, requestOptions);
    return this.hydrateAgent(data);
  }

  async resolveAgent(agentIdOrName: string, requestOptions: RequestOverrides = {}): Promise<Agent> {
    const raw = String(agentIdOrName || '').trim();
    if (!raw) {
      throw new Error('agentIdOrName is required');
    }
    if (isUuidRef(raw)) {
      return this.getById(raw, requestOptions);
    }
    return this.getById(await this.matchAgentId(raw, requestOptions), requestOptions);
  }

  private async matchAgentId(raw: string, requestOptions: RequestOverrides = {}): Promise<string> {
    const matches: Agent[] = [];
    for (const agent of await this.list(requestOptions)) {
      const values = [agent.id, agent.name, agent.handle, agent.hostname];
      if (values.some((value) => String(value || '') === raw)) {
        matches.push(agent);
        continue;
      }
      if (values.some((value) => String(value || '').startsWith(raw))) {
        matches.push(agent);
      }
    }

    if (matches.length === 0) {
      throw new Error(`Agent not found: ${raw}`);
    }
    if (matches.length > 1) {
      throw new Error(`Agent reference is ambiguous: ${raw} (${matches.slice(0, 5).map((agent) => agent.id).join(', ')})`);
    }
    return matches[0].id;
  }

  private async resolveResetAgentId(agentIdOrName: string): Promise<string> {
    const raw = String(agentIdOrName || '').trim();
    if (!raw || isSelfAgentRef(raw) || isDirectAgentIdRef(raw)) return this.resolveAgentId(raw);

    const id = await this.matchAgentId(raw);
    if (typeof id !== 'string' || !id.trim()) throw new Error('Missing deployment identity');
    const agent = await this.getById(id);
    if (typeof agent.id !== 'string' || agent.id.toLowerCase() !== id.toLowerCase()) {
      throw new Error('Deployment identity did not match');
    }
    return id;
  }

  async resolveAgentId(
    agentIdOrName: string,
    requestOptions: RequestOverrides = {},
  ): Promise<string> {
    const raw = String(agentIdOrName || '').trim();
    if (!raw) {
      throw new Error('agentIdOrName is required');
    }
    if (isSelfAgentRef(raw)) {
      // An Agent introspects itself; it does not start, stop, or edit its own
      // routes. Status is the only self operation, and it is served directly
      // by GET /deployments/self -- nothing resolves a self reference to an id
      // any more.
      throw new Error('self is only supported for status');
    }
    if (isDirectAgentIdRef(raw)) {
      return raw;
    }
    return (await this.resolveAgent(raw, requestOptions)).id;
  }

  private async routesTarget(agentIdOrName: string): Promise<string> {
    const raw = String(agentIdOrName || '').trim();
    if (isSelfAgentRef(raw)) {
      return 'self';
    }
    return this.resolveAgentId(raw);
  }

  private async agentIdFor(target: Agent | string): Promise<string> {
    return typeof target === 'string' ? this.resolveAgentId(target) : target.id;
  }

  private async fetchRaw(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers ?? {});
    headers.set('Authorization', `Bearer ${this.apiKey}`);
    const contentType = headers.get('Content-Type');
    const body =
      init.body && contentType?.includes('application/json') && typeof init.body !== 'string'
        ? JSON.stringify(init.body)
        : init.body;
    const response = await fetch(`${this.apiBase}${path}`, {
      ...init,
      headers,
      body,
    });
    if (!response.ok) {
      let detail = response.statusText;
      try {
        const payload = await response.clone().json() as Record<string, unknown>;
        detail = typeof payload.detail === 'string' ? payload.detail : response.statusText;
      } catch {
        const text = await response.text();
        detail = text || response.statusText;
      }
      throw new APIError(response.status, detail);
    }
    return response;
  }

  private async fileAccess(agentId: string, signal?: AbortSignal): Promise<AgentFileAccess> {
    const payload = await this.agentHttp.post<AgentFileTokenResponse | { transport: 'runner'; executor: AgentExecutor | null; max_bytes: number; chunk_bytes: number }>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/files/token`,
      undefined,
      { redirect: 'error', ...(signal ? { signal } : {}) },
    );
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Backend returned an invalid Agent file token response');
    }
    const fields = 'transport' in payload ? ['transport', 'executor', 'max_bytes', 'chunk_bytes'] : ['url', 'token', 'expires_at'];
    if (Object.keys(payload).length !== fields.length || fields.some((key) => !(key in payload))) {
      throw new Error('Backend returned an invalid Agent file token response');
    }
    if ('transport' in payload) {
      // Executor is informational and null until observed; the file operation determines availability.
      if (payload.transport !== 'runner' || (payload.executor !== null && payload.executor !== 'process' && payload.executor !== 'docker' && payload.executor !== 'vm') || !Number.isSafeInteger(payload.max_bytes) || payload.max_bytes <= 0) {
        throw new Error('Backend returned an invalid runner file transport');
      }
      const chunkBytes = payload.chunk_bytes;
      if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes > payload.max_bytes) {
        throw new Error('Backend returned an invalid runner chunk size');
      }
      return { transport: 'runner', maxBytes: Math.min(payload.max_bytes, RUNNER_FILE_MAX_BYTES), chunkBytes };
    }
    const token = typeof payload?.token === 'string' ? payload.token.trim() : '';
    const expiresAt = typeof payload?.expires_at === 'string' ? payload.expires_at.trim() : '';
    let url: URL;
    try {
      url = new URL(typeof payload?.url === 'string' ? payload.url : '');
    } catch {
      throw new Error('Backend returned an invalid Agent file token response');
    }
    if (
      url.protocol !== 'https:' ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/_reef' ||
      !token ||
      !expiresAt
    ) {
      throw new Error('Backend returned an invalid Agent file token response');
    }
    return { url: url.toString().replace(/\/+$/, ''), token };
  }

  private async fetchReef(
    access: ReefFileAccess,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers ?? {});
    headers.set('Authorization', `Bearer ${access.token}`);
    const response = await fetch(`${access.url}${path}`, {
      ...init,
      headers,
      redirect: 'error',
    });
    if (!response.ok) {
      let detail = response.statusText;
      try {
        const payload = await response.clone().json() as Record<string, unknown>;
        detail = typeof payload.detail === 'string' ? payload.detail : response.statusText;
      } catch {
        const text = await response.text();
        detail = text || response.statusText;
      }
      throw new APIError(response.status, detail);
    }
    return response;
  }

  /** Whether this owner's Atlas slot is designated, independent of runtime state. */
  async isAtlasSlotUsed(): Promise<boolean> {
    const status = await this.agentHttp.get<{ used?: unknown; deployment_id?: unknown } | null>(
      `${DEPLOYMENTS_API_PREFIX}/atlas/slot`,
      undefined, { redirect: 'manual' },
    );
    if (status?.used === false && status.deployment_id === null) return false;
    const id = status?.deployment_id;
    if (status?.used === true && typeof id === 'string' && id.length === 36
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return true;
    }
    throw new Error('Invalid Atlas slot response: expected a boolean used flag and matching deployment_id');
  }

  /** Requires Backend support for POST /deployments/atlas. Does not start the deployment. */
  async createAtlas(): Promise<{ created: boolean; deployment: Agent }> {
    if (arguments.length) throw new TypeError('createAtlas accepts no arguments');
    const result = await this.agentHttp.post<{ created?: unknown; deployment?: AgentHydrationData } | null>(
      `${DEPLOYMENTS_API_PREFIX}/atlas`, undefined, { retries: 1 },
    );
    const deployment = result?.deployment;
    if (typeof result?.created !== 'boolean' || typeof deployment?.id !== 'string' || !deployment.id.trim()
      || typeof deployment.state !== 'string' || !deployment.state.trim()) {
      throw new Error('Invalid Atlas create response: expected created and a deployment with id and state');
    }
    return { created: result.created, deployment: this.hydrateAgent(deployment) };
  }

  async create(options: CreateAgentOptions = {}): Promise<Agent> {
    rejectReservedSize(options.size, options.config);
    const config = buildAgentCreateConfig(options.config ?? {}, options);
    const body: Record<string, any> = { ...config };
    if (options.dryRun) body.dry_run = true;
    if (options.name) body.name = options.name;
    if (options.handle !== undefined) body.handle = options.handle;
    if (options.size) body.size = options.size;
    if (options.meta?.soul !== undefined) body.meta = { ...body.meta, soul: options.meta.soul };
    if (options.meta?.persona !== undefined) body.meta = { ...body.meta, persona: options.meta.persona };
    if (options.meta?.role !== undefined) body.meta = { ...body.meta, role: options.meta.role };
    if (options.meta?.ui) body.meta = { ...body.meta, ui: structuredClone(options.meta.ui) };
    if (options.meta?.integrations) body.meta = { ...body.meta, integrations: structuredClone(options.meta.integrations) };
    if (options.tags?.length) body.tags = [...options.tags];
    if (options.runner) {
      if (options.private && options.runner.runnerId != null && !options.runner.runnerId) {
        throw new Error('Invalid private Runner ID');
      }
      body.runner = {
        ...(options.runner.tags ? { tags: [...options.runner.tags] } : {}),
        ...(options.runner.runnerId ? { runner_id: options.runner.runnerId } : {}),
      };
    }
    if (options.runtime) body.runtime = options.runtime;
    // The creation-only private marker (087): rides the create body exactly
    // once at creation; a public create sends nothing (the Backend default).
    if (options.private === true) body.private = true;
    if (options.sessionImport !== undefined) body.session_import = sessionImportPolicy(options.sessionImport);
    const expected = placementKind(options);
    if ('kind' in options) body.kind = expected;
    if (body.private && Boolean(body.runner) !== (body.executor != null)) {
      throw new Error('Private Runner and executor must be specified together');
    }
    if (body.private && body.runner && expected === 'host' && body.executor !== 'process') {
      throw new Error('Private host placement requires a process Runner');
    }

    const data = await this.agentHttp.post<AgentHydrationData>(
      DEPLOYMENTS_API_PREFIX,
      body,
      { retries: 1 },
    );
    confirmSessionImport(data, options.sessionImport);
    if (placementKind(data) !== expected || (body.private === true) !== (data.private === true) ||
        (body.private && (!('kind' in data) || Boolean(body.runner) !== Boolean(data.runner) ||
          (body.runner && data.launch_config?.executor !== body.executor) ||
          (body.runner?.runner_id != null && data.runner?.runner_id !== body.runner.runner_id)))) {
      throw new Error('Deployment response does not match requested placement');
    }
    return this.hydrateAgent(data);
  }

  /**
   * Create a managed agent for a runtime in one call.
   *
   * Backend selects the managed image unless the caller supplies `image`.
   * `runtime` selects the remaining launch defaults (sync root and
   * include/exclude presets, uid/gid, env presets, routes, boot command) from
   * the ACP_RUNTIME_TABLE data table; `options` folds the old per-runtime
   * facade option types — each runtime reads the knobs it understands and
   * ignores the rest. `create()` stays the raw generic entry; `createAgent`
   * is the typed one. Every non-generic runtime boots behind hyper-acp;
   * `buzz` switches to the Buzz launch (coding runtimes only).
   */
  async createAgent(runtime: ManagedAgentRuntime, options: ManagedAgentCreateOptions = {}): Promise<Agent> {
    rejectReservedSize(options.size, options.config);
    if (runtime === 'generic') return this.create(options);
    return this.createAcpAgentDeployment(runtime, options);
  }

  /**
   * The one canonical ACP launch path: every non-generic runtime launches
   * through here, with per-family differences read from ACP_RUNTIME_TABLE.
   */
  private async createAcpAgentDeployment(
    runtime: Exclude<ManagedAgentRuntime, 'generic'>,
    options: ManagedAgentCreateOptions,
  ): Promise<Agent> {
    const family = ACP_RUNTIME_TABLE[runtime];
    const processExecutor = options.executor === 'process';
    if (processExecutor && options.image !== undefined && options.image !== null) {
      // Runner-process launch: the runner host executes `command` directly,
      // so there is no image to pull. Mirrors the Backend's 400
      // "image is only supported for the docker executor".
      throw new Error('image requires the docker executor');
    }
    if (options.buzzEnabled && options.buzz) {
      throw new Error('buzzEnabled cannot be combined with buzz');
    }
    if ((options.buzzEnabled || options.buzz) && options.command !== undefined && options.command !== null) {
      throw new Error('Buzz launch cannot be combined with an explicit command');
    }
    if ((options.buzzEnabled || options.buzz) && !family.codingHarness) {
      throw new Error(`Buzz launch is supported on coding-agent runtimes only, not '${runtime}'`);
    }
    const buzzLaunch = options.buzzEnabled || options.buzz !== undefined && options.buzz !== null;
    if (buzzLaunch && options.size !== undefined && options.size !== 'large' && options.size !== 'medium') {
      throw new Error("Buzz coding agents require size='large' or 'medium'");
    }
    rejectOpenClawSecretOnlyEnv({ ...(options.env ?? {}) });
    const effectiveEnv: Record<string, string> = {
      ...(family.cronEnv ? family.cronEnv(options.cronEnabled ?? null) : null),
      ...(family.openclawMemoryIndex ? buildOpenClawMemoryIndexEnv(options.memoryIndex) : null),
      // No family-level model env here: HYPER_MODELS / HYPER_EMBEDDING_MODELS
      // defaults are image-owned (CI/Pulumi build args); caller env below is
      // the only per-launch override.
      ...(options.env ?? {}),
    };
    if (family.openclawControlUi) {
      // OpenClaw treats this env as a full replace for
      // gateway.controlUi.allowedOrigins, and every HyperCLI surface (desktop,
      // console) drives the control UI from dynamic origins. The only value
      // that lands reliably is the wildcard — always write it.
      effectiveEnv.OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN = '*';
      Object.assign(effectiveEnv, buildOpenClawTrustedProxiesEnv(options.trustedProxies));
    }
    if (options.permissionMode !== undefined) {
      throw new Error('permissionMode launch presets are retired; select an advertised native session mode');
    }
    const effectiveSecrets: Record<string, string> = { ...(options.secrets ?? {}) };
    if (family.codingHarness) {
      for (const key of ['BUZZ_PRIVATE_KEY', 'NOSTR_PRIVATE_KEY']) {
        const value = effectiveEnv[key];
        if (value === undefined) continue;
        delete effectiveEnv[key];
        if (effectiveSecrets[key] !== undefined && effectiveSecrets[key] !== value) {
          throw new Error(`${key} conflicts between env and secrets`);
        }
        effectiveSecrets[key] = value;
      }
    }
    // The process executor has no image: the runner host runs `command`,
    // resolving the bare hyper-acp binary via the host's PATH. Hosted/docker
    // launches keep the container path.
    const hyperAcpBinary = processExecutor ? 'hyper-acp' : '/usr/local/bin/hyper-acp';
    const buzzConfig = buzzLaunch ? buildBuzzLaunchConfig(runtime as CodingAgentRuntime,
      options.buzz ?? null, this.apiBase, { env: effectiveEnv, secrets: effectiveSecrets,
        executor: options.executor }) : null;
    let syncInclude: readonly string[] | undefined;
    let syncExclude: readonly string[] | undefined;
    if (options.syncInclude !== undefined && options.syncInclude !== null) {
      syncInclude = options.syncInclude;
      syncExclude = undefined;
    } else if (options.syncExclude !== undefined) {
      syncInclude = undefined;
      syncExclude = options.syncExclude ?? undefined;
    } else if (options.syncInclude === null) {
      syncInclude = undefined;
      syncExclude = undefined;
    } else if (family.codingHarness) {
      // Read live: tests and embedders may retarget the include presets.
      const defaultInclude = DEFAULT_CODING_AGENT_SYNC_INCLUDES[runtime as CodingAgentRuntime];
      syncInclude = defaultInclude ?? undefined;
      syncExclude = defaultInclude === null ? [] : undefined;
    } else if (family.syncExclude) {
      syncExclude = [...family.syncExclude];
    }
    const defaultRoutes = options.openClawRoutes?.includeDesktop
      ? buildOpenClawDesktopRoute(options.openClawRoutes) : {};
    const effectiveOptions: CreateAgentOptions = {
      ...options,
      meta: buzzLaunch ? {
        ...options.meta,
        integrations: { ...options.meta?.integrations, buzz: { enabled: true } },
      } : options.meta,
      runtime,
      size: buzzLaunch ? (options.size ?? 'large') : options.size,
      env: buzzConfig?.env ?? effectiveEnv,
      secrets: buzzConfig?.secrets ?? effectiveSecrets,
      routes: buzzConfig?.routes ?? options.routes ?? defaultRoutes,
      command: options.buzzEnabled || options.buzz
        ? buzzConfig!.command
        // Runner-verbatim-spawn contract: the runner spawns
        // launch_config.command exactly as stored, so the SDK constructs the
        // full hyper-acp argv per runtime at create time — hyper-acp plus
        // `--agent-command <runtime agent command>` and one repeated
        // `--agent-arg` per extra agent argv element, mirroring the image's
        // HYPER_ACP_AGENT_COMMAND/HYPER_ACP_AGENT_ARGS env split. There is no
        // HYPER_ACP_AGENT_COMMAND env injection anywhere. The one backend
        // command map is the reset re-seed catalog
        // (agents/backend/agents/launch_contract.py), which restores this
        // same standard argv on a {} launch-config reset of a runner-placed
        // process row — pinned in parity by
        // rs-sdk/tests/fixtures/runtime-agent-commands.json. A
        // caller-provided `command` override still wins. Container launches
        // are unchanged: the image ENV/CMD already carries the agent
        // command (openclaw/hermes images need no explicit command), so
        // only coding-harness containers keep the bare container-path
        // hyper-acp binary.
        : options.command ?? (
          processExecutor
            ? [
                hyperAcpBinary,
                '--agent-command', family.agentCommand[0],
                ...family.agentCommand.slice(1).flatMap((arg) => ['--agent-arg', arg]),
              ]
            : family.codingHarness ? [hyperAcpBinary] : undefined
        ),
      syncRoot: options.syncRoot ?? family.syncRoot,
      syncInclude,
      syncExclude,
      syncUid: options.syncUid ?? family.syncUid,
      syncGid: options.syncGid ?? family.syncGid,
      // Native process exit leaves hosted Buzz stopped; generic launch options
      // cannot opt it back into automatic restart.
      restart: buzzLaunch ? false : options.restart,
      runtimeScopes: options.runtimeScopes ?? DEFAULT_AGENT_RUNTIME_SCOPES,
    };
    if (family.stripConfigBag) {
      delete (effectiveOptions as { config?: unknown }).config;
    }
    const agent = await this.create(effectiveOptions);
    if (agent.runtime !== runtime) {
      throw new Error(`Deployment response did not identify runtime '${runtime}'`);
    }
    return agent;
  }

  async budget(): Promise<Record<string, any>> {
    return this.agentHttp.get(`${DEPLOYMENTS_API_PREFIX}/budget`);
  }

  private async oneShotAgentWebSocket(
    agentId: string,
    purpose: 'metrics' | 'exec',
    request?: Record<string, unknown>,
    timeoutMs = 45_000,
  ): Promise<unknown> {
    const rawToken = await this.agentHttp.post<AgentOperationTokenResponse>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/${purpose}/token`,
    );
    const token = validateAgentWsToken(rawToken, agentId, purpose) as AgentOperationTokenResponse;
    const parsed = new URL(token.ws_url);
    parsed.searchParams.set('token', token.token);
    const WebSocketImpl = preferredWebSocket();
    let ws: WebSocket;
    try {
      ws = new WebSocketImpl(parsed.toString());
    } catch (error) {
      throw new Error(`Agent ${purpose} WebSocket connection failed`, { cause: error });
    }

    return await new Promise<unknown>((resolve, reject) => {
      let opened = false;
      let settled = false;
      let socketError: Error | undefined;
      let result: unknown;
      let resultCount = 0;
      const timer = setTimeout(() => {
        finish(new Error(`Agent ${purpose} WebSocket timed out`));
        ws.close(1000, 'Client timeout');
      }, timeoutMs);
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      ws.onopen = () => {
        opened = true;
        if (request !== undefined) ws.send(JSON.stringify(request));
      };
      ws.onmessage = (event: MessageEvent) => {
        const rejectFrame = (message: string, reason: string) => {
          const error = new Error(message);
          try {
            ws.close(1008, reason);
          } finally {
            finish(error);
          }
        };
        if (typeof event.data !== 'string') {
          rejectFrame(
            `Agent ${purpose} WebSocket returned a non-text result frame`,
            'Invalid result frame',
          );
          return;
        }
        resultCount += 1;
        if (resultCount !== 1) {
          rejectFrame(
            `Agent ${purpose} WebSocket returned more than one result frame`,
            'Too many result frames',
          );
          return;
        }
        try {
          result = JSON.parse(event.data);
        } catch {
          rejectFrame(
            `Agent ${purpose} WebSocket returned invalid JSON`,
            'Invalid result frame',
          );
        }
      };
      ws.onerror = (event: unknown) => {
        const socketEvent = event as unknown as { error?: unknown };
        const error = typeof socketEvent.error === 'object'
          && socketEvent.error instanceof Error
          ? socketEvent.error
          : undefined;
        socketError = new Error(`Agent ${purpose} WebSocket connection failed`, { cause: error });
      };
      ws.onclose = (event: { code: number; reason: string }) => {
        if (socketError) {
          finish(socketError);
          return;
        }
        if (event.code !== 1000) {
          const reason = event.reason ? `: ${event.reason}` : '';
          finish(new Error(`Agent ${purpose} WebSocket closed with code ${event.code}${reason}`));
          return;
        }
        if (!opened || resultCount !== 1) {
          finish(new Error(`Agent ${purpose} WebSocket closed without one result frame`));
          return;
        }
        finish();
      };
    });
  }

  async metrics(agentIdOrName: string): Promise<AgentMetricsResult> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    return validateAgentMetricsResult(
      await this.oneShotAgentWebSocket(agentId, 'metrics'),
    );
  }

  async list(options: ListAgentsOptions = {}): Promise<Agent[]> {
    return (await this.listWithCapacity(options)).items;
  }

  async listWithCapacity(options: ListAgentsOptions = {}): Promise<AgentCapacity> {
    const params: Record<string, string | number> = {};
    if (options.state) params.state = options.state;
    if (options.handle) params.handle = options.handle;
    if (options.name) params.name = options.name;
    if (options.query) params.q = options.query;
    if (options.includeDeleted !== undefined && options.includeDeleted !== null) {
      params.include_deleted = options.includeDeleted ? 'true' : 'false';
    }
    const requestOptions: RequestOverrides = {
      retries: options.retries,
      backoff: options.backoff,
      timeout: options.timeout,
      signal: options.signal,
      retryStatuses: options.retryStatuses,
    };
    const cleanRequestOptions: RequestOverrides = {};
    for (const key of Object.keys(requestOptions) as Array<keyof RequestOverrides>) {
      const value = requestOptions[key];
      if (value !== undefined) {
        (cleanRequestOptions as Record<keyof RequestOverrides, unknown>)[key] = value;
      }
    }
    const data = await this.agentHttp.get<any>(
      DEPLOYMENTS_API_PREFIX,
      Object.keys(params).length ? params : undefined,
      Object.keys(cleanRequestOptions).length ? cleanRequestOptions : undefined,
    );
    const payload = Array.isArray(data) ? { items: data } : data;
    const items = (payload.items ?? []).map((item: AgentHydrationData) => this.hydrateAgent(item));
    const runningFallback = items.filter(
      (agent: Agent) => !isAgentRuntimeInactiveState(agent.state),
    ).length;
    return {
      items,
      totalAgents: Number(payload.total_agents ?? items.length),
      maxAgentsPerAccount: Number(payload.max_agents_per_account ?? 0),
      runningAgents: Number(payload.running_agents ?? runningFallback),
      slots: Object.fromEntries(
        Object.entries(payload.slots ?? {}).map(([size, raw]) => {
          const inventory = raw as Record<string, any>;
          return [size, {
            granted: Number(inventory.granted ?? 0),
            used: Number(inventory.used ?? inventory.occupied ?? 0),
            available: Number(inventory.available ?? 0),
          }];
        }),
      ),
      agentSlots: (payload.agent_slots ?? []).map(agentSlotFromDict),
      pooledTpd: Number(payload.pooled_tpd ?? 0),
    };
  }

  async get(agentIdOrName: string, requestOptions: RequestOverrides = {}): Promise<Agent> {
    const raw = String(agentIdOrName || '').trim();
    if (!raw) throw new Error('agentIdOrName is required');
    if (isSelfAgentRef(raw)) {
      return this.getById('self', requestOptions);
    }
    if (!isDirectAgentIdRef(raw)) {
      return this.resolveAgent(raw, requestOptions);
    }
    try {
      return await this.getById(raw, requestOptions);
    } catch (error) {
      if (!(error instanceof APIError) || ![404, 422].includes(error.statusCode) || isUuidRef(raw)) {
        throw error;
      }
      return this.resolveAgent(raw, requestOptions);
    }
  }

  async attachSlackRelayAgent(
    agentIdOrName: string,
    options: AttachDeploymentSlackRelayAgentOptions,
  ): Promise<AttachSlackRelayAgentResult> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    return attachSlackRelayAgent({
      relayBaseUrl: options.relayBaseUrl,
      token: options.token || this.apiKey,
      agentId,
    });
  }

  async subscribe(
    handler: (event: DeploymentEvent) => void | Promise<void>,
    options: DeploymentSubscribeOptions = {},
  ): Promise<void> {
    const stableConnectionMs = 10_000;
    let retryDelay = 250;
    const waitBeforeReconnect = async () => {
      let abortRetry: () => void = () => {};
      const aborted = new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        else {
          abortRetry = resolve;
          options.signal?.addEventListener('abort', abortRetry, { once: true });
        }
      });
      try {
        await Promise.race([sleep(retryDelay), aborted]);
      } finally {
        options.signal?.removeEventListener('abort', abortRetry);
      }
      retryDelay = Math.min(retryDelay * 2, 5_000);
    };
    while (!options.signal?.aborted) {
      try {
        const token = validateDeploymentEventToken(await this.agentHttp.post<{
          token: string;
          ws_url: string;
        }>(`${DEPLOYMENTS_API_PREFIX}/events/token`, undefined, { signal: options.signal }));
        const eventUrl = new URL(token.ws_url);
        eventUrl.searchParams.set('token', token.token);
        if (options.roomChanges) eventUrl.searchParams.set('roomChanges', '1');
        const WebSocketImpl = preferredWebSocket();
        const ws = new WebSocketImpl(eventUrl.toString());
        let readyAt: number | null = null;
        let closedAt: number | null = null;
        await new Promise<void>((resolve, reject) => {
          let opened = false;
          let ready = false;
          let roomChanges = false;
          let processing = Promise.resolve();
          const readyTimer = setTimeout(() => {
            ws.close(4002, 'Deployment event ready timed out');
            reject(new Error('Deployment event ready timed out'));
          }, 10_000);
          const abort = () => ws.close(1000, 'Subscription cancelled');
          options.signal?.addEventListener('abort', abort, { once: true });
          ws.addEventListener('open', () => { opened = true; });
          ws.addEventListener('message', (message) => {
            processing = processing.then(async () => {
              const frame = JSON.parse(await websocketMessageText(message.data)) as Record<string, unknown>;
              if (!ready) {
                if (frame.type !== 'ready') {
                  throw new Error('Deployment event socket did not send ready');
                }
                roomChanges = !!options.roomChanges && frame.roomChanges === 1;
                if (options.roomChanges && !roomChanges) throw new TypeError('Server did not negotiate roomChanges:1');
                ready = true;
                readyAt = Date.now();
                clearTimeout(readyTimer);
                await options.onReady?.();
                return;
              }
              if (
                (
                  (frame.type === 'deployment.transition' || frame.type === 'deployment.import_status')
                  && typeof frame.agent_id === 'string'
                  && frame.agent_id.length > 0
                ) || (
                  frame.type === 'runner.presence'
                  && typeof frame.runner_id === 'string'
                  && frame.runner_id.length > 0
                ) || (
                  frame.type === 'keys.changed' && isKeysChangedFrame(frame)
                ) || (
                  (frame.type === 'roomInvitationsChanged' || frame.type === 'roomAccessChanged' || frame.type === 'roomCatalogChanged') && Object.keys(frame).length === 1
                ) || (
                  roomChanges && isRoomNotice(frame)
                ) || (
                  frame.type === 'roomSessionTitleChanged'
                  && Object.keys(frame).length === 3
                  && typeof frame.room_id === 'string' && frame.room_id.length > 0
                  && typeof frame.session_id === 'string' && frame.session_id.length > 0
                ) || (
                  frame.type === 'roomCreated'
                  && typeof frame.room_id === 'string' && frame.room_id.length > 0
                  && (frame.session_id === undefined || (typeof frame.session_id === 'string' && frame.session_id.length > 0))
                  && (frame.title === undefined || frame.title === null || typeof frame.title === 'string')
                ) || (
                  frame.type === 'roomReaction' && typeof frame.session_id === 'string' && frame.session_id.length > 0
                  && typeof frame.message_id === 'string' && frame.message_id.length > 0
                ) || (
                  (frame.type === 'addReaction' || frame.type === 'removeReaction')
                  && typeof frame.agent_id === 'string' && frame.agent_id.length > 0
                  && typeof frame.session_id === 'string' && frame.session_id.length > 0
                  && Number.isSafeInteger(frame.seq) && (frame.seq as number) > 0
                  && typeof frame.message_id === 'string' && frame.message_id.length > 0
                )
              ) {
                if (frame.type === 'roomReaction' || frame.type === 'addReaction' || frame.type === 'removeReaction') {
                  frame.meta = sessionMessageMetaFromWire(frame.meta ?? null, false);
                }
                await handler(frame as unknown as DeploymentEvent);
              }
            }).catch((error) => {
              ws.close(4002, 'Invalid deployment event');
              reject(error);
            });
          });
          ws.addEventListener('error', () => reject(new Error('Deployment event WebSocket failed')));
          ws.addEventListener('close', () => {
            closedAt = Date.now();
            clearTimeout(readyTimer);
            options.signal?.removeEventListener('abort', abort);
            processing.then(resolve, reject);
          });
          if (options.signal?.aborted) abort();
          void opened;
        });
        if (!options.signal?.aborted) {
          // A `ready` frame followed by an immediate close is not a healthy
          // stream. Reset only after a useful stable interval so reconnects
          // and their authoritative REST resyncs retain exponential backoff.
          if (
            readyAt !== null
            && closedAt !== null
            && closedAt - readyAt >= stableConnectionMs
          ) {
            retryDelay = 250;
          }
          await waitBeforeReconnect();
        }
      } catch (error) {
        if (options.signal?.aborted) break;
        if (error instanceof TypeError && (error.message === 'Invalid session reaction metadata' ||
            error.message === 'Server did not negotiate roomChanges:1')) throw error;
        if (error instanceof APIError && [401, 403].includes(error.statusCode)) throw error;
        if (error instanceof Error && error.message === 'Backend returned an invalid deployment event token response') {
          throw error;
        }
        await waitBeforeReconnect();
        void error;
      }
    }
  }

  async waitForState(
    agentIdOrName: string,
    states: readonly AgentState[],
    timeoutMs = 300_000,
    failureStates: readonly AgentState[] = [],
    minimumLaunchEpoch?: number,
    pollIntervalMs = 5_000,
  ): Promise<Agent> {
    if (!states.length) throw new Error('states must not be empty');
    if (minimumLaunchEpoch !== undefined && minimumLaunchEpoch < 0) {
      throw new Error('minimumLaunchEpoch must be non-negative');
    }
    const agentId = await this.resolveAgentId(agentIdOrName);
    const deadline = Date.now() + timeoutMs;
    let lastState = '';
    let wakePending = true;
    let wake: (() => void) | null = null;
    const controller = new AbortController();
    const desired = new Set(states.map((state) => state.toLowerCase()));
    const failures = new Set(failureStates.map((state) => state.toLowerCase()));
    const effectivePollIntervalMs = Math.max(1, pollIntervalMs);
    const stateLabel = states.join(', ');
    let pendingFailureState: string | null = null;
    const refresh = async (confirmFailure = false): Promise<Agent | null> => {
      const agent = await this.get(agentId);
      lastState = String(agent.state || '');
      if (
        minimumLaunchEpoch !== undefined
        && agent.launchEpoch < minimumLaunchEpoch
      ) return null;
      const normalizedState = lastState.toLowerCase();
      if (desired.has(normalizedState)) return agent;
      if (failures.has(normalizedState)) {
        // Accepting a lifecycle request publishes the new launch epoch a beat
        // before the state leaves the previous terminal value, so a single
        // terminal read under the accepted epoch is not proof of a terminal
        // launch. Require it to survive one more observation.
        if (!confirmFailure && pendingFailureState !== normalizedState) {
          pendingFailureState = normalizedState;
          return null;
        }
        throw new Error(`Agent entered ${lastState} while waiting for ${stateLabel}`);
      }
      pendingFailureState = null;
      return null;
    };
    const subscription = this.subscribe((event) => {
      if (event.type === 'deployment.transition' && event.agent_id === agentId) {
        wakePending = true;
        wake?.();
      }
    }, {
      signal: controller.signal,
      onReady: () => {
        wakePending = true;
        wake?.();
      },
    }).catch(() => {
      // Lifecycle events reduce latency, but REST polling remains authoritative.
      wakePending = true;
      wake?.();
    });
    try {
      while (Date.now() < deadline) {
        if (wakePending) {
          wakePending = false;
          const agent = await refresh();
          if (agent) return agent;
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await Promise.race([
          new Promise<void>((resolve) => { wake = resolve; }),
          sleep(Math.min(remaining, effectivePollIntervalMs)).then(() => {
            wakePending = true;
          }),
        ]);
        wake = null;
      }
      const finalAgent = await refresh(true);
      if (finalAgent) return finalAgent;
    } finally {
      controller.abort();
      await subscription;
    }
    throw new Error(
      `Timed out waiting for agent ${agentId} to reach ${stateLabel} (last=${lastState || 'unknown'})`,
    );
  }

  async waitRunning(
    agentIdOrName: string,
    timeoutMs = 300_000,
    pollIntervalMs = 5_000,
    minimumLaunchEpoch?: number,
  ): Promise<Agent> {
    return this.waitForState(
      agentIdOrName,
      ['RUNNING'],
      timeoutMs,
      [...AGENT_WAIT_RUNNING_FAILURE_STATES],
      minimumLaunchEpoch,
      pollIntervalMs,
    );
  }

  /**
   * Like {@link waitRunning}, then hold the returned agent for the local
   * hostname-settle delay so the first request to its file or public API is
   * less likely to hit a transient NXDOMAIN. The settle delay is a fixed
   * guess, not a readiness signal; the remaining budget after it is what the
   * RUNNING poll actually had. Pass an explicit `settleDelayMs` of `0` for
   * already-propagated or reused hostnames and for deterministic tests.
   */
  async waitRunningSettled(
    agentIdOrName: string,
    timeoutMs = 300_000,
    settleDelayMs: number | undefined = undefined,
    pollIntervalMs = 5_000,
    minimumLaunchEpoch?: number,
  ): Promise<Agent> {
    const settleDelay = settleDelayMs ?? DEFAULT_HOSTNAME_SETTLE_DELAY_MS;
    const stateTimeoutMs = Math.max(0, timeoutMs - settleDelay);
    const agent = await this.waitRunning(agentIdOrName, stateTimeoutMs, pollIntervalMs, minimumLaunchEpoch);
    if (settleDelay > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, settleDelay));
    }
    return agent;
  }

  /**
   * Read back every launch secret value the projection refuses to return.
   *
   * Agent projections list secret *names* and expose values only through the
   * per-secret retrieval endpoint, so a complete `secrets` mapping has to be
   * reassembled one key at a time. Every response is checked against
   * `launchEpoch` so a rebuild never silently mixes values from an older
   * launch generation into a new one.
   */
  private async recoverRedactedSecrets(
    agentId: string,
    launchEpoch: number,
  ): Promise<Record<string, string>> {
    const namesData = await this.secretNames(agentId);
    if (Number(namesData.launch_epoch ?? 0) < launchEpoch) {
      throw new Error('agent secret names belong to an older launch epoch');
    }
    const secrets: Record<string, string> = {};
    for (const name of namesData.names ?? []) {
      const secretData = await this.secret(agentId, String(name));
      if (Number(secretData.launch_epoch ?? 0) < launchEpoch) {
        throw new Error('agent secret belongs to an older launch epoch');
      }
      secrets[String(name)] = String(secretData.value ?? '');
    }
    return secrets;
  }

  /**
   * Restore the two launch_config keys an Agent projection redacts.
   *
   * WHY THIS EXISTS — do not delete it as redundant validation sugar. The
   * Backend's owner-facing Agent projection deliberately strips `secrets` and
   * `registry_auth` before returning an Agent to a user-scoped caller
   * (`hydrate_managed_agent` pops both), and this SDK's own hydrator drops
   * `secrets` again. A caller that writes launch_config before start still
   * needs a complete replacement object. Without this step the obvious round
   * trip can never succeed, because the read side is structurally incapable of
   * returning what the write side requires:
   *
   * ```ts
   * const agent = await client.deployments.get(agentId);
   * await client.deployments.update(agentId, { launchConfig: agent.launchConfig });
   * // Error: launchConfig is incomplete; missing: secrets, registry_auth
   * ```
   *
   * The fix is to complete the object honestly, never to weaken the
   * completeness contract — launch_config writes are replacements, not merges.
   *
   * Only keys that are genuinely ABSENT are rebuilt. A caller-supplied
   * `secrets` or `registry_auth` is honoured verbatim, including an explicit
   * empty object, so "redacted by the projection" and "deliberately empty"
   * remain distinguishable.
   *
   * `secrets` is recoverable because values can be read back one name at a
   * time. `registry_auth` is NOT: it is caller-held, write-only, and never
   * stored server-side. It therefore falls back to an explicitly supplied
   * `registryAuth`, then to `{}` only when the configuration pulls from no
   * `registry_url`; when a registry is configured an empty credential would
   * silently break the image pull, so the caller is told to supply it instead.
   */
  private async rehydrateRedactedLaunchConfig(
    resolvedAgentId: string,
    launchConfig: AgentLaunchConfig,
    registryAuth?: RegistryAuth,
  ): Promise<AgentLaunchConfig> {
    if (!isPlainRecord(launchConfig)) {
      throw new Error('launchConfig must be a complete object');
    }
    const absent = REQUIRED_START_LAUNCH_CONFIG_KEYS.filter(
      (key) => !Object.prototype.hasOwnProperty.call(launchConfig, key),
    );
    // Nothing missing, or missing more than the projection ever redacts: in
    // both cases hand the object straight to the completeness gatekeeper. Only
    // a config whose *sole* gaps are the two redacted keys is a projection
    // round trip worth spending API calls to repair.
    if (absent.length === 0 || absent.some((key) => key !== 'secrets' && key !== 'registry_auth')) {
      return launchConfig;
    }

    const prepared: Record<string, any> = structuredClone(launchConfig);
    if (absent.includes('secrets')) {
      const agent = await this.getById(resolvedAgentId);
      prepared.secrets = await this.recoverRedactedSecrets(resolvedAgentId, agent.launchEpoch);
    }
    if (absent.includes('registry_auth')) {
      const registryUrl = String(prepared.registry_url ?? '').trim();
      if (registryAuth) {
        prepared.registry_auth = structuredClone(registryAuth);
      } else if (registryUrl) {
        throw new Error(
          `Agent ${resolvedAgentId} pulls from registry_url ${JSON.stringify(registryUrl)} but `
          + 'launchConfig carries no registry_auth; registry_auth is caller-held and write-only, '
          + 'so the owner-facing projection can never return it and the SDK will not substitute '
          + 'an empty credential that would break the private-registry pull — pass registryAuth '
          + 'with the launch_config update',
        );
      } else {
        prepared.registry_auth = {};
      }
    }
    return prepared as AgentLaunchConfig;
  }

  /**
   * Rebuild a complete replacement launch_config from
   * nothing but the Agent's stored projection.
   *
   * This SDK starts stored config without reading it. This method is retained
   * for callers that want to explicitly update stored launch_config;
   * it is also the only place that canonicalizes the two legacy projection
   * shapes the inline repair never sees, because the repair fills absent keys
   * and touches nothing else:
   * nullable `restart`, and a projection carrying both or neither sync policy.
   *
   * Reads the stored Agent projection, rehydrates redacted secrets through the
   * per-secret retrieval endpoint, requires caller-held registry_auth whenever
   * the stored config references a registry_url, normalizes those legacy
   * shapes, and self-checks through the completeness gatekeeper.
   */
  async storedLaunchConfig(
    agentIdOrName: string,
    options: { registryAuth?: RegistryAuth } = {},
  ): Promise<AgentLaunchConfig> {
    const agent = await this.get(agentIdOrName);
    if (!isPlainRecord(agent.launchConfig)) {
      throw new Error(`Agent ${agent.id} has no stored launch_config projection`);
    }
    const launchConfig: Record<string, any> = structuredClone(agent.launchConfig);

    // Legacy projections may still carry the old nullable restart
    // representation; replacement writes receive one explicit boolean.
    if ('restart' in launchConfig && launchConfig.restart === null) {
      launchConfig.restart = false;
    }

    launchConfig.secrets = await this.recoverRedactedSecrets(agent.id, agent.launchEpoch);

    const registryUrl = String(launchConfig.registry_url ?? '').trim();
    if (registryUrl && !options.registryAuth) {
      throw new Error(
        `Agent ${agent.id} pulls from registry_url ${JSON.stringify(registryUrl)}; `
        + 'registry_auth is caller-held and never stored server-side, so it must '
        + 'be supplied to rebuild a complete launch_config replacement',
      );
    }
    launchConfig.registry_auth = options.registryAuth ? structuredClone(options.registryAuth) : {};

    // Replacement writes require exactly one sync policy. Includes win when a legacy
    // projection carries both; carrying neither canonicalizes to the
    // explicit sync-everything exclusion list.
    if (Object.prototype.hasOwnProperty.call(launchConfig, 'sync_include')) {
      delete launchConfig.sync_exclude;
    } else if (!Object.prototype.hasOwnProperty.call(launchConfig, 'sync_exclude')) {
      launchConfig.sync_exclude = [];
    }

    return cloneCompleteLaunchConfig(
      await this.rehydrateRedactedLaunchConfig(agent.id, launchConfig as AgentLaunchConfig, options.registryAuth),
    );
  }

  async start(agentIdOrName: string, options?: StartAgentOptions): Promise<Agent> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    const suppliedOptions = options as Record<string, unknown> | undefined;
    const mutationOptions = suppliedOptions
      ? ['launchConfig', 'trustedProxies', 'registryAuth'].filter((key) => Object.prototype.hasOwnProperty.call(suppliedOptions, key))
      : [];
    if (mutationOptions.length > 0) {
      throw new Error(
        `start no longer accepts launch mutation options: ${mutationOptions.join(', ')}; `
        + 'update launchConfig before starting',
      );
    }
    const body: Record<string, any> = {};
    if (options?.dryRun) body.dry_run = true;
    const data = await this.agentHttp.post<AgentHydrationData>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/start`,
      Object.keys(body).length ? body : undefined,
      { retries: 1 },
    );
    return this.hydrateAgent(data);
  }

  async update(agentIdOrName: string, options: UpdateAgentOptions = {}): Promise<Agent> {
    rejectReservedSize(options.size, options.launchConfig);
    // Only fields the backend UpdateAgentRequest accepts (it is extra="forbid"):
    // soul, persona, role, name, handle, size, launch_config, runtime, reset_image, reset_env, ui, integrations, session_import.
    // refresh_from_lagoon/error are rejected.
    const body: Record<string, any> = {};
    if (options.sessionImport !== undefined) body.session_import = sessionImportPolicy(options.sessionImport);
    if (options.soul !== undefined) body.soul = options.soul;
    if (options.persona !== undefined) body.persona = options.persona;
    if (options.role !== undefined) body.role = options.role;
    if (options.name !== undefined) body.name = options.name;
    if (options.handle !== undefined) body.handle = options.handle;
    if (options.size !== undefined) body.size = options.size;
    if (options.launchConfig !== undefined) {
      // Classify exactly the snapshot sent after asynchronous ID resolution.
      // An object with only undefined fields also serializes to the reset marker.
      const launch = JSON.stringify(options.launchConfig);
      body.launch_config = JSON.parse(launch);
      if (launch === '{}') body.reset_env = false;
    }
    if (options.runtime !== undefined) body.runtime = options.runtime;
    if (options.resetImage !== undefined) body.reset_image = options.resetImage;
    if (options.ui !== undefined) body.ui = options.ui;
    if (options.integrations !== undefined) body.integrations = options.integrations;
    const isReset = body.reset_env !== undefined;
    const agentId = isReset
      ? await this.resolveResetAgentId(agentIdOrName)
      : await this.resolveAgentId(agentIdOrName);
    const data = await this.agentHttp.patch<AgentHydrationData>(`${DEPLOYMENTS_API_PREFIX}/${agentId}`, body);
    if (isReset) confirmRuntimeReset(data, agentId, body.runtime);
    confirmSessionImport(data, options.sessionImport);
    return this.hydrateAgent(data);
  }

  /**
   * Reset a deployment back to this runtime's platform defaults.
   *
   * Backend owns runtime repairs and retains saved env and secrets by default.
   * Explicit false makes older backends reject the request before clearing them.
   */
  async resetRuntimeDefaults(
    agentIdOrName: string,
    options: ResetRuntimeDefaultsOptions,
  ): Promise<ResetRuntimeDefaultsResult> {
    const { runtime, resetEnv } = options;
    const agentId = await this.resolveResetAgentId(agentIdOrName);
    const resetData = await this.agentHttp.patch<AgentHydrationData & { warnings?: unknown }>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}`,
      {
        runtime,
        launch_config: {},
        reset_env: resetEnv ?? false,
      },
    );
    confirmRuntimeReset(resetData, agentId, runtime);
    const droppedLaunchKeys = droppedLaunchConfigKeys(resetData);
    // An Atlas reset can invalidate the caller's key in this very PATCH.
    return { agent: this.hydrateAgent(resetData), droppedLaunchKeys };
  }

  /** Read metadata only; the media URL is never fetched by this operation. */
  async getAvatarAudio(id: string): Promise<AgentAvatarAudio> {
    return this.agentHttp.get<AgentAvatarAudio>(avatarAudioPath(id), undefined, {
      redirect: 'error', validateResponse: avatarAudioCheck(id),
    });
  }

  async uploadAvatarAudio(id: string, bytes: Uint8Array, contentType: string): Promise<AgentAvatarAudio> {
    return this.agentHttp.postRaw<AgentAvatarAudio>(avatarAudioPath(id), bytes, contentType, {
      singleTransmission: true, validateResponse: avatarAudioCheck(id),
    });
  }

  async deleteAvatarAudio(id: string): Promise<AgentAvatarAudio> {
    return this.agentHttp.delete<AgentAvatarAudio>(avatarAudioPath(id), undefined, {
      singleTransmission: true, validateResponse: avatarAudioCheck(id),
    });
  }

  async uploadProfileImage(
    agentId: string,
    content: Blob | ArrayBuffer | ArrayBufferView,
    contentType?: string,
  ): Promise<AgentProfileImageUploadResult> {
    const resolvedAgentId = await this.resolveAgentId(agentId);
    const resolvedContentType = contentType || (content instanceof Blob ? content.type : '') || 'image/png';
    return this.agentHttp.postRaw<AgentProfileImageUploadResult>(
      `${DEPLOYMENTS_API_PREFIX}/${resolvedAgentId}/profile-image`,
      content,
      resolvedContentType,
    );
  }

  async deleteProfileImage(agentId: string): Promise<AgentProfileImageUploadResult> {
    const resolvedAgentId = await this.resolveAgentId(agentId);
    return this.agentHttp.delete<AgentProfileImageUploadResult>(`${DEPLOYMENTS_API_PREFIX}/${resolvedAgentId}/profile-image`);
  }

  async resize(
    agentId: string,
    options: Pick<UpdateAgentOptions, 'size'>,
  ): Promise<Agent> {
    return this.update(agentId, options);
  }

  /**
   * Request an agent stop.
   *
   * The returned agent remains `STOPPING` while runtime cleanup is in
   * progress. Fetch it again until it becomes `STOPPED` before treating its
   * deployment slot as released.
   *
   * With `dryRun: true` the Backend only validates the request and returns
   * the current Agent unchanged -- nothing mutates and no stop is started.
   */
  async stop(agentIdOrName: string, options?: LifecycleActionOptions): Promise<Agent> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    const body: Record<string, any> = {};
    if (options?.dryRun) body.dry_run = true;
    const data = await this.agentHttp.post<AgentHydrationData>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/stop`,
      Object.keys(body).length ? body : undefined,
      { retries: 1 },
    );
    return this.hydrateAgent(data);
  }

  /**
   * Archive durable storage without launching the agent.
   *
   * With `dryRun: true` the Backend only validates the request and returns
   * the current Agent unchanged -- nothing mutates and no archive is started.
   */
  async archive(agentIdOrName: string, options?: LifecycleActionOptions): Promise<Agent> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    const body: Record<string, any> = {};
    if (options?.dryRun) body.dry_run = true;
    const data = await this.agentHttp.post<AgentHydrationData>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/archive`,
      Object.keys(body).length ? body : undefined,
      { retries: 1 },
    );
    return this.hydrateAgent(data);
  }

  /**
   * Restore durable storage. The accepted snapshot is `RESTORING`; completion is `STOPPED`.
   *
   * With `dryRun: true` the Backend only validates the request and returns
   * the current Agent unchanged -- nothing mutates and no restore is started.
   */
  async restore(agentIdOrName: string, options?: LifecycleActionOptions): Promise<Agent> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    const body: Record<string, any> = {};
    if (options?.dryRun) body.dry_run = true;
    const data = await this.agentHttp.post<AgentHydrationData>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/restore`,
      Object.keys(body).length ? body : undefined,
      { retries: 1 },
    );
    return this.hydrateAgent(data);
  }

  /**
   * Resolve who the presented credential is, per the Backend
   * (`GET /deployments/auth/me`).
   *
   * Answers the three questions a credential should be able to ask about
   * itself: which Agent it is (`agentId`, set only for an Agent runtime key),
   * which account owns it (`userId`, `teamId`, `planId`), and what it may do
   * (`tags`, `capabilities`). It returns only what the credential already
   * carries, so it is unscoped and safe for any caller.
   *
   * Distinct from the product-wide `client.user.authMe()`: this is the agent
   * product's own introspection and is the only one that reports `agentId`.
   */
  async accessIdentity(requestOptions: RequestOverrides = {}): Promise<AgentAccessIdentity> {
    const path = `${DEPLOYMENTS_API_PREFIX}/auth/me`;
    const data = Object.keys(requestOptions).length === 0
      ? await this.agentHttp.get<AgentAccessIdentityHydrationData>(path)
      : await this.agentHttp.get<AgentAccessIdentityHydrationData>(path, undefined, requestOptions);
    return agentAccessIdentityFromData(data);
  }

  async getRoutes(
    agentIdOrName: string,
    options: RequestOverrides = {},
  ): Promise<AgentRoutesState> {
    const agentId = await this.routesTarget(agentIdOrName);
    const path = `${DEPLOYMENTS_API_PREFIX}/${agentId}/routes`;
    const data = Object.keys(options).length > 0
      ? await this.agentHttp.get<AgentRoutesHydrationData>(path, undefined, options)
      : await this.agentHttp.get<AgentRoutesHydrationData>(path);
    return agentRoutesStateFromData(data);
  }

  async setRoutes(
    agentIdOrName: string,
    routes: Record<string, AgentRouteConfig>,
    options: SetRoutesOptions = {},
  ): Promise<AgentRoutesState> {
    const agentId = await this.routesTarget(agentIdOrName);
    const body: Record<string, unknown> = {
      routes: Object.fromEntries(
        Object.entries(routes).map(([name, route]) => [name, routeConfigBody(route)]),
      ),
    };
    if (Object.prototype.hasOwnProperty.call(options, 'cors') && options.cors !== undefined) {
      body.cors = options.cors === null ? null : structuredClone(options.cors);
    }
    const data = await this.agentHttp.put<AgentRoutesHydrationData>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/routes`,
      body,
    );
    return agentRoutesStateFromData(data);
  }

  async setRoute(
    agentIdOrName: string,
    name: string,
    route: AgentRouteConfig,
  ): Promise<AgentRoutesState> {
    const agentId = await this.routesTarget(agentIdOrName);
    const body = routeConfigBody(route);
    const data = await this.agentHttp.put<AgentRoutesHydrationData>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/routes/${encodeURIComponent(name)}`,
      body,
    );
    return agentRoutesStateFromData(data);
  }

  async removeRoute(
    agentIdOrName: string,
    name: string,
  ): Promise<AgentRoutesState> {
    const agentId = await this.routesTarget(agentIdOrName);
    const data = await this.agentHttp.delete<AgentRoutesHydrationData>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/routes/${encodeURIComponent(name)}`,
    );
    return agentRoutesStateFromData(data);
  }

  /**
   * Delete a deployment.
   *
   * With `dryRun: true` the Backend only validates the request and returns
   * the current Agent record unchanged -- nothing mutates and the deployment
   * is not deleted.
   */
  async delete(agentIdOrName: string, options?: LifecycleActionOptions): Promise<Record<string, any>> {
    // HTTP 200 accepts the durable soft delete. Cluster-local cleanup continues
    // in the background and is not proven complete by this response.
    const agentId = await this.resolveAgentId(agentIdOrName);
    const path = `${DEPLOYMENTS_API_PREFIX}/${agentId}`;
    const result = options?.dryRun
      ? await this.agentHttp.delete<Record<string, any>>(path, { dry_run: true })
      : await this.agentHttp.delete<Record<string, any>>(path);
    return result;
  }

  async refreshToken(agentIdOrName: string): Promise<AgentTokenResponse> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    return this.agentHttp.get(`${DEPLOYMENTS_API_PREFIX}/${agentId}/token`);
  }

  /**
   * Signed URL for the agent's VNC desktop. Requires a running agent with the
   * `desktop` route enabled; throws otherwise.
   */
  async desktopUrl(
    agentIdOrName: string,
    options: BrowserDesktopUrlOptions = {},
  ): Promise<{ url: string; expiresAt: Date | null; viewport: { width: number; height: number } | null }> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    const [token, agent] = await Promise.all([
      this.refreshToken(agentId),
      this.getById(agentId),
    ]);
    const jwt = (token.token ?? '').trim();
    if (!jwt) throw new Error('Desktop token is missing');
    if (!agent.isRunning) throw new Error('Start the agent to open its desktop');
    const base = agent.desktopUrl;
    if (!base) throw new Error('Desktop route is not enabled for this agent');
    const url = buildBrowserDesktopUrl(base, jwt, {
      redirect: 'vnc_lite.html',
      resize: 'scale',
      ...options,
    });
    return { url, expiresAt: parseDate(token.expires_at), viewport: token.desktop_viewport ?? null };
  }

  async createScopedKey(agentIdOrName: string, name?: string): Promise<Record<string, any>> {
    const payload: Record<string, string> = {};
    if (name) payload.name = name;
    const agentId = await this.resolveAgentId(agentIdOrName);
    return this.agentHttp.post(`${DEPLOYMENTS_API_PREFIX}/${agentId}/keys`, Object.keys(payload).length ? payload : undefined);
  }

  async webSearch(query: string, options: BraveWebSearchOptions = {}): Promise<BraveWebSearchResponse> {
    const params: Record<string, string | number> = {
      q: query,
      count: options.count ?? 5,
    };
    if (options.country) params.country = options.country;
    if (options.searchLang) params.search_lang = options.searchLang;
    if (options.uiLang) params.ui_lang = options.uiLang;
    if (options.freshness) params.freshness = options.freshness;

    const headers = { 'X-Subscription-Token': this.apiKey };
    if (this.agentHttp instanceof HTTPClient) {
      return this.agentHttp.getWithHeaders<BraveWebSearchResponse>('/brave/res/v1/web/search', params, headers);
    }
    const response = await this.fetchRaw(`/brave/res/v1/web/search?${new URLSearchParams(
      Object.fromEntries(Object.entries(params).map(([key, value]) => [key, String(value)])),
    ).toString()}`, { headers });
    return (await response.json()) as BraveWebSearchResponse;
  }

  async logsToken(agentIdOrName: string): Promise<AgentLogsTokenResponse> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    return validateAgentLogsToken(await this.agentHttp.post<AgentLogsTokenResponse>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/logs/token`,
    ));
  }

  async env(
    agentIdOrName: string,
    requestOptions: RequestOverrides = {},
  ): Promise<AgentEnvResponse> {
    const agentId = await this.resolveAgentId(agentIdOrName, requestOptions);
    const path = `${DEPLOYMENTS_API_PREFIX}/${agentId}/env`;
    return Object.keys(requestOptions).length === 0
      ? this.agentHttp.get(path)
      : this.agentHttp.get(path, undefined, requestOptions);
  }

  async setEnv(
    agentIdOrName: string,
    key: string,
    value: string,
  ): Promise<AgentEnvMutationResponse> {
    if (!key) throw new Error('env key is required');
    const agentId = await this.resolveAgentId(agentIdOrName);
    return this.agentHttp.patch<AgentEnvMutationResponse>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/env/${encodeURIComponent(key)}`,
      { value },
    );
  }

  async deleteEnv(
    agentIdOrName: string,
    key: string,
  ): Promise<AgentEnvMutationResponse> {
    if (!key) throw new Error('env key is required');
    const agentId = await this.resolveAgentId(agentIdOrName);
    return this.agentHttp.delete<AgentEnvMutationResponse>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/env/${encodeURIComponent(key)}`,
    );
  }

  /** One authenticated product command. Never attach an ACP client or replay a write. */
  private assignmentCommand<T>(agentId: string, command: {type: string; version?: string; targets?: object},
    decode: (frame: Record<string, unknown>) => T): Promise<T> {
    const mcp = command.type.startsWith('mcp');
    const label = mcp ? 'MCP' : 'Inference';
    const url = new URL(defaultHyperAcpWsUrl(this.apiBase));
    if (url.protocol !== 'wss:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      return Promise.reject(new Error(`${label} requires secure transport`));
    }
    url.searchParams.set('agent_id', agentId);
    url.searchParams.set(mcp ? 'mcp' : 'inference', '1');
    url.searchParams.set('token', this.apiKey);
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try { ws = new (preferredWebSocket())(url.toString()); }
      catch { reject(new Error(`${label} unavailable`)); return; }
      let sent = false;
      let done = false;
      const finish = (result?: T, reason?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (result !== undefined) resolve(result);
        else reject(new Error(reason ?? (sent && command.targets ? `${label} outcome unknown` : `${label} unavailable`)));
        ws.close();
      };
      const timer = setTimeout(() => finish(), 12000);
      ws.onerror = ws.onclose = () => finish();
      ws.onopen = () => {
        if (done || sent) return;
        sent = true;
        try { ws.send(JSON.stringify({ ...command, requestId })); } catch { finish(); }
      };
      ws.onmessage = event => {
        try {
          const frame = JSON.parse(event.data);
          if (!sent || frame.requestId !== requestId || frame.type !== command.type + 'Result') return finish();
          if (frame.error === 'conflict') return finish(undefined, `${label} version conflict`);
          if (frame.error === 'unavailable' || frame.error === 'invalid' || frame.error === 'storage') {
            return finish(undefined, `${label} unavailable`);
          }
          if (!ownKeysEqual(frame, ['type', 'requestId', 'version', command.targets ? 'applied' : mcp ? 'servers' : 'models'])
            || typeof frame.version !== 'string' || !frame.version) return finish();
          finish(decode(frame));
        } catch { finish(); }
      };
    });
  }

  inferenceModels(agentId: string) {
    return this.assignmentCommand(agentId, { type: 'inferenceTargetsList' }, frame => {
      if (!Array.isArray(frame.models)) throw new Error();
      const models = frame.models.map(({ alias, model, base_url, provider_id }) => {
        if (![alias, model, base_url].every(v => typeof v === 'string' && v)
          || (provider_id !== undefined && typeof provider_id !== 'string')) throw new Error();
        return { alias, model, base_url, provider_id } as {
          alias: string; model: string; base_url: string; provider_id?: string;
        };
      });
      return { version: frame.version as string, models };
    });
  }

  updateInferenceModels(agentId: string, version: string, targets: Record<string,
    { keep: true } | { provider_id?: string; base_url: string; model: string; api_key: string }>) {
    return this.updateAssignments(agentId, 'inferenceTargets', version, targets);
  }

  mcpServers(agentId: string) {
    return this.assignmentCommand(agentId, { type: 'mcpTargetsList' }, frame => {
      if (!Array.isArray(frame.servers) || frame.servers.length > 32) throw new Error();
      const aliases = new Set<string>();
      const servers = frame.servers.map(row => {
        const { alias, provider_id } = row;
        if (!ownKeysEqual(row, provider_id === undefined ? ['alias'] : ['alias', 'provider_id'])
          || typeof alias !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(alias) || aliases.has(alias)
          || (provider_id !== undefined && (typeof provider_id !== 'string' || !provider_id))) throw new Error();
        aliases.add(alias);
        return { alias, provider_id } as { alias: string; provider_id?: string };
      });
      return { version: frame.version as string, servers };
    });
  }

  updateMcpServers(agentId: string, version: string, targets: Record<string,
    { keep: true } | { provider_id?: string; url: string; headers?: { name: string; value: string }[] }>) {
    return this.updateAssignments(agentId, 'mcpTargets', version, targets);
  }

  private updateAssignments(agentId: string, type: string, version: string, targets: object) {
    return this.assignmentCommand(agentId, { type, version, targets }, frame => {
      if (frame.applied !== true) throw new Error();
      return { applied: true as const, version: frame.version as string };
    });
  }

  async secretNames(
    agentIdOrName: string,
    requestOptions: RequestOverrides = {},
  ): Promise<AgentSecretNamesResponse> {
    const agentId = await this.resolveAgentId(agentIdOrName, requestOptions);
    const path = `${DEPLOYMENTS_API_PREFIX}/${agentId}/secrets`;
    return Object.keys(requestOptions).length === 0
      ? this.agentHttp.get(path)
      : this.agentHttp.get(path, undefined, requestOptions);
  }

  async secret(
    agentIdOrName: string,
    key: string,
    requestOptions: RequestOverrides = {},
  ): Promise<AgentSecretResponse> {
    const agentId = await this.resolveAgentId(agentIdOrName, requestOptions);
    const path = `${DEPLOYMENTS_API_PREFIX}/${agentId}/secrets/${encodeURIComponent(key)}`;
    return Object.keys(requestOptions).length === 0
      ? this.agentHttp.get(path)
      : this.agentHttp.get(path, undefined, requestOptions);
  }

  async setSecret(
    agentIdOrName: string,
    key: string,
    value: string,
  ): Promise<AgentSecretMutationResponse> {
    if (!key) throw new Error('secret key is required');
    const agentId = await this.resolveAgentId(agentIdOrName);
    const result = await this.agentHttp.patch<AgentSecretMutationResponse>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/secrets/${encodeURIComponent(key)}`,
      { value },
    );
    return result;
  }

  async deleteSecret(
    agentIdOrName: string,
    key: string,
  ): Promise<AgentSecretMutationResponse> {
    if (!key) throw new Error('secret key is required');
    const agentId = await this.resolveAgentId(agentIdOrName);
    const result = await this.agentHttp.delete<AgentSecretMutationResponse>(
      `${DEPLOYMENTS_API_PREFIX}/${agentId}/secrets/${encodeURIComponent(key)}`,
    );
    return result;
  }

  async exec(target: Agent | string, command: string[], options: AgentExecOptions = {}): Promise<AgentExecResult> {
    if (
      !Array.isArray(command)
      || command.length < 1
      || command.some((argument) => typeof argument !== 'string')
      || command[0].length === 0
      || command.some((argument) => argument.includes('\0'))
      || command.reduce((size, argument) => size + encodeUtf8(argument).byteLength, 0) > 65_536
    ) {
      throw new Error(
        'command must be a nonempty argv list of strings with a nonempty executable, at most 65536 UTF-8 bytes, and no NUL',
      );
    }
    command = [...command];
    const timeout = options.timeout ?? 30;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300) {
      throw new Error('timeout must be an integer from 1 through 300');
    }
    let stdin: string | undefined;
    if (options.stdin !== undefined) {
      const bytes = typeof options.stdin === 'string'
        ? encodeUtf8(options.stdin)
        : options.stdin;
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > AGENT_EXEC_STDIN_MAX_BYTES) {
        throw new Error(`stdin must be a string or Uint8Array of at most ${AGENT_EXEC_STDIN_MAX_BYTES} bytes`);
      }
      stdin = encodeBase64(bytes);
    }
    const agentId = await this.agentIdFor(target);
    const payload: Record<string, unknown> = {
      command,
      timeout,
      dry_run: options.dryRun ?? false,
      ...(stdin !== undefined ? { stdin } : {}),
    };
    return validateAgentExecResult(
      await this.oneShotAgentWebSocket(agentId, 'exec', payload, (timeout + 10) * 1_000),
    );
  }

  /**
   * Wait until the Agent file API is serving. Native assignments use a bounded
   * file read; hosted assignments use the Reef readiness checks below.
   *
   * Probing the Agent hostname alone cannot answer this. The Agent domain is a
   * wildcard, so a host with no route still resolves and the edge answers a
   * plain-text `404 page not found` — byte for byte what a route that has not
   * converged yet returns. A caller polling the hostname therefore cannot tell
   * "not ready" from "never will be", and will retry until its deadline against
   * a host that was never going to work.
   *
   * So ask the API for the authoritative Agent state first: a deleted or failed
   * Agent rejects immediately with that state rather than timing out. Then
   * require consecutive successful reads, because one success only proves the
   * route answered once — the next request can still 404 while the edge settles.
   */
  async waitForFileApiReady(
    target: Agent | string,
    options: AgentFileApiReadyOptions = {},
  ): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 90_000;
    const consecutive = options.consecutive ?? 2;
    const pollMs = options.pollMs ?? 1_000;
    const agentId = await this.agentIdFor(target);
    const deadline = Date.now() + timeoutMs;
    let streak = 0;
    let lastError: unknown = null;
    let lastState = '';
    for (;;) {
      const agent = await this.get(agentId);
      lastState = String(agent.state ?? '').toUpperCase();
      if (lastState === 'DELETED' || lastState === 'FAILED' || lastState === 'NO_NAMESPACE') {
        throw new Error(
          `Agent ${agentId} is ${lastState}; its Reef file API will not serve. Waiting longer cannot help.`,
        );
      }
      try {
        await this.filesList(agentId, '');
        streak += 1;
        if (streak >= consecutive) return;
      } catch (error) {
        if (error instanceof APIError && error.statusCode === 501) throw error;
        lastError = error;
        streak = 0;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Agent ${agentId} Reef file API did not serve ${consecutive} consecutive reads within ` +
            `${Math.round(timeoutMs / 1000)}s (agent state=${lastState || 'unknown'}, last error=${String(lastError)})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  async filesList(target: Agent | string, path: string = ''): Promise<AgentFileEntry[]> {
    const resolvedPath = resolveSyncRootFilePath(path);
    const agentId = await this.agentIdFor(target);
    const access = await this.fileAccess(agentId);
    let payload: AgentDirectoryListing;
    if ('transport' in access) {
      payload = await this.agentHttp.post<AgentDirectoryListing>(
        `${DEPLOYMENTS_API_PREFIX}/${agentId}/files/list`,
        { path: resolvedPath ? nativeFilePath(resolvedPath) : '' },
        { redirect: 'error' },
      );
    } else {
      const suffix = resolvedPath ? `/${encodeFilePath(resolvedPath)}` : '';
      const response = await this.fetchReef(access, `/directories${suffix}`);
      payload = (await response.json()) as AgentDirectoryListing;
    }
    if (!isDirectoryListingPayload(payload)) {
      throw new Error('Reef returned an invalid directory listing');
    }
    return [...(payload.directories ?? []), ...(payload.files ?? [])];
  }

  async fileReadBytesWithMetadata(
    target: Agent | string,
    path: string,
    options?: AgentFileReadOptions,
  ): Promise<AgentFileReadBytesResult> {
    // Preserve absolute runtime addresses for the existing runner read command.
    // Relative callers retain workspace semantics; hosted reads remain sync-root relative.
    const absolute = path.startsWith('/') || /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\');
    const resolvedPath = absolute ? path : resolveSyncRootFilePath(path);
    if (!resolvedPath) throw new Error('agent file path is required');
    const agentId = await this.agentIdFor(target);
    const access = await this.fileAccess(agentId, options?.signal);
    if ('transport' in access) {
      const maxBytes = Math.min(options?.maxBytes ?? access.maxBytes, access.maxBytes);
      if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new Error('maxBytes must be a nonnegative integer');
      const query = new URLSearchParams({ path: absolute ? resolvedPath : nativeFilePath(resolvedPath), max_bytes: String(maxBytes) });
      return this.agentHttp.getStream(`${DEPLOYMENTS_API_PREFIX}/${agentId}/files/stream?${query}`, async response => {
        const content = await readResponseBytes(response, path, maxBytes);
        const length = response.headers.get('content-length');
        if (length === null || Number(length) !== content.byteLength) throw new Error('Incomplete runner file stream');
        return { content };
      }, { signal: options?.signal });
    }
    if (absolute) resolveSyncRootFilePath(path); // Hosted transport has no runtime-absolute address space.
    const response = await this.fetchReef(access, `/files/${encodeFilePath(resolvedPath)}`, {
      signal: options?.signal,
    });
    const maxBytes = options?.maxBytes === undefined
      ? AGENT_FILE_MAX_BYTES
      : Math.min(options.maxBytes, AGENT_FILE_MAX_BYTES);
    const bytes = await readResponseBytes(response, path, maxBytes);
    const contentType = response.headers.get('content-type') || '';
    return { content: bytes, mimeType: contentType || undefined };
  }

  async fileReadBytes(
    target: Agent | string,
    path: string,
    options?: AgentFileReadOptions,
  ): Promise<Uint8Array> {
    return (await this.fileReadBytesWithMetadata(target, path, options)).content;
  }

  async fileRead(
    target: Agent | string,
    path: string,
    options?: AgentFileReadOptions,
  ): Promise<string> {
    // ignoreBOM means treat the BOM as content, matching Python/Rust UTF-8 readers.
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await this.fileReadBytes(target, path, options));
  }

  /**
   * Write bytes to a relative path through Reef or the native runner transport.
   *
   * Hosted writes use `AGENT_FILE_WRITE_MAX_BYTES`. Runner writes use the
   * smaller of `RUNNER_FILE_MAX_BYTES` and the advertised limit.
   */
  async fileWriteBytes(
    target: Agent | string,
    path: string,
    content: Uint8Array | ArrayBuffer | string,
    options: { signal?: AbortSignal } = {},
  ): Promise<Record<string, any>> {
    path = normalizeWritableBackendFilePath(path);
    if (!path) throw new Error('agent file path is required');
    const encodedPath = encodeFilePath(path);
    const bytes = toUint8Array(content);
    if (bytes.byteLength > AGENT_FILE_WRITE_MAX_BYTES) {
      throw new Error(
        `Agent file writes are limited to ${AGENT_FILE_WRITE_MAX_BYTES / 1024 / 1024} MiB `
        + `hosted or up to ${RUNNER_FILE_MAX_BYTES / 1024 / 1024} MiB on a Runner`,
      );
    }
    const agentId = await this.agentIdFor(target);
    const access = await this.fileAccess(agentId, options.signal);
    if ('transport' in access) {
      if (bytes.byteLength > access.maxBytes) throw new Error(`Runner files are limited to ${access.maxBytes} bytes by this backend`);
      const runnerPath = nativeFilePath(path);
      const transferId = crypto.randomUUID();
      let offset = 0;
      const command = async (action: string, body: Uint8Array = new Uint8Array(0), signal = options.signal) => {
        const query = new URLSearchParams({ transfer_id: transferId, action, total: String(bytes.byteLength),
          offset: String(offset), path: action === 'open_write' ? runnerPath : '' });
        const receipt = await this.agentHttp.postRaw<{ ok: boolean; transfer_id: string; offset: number; total: number }>(
          `${DEPLOYMENTS_API_PREFIX}/${agentId}/files/transfer?${query}`, body, 'application/octet-stream',
          { signal, retries: 1, redirect: 'error', ...(action === 'abort' ? { timeout: 1000 } : {}) });
        const expected = offset + body.byteLength;
        if (receipt.ok !== true || receipt.transfer_id !== transferId || receipt.offset !== expected || receipt.total !== bytes.byteLength) {
          throw new Error('Invalid runner file receipt');
        }
        offset = expected;
        return receipt;
      };
      try {
        await command('open_write');
        while (offset < bytes.byteLength) {
          await command('write', bytes.subarray(offset, Math.min(offset + access.chunkBytes, bytes.byteLength)));
        }
        await command('commit');
        return { ok: true };
      } catch (error) {
        // Abort is cleanup, never replay of an uncertain write or commit.
        await command('abort', new Uint8Array(0), new AbortController().signal).catch(() => undefined);
        throw error;
      }
    }
    const response = await this.fetchReef(access, `/files/${encodedPath}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes as unknown as NonNullable<RequestInit['body']>,
    });
    return (await response.json()) as Record<string, any>;
  }

  /**
   * Write a UTF-8 text file to an agent.
   *
   * Subject to the destination's file limit; see `fileWriteBytes`.
   */
  async fileWrite(target: Agent | string, path: string, content: string): Promise<Record<string, any>> {
    return this.fileWriteBytes(target, path, content);
  }

  async fileDelete(
    target: Agent | string,
    path: string,
    options: { recursive?: boolean } = {},
  ): Promise<Record<string, any>> {
    path = normalizeWritableBackendFilePath(path);
    if (!path) throw new Error('agent file path is required');
    const encodedPath = encodeFilePath(path);
    const params = new URLSearchParams();
    if (options.recursive) params.set('recursive', 'true');
    const suffix = params.toString() ? `?${params.toString()}` : '';
    const agentId = await this.agentIdFor(target);
    const access = await this.fileAccess(agentId);
    if ('transport' in access) {
      if (options.recursive) throw new Error('Runner file deletion is never recursive');
      // Backend POST performs exactly one attempt; an uncertain delete is never replayed.
      const receipt = await this.agentHttp.post<Record<string, any>>(
        `${DEPLOYMENTS_API_PREFIX}/${agentId}/files/delete`,
        { path: nativeFilePath(path) },
        { redirect: 'error' },
      );
      if (receipt?.status !== 'deleted' || receipt?.path !== path) throw new Error('Invalid runner file receipt');
      return receipt;
    }
    const response = await this.fetchReef(
      access,
      `/files/${encodedPath}${suffix}`,
      { method: 'DELETE' },
    );
    return (await response.json()) as Record<string, any>;
  }

  async cpTo(target: Agent | string, localPath: string, remotePath: string): Promise<Record<string, any>> {
    const fs = await getFsPromises();
    const content = await fs.readFile(localPath);
    return this.fileWriteBytes(target, remotePath, new Uint8Array(content));
  }

  async cpFrom(target: Agent | string, remotePath: string, localPath: string): Promise<string> {
    const fs = await getFsPromises();
    const content = await this.fileReadBytes(target, remotePath);
    const destination = new URL(`file://${localPath}`).pathname;
    const parts = destination.split('/');
    parts.pop();
    const parent = parts.join('/') || '/';
    await fs.mkdir(parent, { recursive: true });
    await fs.writeFile(destination, content);
    return destination;
  }

  /** One bounded display/capture read. All-unavailable capture errors retain their metadata. */
  async getLogs(agentIdOrName: string, options: AgentLogsReadOptions = {}): Promise<AgentLogsResponse> {
    const agentId = await this.resolveAgentId(agentIdOrName);
    try {
      return await this.agentHttp.get<AgentLogsResponse>(`${DEPLOYMENTS_API_PREFIX}/${agentId}/logs`, agentLogQuery(options));
    } catch (error) {
      if (error instanceof APIError) {
        let snapshot: unknown;
        try { snapshot = JSON.parse(error.detail); } catch { /* Ordinary HTTP error. */ }
        if (isCapturedLogsSnapshot(snapshot)) throw new AgentCapturedLogsError(error, snapshot);
      }
      throw error;
    }
  }

  async logsConnect(
    agentIdOrName: string,
    options: AgentLogsConnectOptions = {},
  ): Promise<WebSocket> {
    return this.connectLogs(agentIdOrName, options);
  }

  private async connectLogs(
    agentIdOrName: string,
    options: AgentLogsConnectOptions,
    onConnected?: (socket: WebSocket) => void,
  ): Promise<WebSocket> {
    options.signal?.throwIfAborted();
    const agentId = await this.resolveAgentId(agentIdOrName);
    const tokenData = await this.logsToken(agentId);
    options.signal?.throwIfAborted();
    const container = options.container ?? 'reef';
    const tailLines = options.tailLines ?? 100;
    const wsUrl =
      `${this.agentsWsUrl}/logs/${agentId}` +
      `?token=${encodeURIComponent(tokenData.token)}` +
      `&container=${encodeURIComponent(container)}` +
      `&tail_lines=${encodeURIComponent(String(tailLines))}`;
    const url = new URL(wsUrl);
    for (const [name, value] of Object.entries(agentLogQuery(options))) url.searchParams.set(name, String(value));
    const Socket = preferredWebSocket();
    const ws = new Socket(url.toString());
    return await new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        ws.onopen = null; ws.onerror = null; ws.onclose = null;
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true; cleanup();
        // Node ws emits an error when close aborts an unfinished handshake.
        // Keep that owned teardown error handled until the socket closes.
        ws.onerror = () => {};
        ws.onclose = () => { ws.onerror = null; ws.onclose = null; };
        try { ws.close(); } catch { /* Already closed. */ }
        reject(error);
      };
      const onAbort = () => fail(new Error('Agent logs connection aborted'));
      const timer = setTimeout(() => fail(new Error('Agent logs connection timed out')), 30_000);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      ws.onopen = () => {
        if (settled) return;
        cleanup();
        try {
          // Install subscription handlers in the open callback, before the first
          // backend snapshot can arrive (not after an await in subscribeLogs).
          onConnected?.(ws);
          settled = true; resolve(ws);
        } catch (error) { fail(error instanceof Error ? error : new Error('Agent logs setup failed')); }
      };
      ws.onerror = () => fail(new Error('WebSocket connection failed'));
      ws.onclose = (event: { code?: number }) => fail(new Error(`Agent logs connection closed (${event.code ?? 1006})`));
      if (options.signal?.aborted) onAbort();
    });
  }

  /**
   * Cluster logs replay history then stream lines. Runner logs instead deliver
   * bounded replacement snapshots to onCapturedLogs, without history_end.
   *
   * One mechanism rather than a REST read plus a separate subscribe. The two-step
   * form leaves a seam between the two calls that no server change can close,
   * because the fetch and the subscribe share no lock; the backend takes the
   * history snapshot and registers the subscriber under a single lock, so a line
   * arriving mid-replay is delivered exactly once.
   *
   * Deliberately does not reconnect. A reconnect replays history again, which
   * would duplicate lines into a consumer that has already rendered them;
   * reconnect policy belongs to the caller, which knows whether it is resuming
   * or restarting the view.
   */
  async subscribeLogs(
    agentIdOrName: string,
    handler: (line: string) => void | Promise<void>,
    options: AgentLogsSubscribeOptions = {},
  ): Promise<void> {
    const follow = options.follow ?? true;
    return await new Promise<void>((resolve, reject) => {
      void this.connectLogs(agentIdOrName, options, (ws) => {
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          options.signal?.removeEventListener('abort', onAbort);
          ws.onmessage = null;
          ws.onclose = null;
          ws.onerror = null;
          try { ws.close(); } catch { /* Already closed by the peer. */ }
          if (error) reject(error);
          else resolve();
        };
        function onAbort() { finish(); }
        if (options.signal?.aborted) { finish(); return; }
        options.signal?.addEventListener('abort', onAbort, { once: true });

        let queue = Promise.resolve();
        const enqueue = (callback: () => void | Promise<void>) => {
          queue = queue.then(() => { if (!settled) return callback(); }).catch(error => {
            finish(error instanceof Error ? error : new Error('Agent logs callback failed'));
          });
        };
        enqueue(() => options.onReady?.());

        ws.onmessage = (event: { data: unknown }) => {
          const raw = typeof event.data === 'string' ? event.data : Buffer.isBuffer(event.data) ? event.data.toString() : '';
          if (!raw) return;
          const frame = parseAgentLogFrame(raw);
          enqueue(async () => {
            switch (frame.kind) {
              case 'log':
                await handler(frame.line);
                return;
              case 'capturedLogs':
                if (!options.onCapturedLogs) throw new Error('Runner log snapshots require an onCapturedLogs replacement handler');
                await options.onCapturedLogs(frame.snapshot);
                if (!follow) finish();
                return;
              case 'historyEnd':
                await options.onHistoryEnd?.();
                if (!follow) finish();
                return;
              case 'error':
                finish(new Error(frame.detail));
                return;
              default:
                return;
            }
          });
        };
        ws.onclose = (event: { code?: number; reason?: string }) => {
          enqueue(async () => {
            await options.onClose?.({ code: event?.code ?? 1006, reason: event?.reason ?? '' });
            finish();
          });
        };
        ws.onerror = () => finish(new Error('WebSocket connection failed'));
      }).catch(reject);
    });
  }

  /**
   * Buzz-backed agents publish observer telemetry to a Nostr relay (kind
   * 24200, NIP-44-v2-encrypted to the owner). This subscribes the relay
   * directly and decrypts locally; see {@link subscribeBuzzActivity}.
   */
  async subscribeBuzzActivity(
    agentIdOrName: string,
    handlers: BuzzActivityHandlers,
  ): Promise<BuzzActivitySubscription> {
    return subscribeBuzzActivity(this, agentIdOrName, handlers);
  }

  /**
   * Legacy Buzz activity through an agent `hyper-acp` WS route. Hosted Buzz
   * launches no longer provision this route; the raw ACP path is outbound
   * `HYPER_ACP_WS_URL`. See {@link subscribeBuzzActivityRoute}.
   */
  async subscribeBuzzActivityRoute(
    agentIdOrName: string,
    handlers: BuzzActivityRouteHandlers,
  ): Promise<BuzzActivitySubscription> {
    return subscribeBuzzActivityRoute(this, agentIdOrName, handlers);
  }

  async shellToken(
    agentIdOrName: string,
    shell?: string,
    requestOptions: RequestOverrides = {},
  ): Promise<AgentShellTokenResponse> {
    const selectedShell = shell ?? '/bin/bash';
    const agentId = await this.resolveAgentId(agentIdOrName, requestOptions);
    const path = `${DEPLOYMENTS_API_PREFIX}/${agentId}/shell/token`;
    const rawToken = Object.keys(requestOptions).length === 0
      ? await this.agentHttp.post(path, { shell: selectedShell })
      : await this.agentHttp.post(path, { shell: selectedShell }, requestOptions);
    return validateAgentWsToken(
      rawToken,
      agentId,
      'shell',
      selectedShell,
    ) as AgentShellTokenResponse;
  }

  async shellConnect(
    agentIdOrName: string,
    shell?: string,
    options: AgentShellConnectOptions = {},
  ): Promise<WebSocket> {
    if (options.signal?.aborted) throw shellAbortError();
    const tokenTimeoutMs = options.tokenTimeoutMs ?? 15_000;
    const openTimeoutMs = options.openTimeoutMs ?? 10_000;
    const tokenDeadline = Date.now() + tokenTimeoutMs;
    const remainingTokenTime = () => Math.max(0, tokenDeadline - Date.now());
    const runBeforeTokenDeadline = <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const remaining = remainingTokenTime();
      if (remaining <= 0) return Promise.reject(new Error('Shell token request timed out'));
      return runShellOperation(
        operation,
        options.signal,
        remaining,
        'Shell token request timed out',
      );
    };
    const agentId = await runBeforeTokenDeadline(
      (signal) => this.resolveAgentId(agentIdOrName, { signal }),
    );
    const connectWithShell = async (requestedShell: string): Promise<WebSocket> => {
      const remaining = remainingTokenTime();
      if (remaining <= 0) throw new Error('Shell token request timed out');
      const requestOptions: RequestOverrides = {
        retries: 3,
        timeout: Math.max(500, Math.floor((tokenTimeoutMs - 3_000) / 3)),
        retryStatuses: [429, 502, 503, 504],
      };
      const tokenData = await runBeforeTokenDeadline(
        (signal) => {
          requestOptions.signal = signal;
          return this.shellToken(agentId, requestedShell, requestOptions);
        },
      );
      const parsed = new URL(tokenData.ws_url);
      parsed.searchParams.set('token', tokenData.token);
      parsed.searchParams.set('shell', tokenData.shell);
      const WebSocketImpl = preferredWebSocket();
      const ws = new WebSocketImpl(parsed.toString());
      ws.binaryType = 'arraybuffer';
      return await new Promise<WebSocket>((resolve, reject) => {
        let settled = false;
        const abortConnection = () => finish(shellAbortError());
        const openTimer = setTimeout(() => finish(new Error('Shell connection timed out')), openTimeoutMs);
        const cleanup = () => {
          clearTimeout(openTimer);
          options.signal?.removeEventListener('abort', abortConnection);
        };
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) {
            try {
              ws.close();
            } catch {
              // The browser may have already finalized a failed socket.
            }
            reject(error);
          } else {
            resolve(ws);
          }
        };

        if (options.signal?.aborted) {
          finish(shellAbortError());
          return;
        }
        options.signal?.addEventListener('abort', abortConnection, { once: true });
        ws.onopen = () => {
          finish();
        };
        ws.onerror = () => undefined;
        ws.onclose = (event) => {
          const reason = event.reason ? `: ${event.reason}` : '';
          const error = new Error(`WebSocket closed before opening${reason}`) as Error & {
            closeCode: number;
            closeReason: string;
          };
          error.closeCode = event.code;
          error.closeReason = event.reason;
          finish(error);
        };
      });
    };

    return connectWithShell(shell ?? '/bin/bash');
  }
}
