/** Vanilla ACP v1. Platform history/receipts are separate from native turns. */
import NodeWebSocket from 'ws';
import * as acp from '@agentclientprotocol/sdk';
import type { DisableProviderRequest, ForkSessionResponse, SetProviderRequest } from '@agentclientprotocol/sdk/unstable';
import { createWebSocketStream, MemoryAcpCookieStore, type WebSocketConstructor, type WebSocketLike } from '@agentclientprotocol/sdk/experimental/ws-client';
import { firstMessageMeta, type FirstMessageMetadata } from './first-message.js';

export * from './first-message.js';
// Compatibility exports for callers using the original correlation API.
export {
  createFirstMessageMetadata as createSessionOpeningMetadata, FIRST_MESSAGE_META_KEY as SESSION_OPENING_META_KEY,
  firstMessageMeta as sessionOpeningMeta, firstMessageOf as sessionOpeningOf,
  type FirstMessageMeta as SessionOpeningMeta, type FirstMessageMetadata as SessionOpeningMetadata,
} from './first-message.js';
export type { ContentBlock, SessionNotification, RequestPermissionRequest } from '@agentclientprotocol/sdk';
export type { CreateElicitationRequest, CreateElicitationResponse } from '@agentclientprotocol/sdk';
export type CodingAgentAcpProtocolVersion = 1;

/** The second ratified `_meta` exception's wire key (the encrypted-leg
 *  record). The SDK passes the record through opaquely in both directions
 *  and never inspects it. */
export const ENCRYPTED_LEG_META_KEY = 'com.hypercli/encrypted-leg';
export type CodingAgentAcpPromptResult = acp.PromptResponse;
export type CodingAgentAcpTransport = 'proxy' | 'direct';
export const ACP_RECONNECT_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];
export const ACP_PROXY_UNKNOWN_SESSION_CLOSE_CODE = 4404;
const TERMINAL_CODES = new Set([4401, 4403, 4404, 4408]);

export class CodingAgentAcpUnavailableError extends Error {
  constructor(public readonly capability: string, detail: string) {
    super(`${capability} is not available: ${detail}`);
    this.name = 'CodingAgentAcpUnavailableError';
  }
  /** Capability-gated refusals are terminal protocol failures. */
  isRetryable(): boolean { return false; }
  /** Capability-gated refusals are terminal protocol failures. */
  isAmbiguousDelivery(): boolean { return false; }
}
/**
 * Transport-level ACP failure with retry-safety classification. Methods
 * `isRetryable`/`isAmbiguousDelivery` decide whether an operation may be
 * restarted from scratch: pre-prompt transport failures are safe to retry;
 * once a `session/prompt` frame was issued, delivery is uncertain and the
 * turn may still reach the agent, so resending risks duplicate execution.
 */
export class CodingAgentAcpConnectionError extends Error {
  public readonly code: number | null;
  /** True when this failure followed an issued `session/prompt` frame. */
  public readonly promptInFlight: boolean;
  constructor(message: string, options: { code?: number | null; cause?: unknown; promptInFlight?: boolean } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'CodingAgentAcpConnectionError';
    this.code = options.code ?? null;
    this.promptInFlight = options.promptInFlight === true;
  }
  /**
   * True when no `session/prompt` frame was ever sent by this failure, so
   * restarting the whole operation from scratch cannot duplicate agent work.
   */
  isRetryable(): boolean { return !this.promptInFlight; }
  /**
   * True when a `session/prompt` frame may have reached the agent. Never
   * auto-retry on this; reconcile the session state first.
   */
  isAmbiguousDelivery(): boolean { return this.promptInFlight; }
}
export class CodingAgentAcpRequestError extends Error {
  constructor(public readonly method: string, public readonly code: number, message: string,
    public readonly data?: unknown, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CodingAgentAcpRequestError';
  }
  /** JSON-RPC error responses are terminal protocol failures. */
  isRetryable(): boolean { return false; }
  isAmbiguousDelivery(): boolean { return false; }
}
/** Product startup refusal: the associated native operation was not forwarded. */
export class CodingAgentSessionStartupError extends Error {
  readonly code = 'unavailable';
  constructor(public readonly requestId: string | number, message: string) {
    super(message);
    this.name = 'CodingAgentSessionStartupError';
  }
  /** Startup refusals were not forwarded; they are terminal for this attempt. */
  isRetryable(): boolean { return false; }
  isAmbiguousDelivery(): boolean { return false; }
}

// The SDK has no public single-waiter rejection API. Reuse its owned waiter
// and cleanup rather than inventing an ACP response or a second pending map.
function rejectStartup(connection: acp.ClientConnection, requestId: string | number, message: string): void {
  const context = connection.agent as unknown as {
    cx: { connection: { pendingResponses: Map<string | number, { cleanup?(): void; reject(error: Error): void }> } };
  };
  const pending = context.cx.connection.pendingResponses;
  const waiter = pending.get(requestId);
  if (!waiter) return;
  pending.delete(requestId);
  waiter.cleanup?.();
  waiter.reject(new CodingAgentSessionStartupError(requestId, message));
}
export class CodingAgentAcpAttachmentError extends Error {
  constructor(public readonly sessionId: string, detail: string, options: { cause?: unknown } = {}) {
    super(`ACP session ${sessionId} could not be reattached: ${detail}`, options);
    this.name = 'CodingAgentAcpAttachmentError';
  }
  /**
   * Attachment failures are session-setup failures that precede any prompt,
   * so restarting the whole operation from scratch cannot duplicate agent work.
   */
  isRetryable(): boolean { return true; }
  isAmbiguousDelivery(): boolean { return false; }
}
export type CodingAgentAcpStage = 'connect' | 'initialize' | 'cwd' | 'new' | 'list' | 'resume' | 'prompt';
export interface CodingAgentAcpDiagnosticError {
  name: string;
  code?: number | string;
  statusCode?: number;
  cause?: CodingAgentAcpDiagnosticError;
}
export type CodingAgentAcpDiagnostic = {
  stage: CodingAgentAcpStage; operationId: number; timestamp: number; elapsedMs: number;
  phase: 'started' | 'succeeded' | 'failed'; error?: CodingAgentAcpDiagnosticError;
} | { stage: 'transport'; phase: 'closed'; timestamp: number; code: number | null; reasonPresent: boolean };

function diagnosticError(error: unknown, depth = 0): CodingAgentAcpDiagnosticError {
  const value = error as { constructor?: { name?: unknown }; code?: unknown; statusCode?: unknown; cause?: unknown } | null;
  const name = value?.constructor?.name;
  return {
    name: typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(name) ? name : 'Error',
    ...(typeof value?.code === 'number' || (typeof value?.code === 'string' && /^(?:E[A-Z]+|UND_ERR_[A-Z_]+)$/.test(value.code)) ? { code: value.code } : {}),
    ...(typeof value?.statusCode === 'number' ? { statusCode: value.statusCode } : {}),
    ...(value?.cause !== undefined && depth < 3 ? { cause: diagnosticError(value.cause, depth + 1) } : {}),
  };
}
type PermissionHandler = (params: acp.RequestPermissionRequest, signal?: AbortSignal) => acp.MaybePromise<acp.RequestPermissionResponse>;
type ElicitationHandler = (params: acp.CreateElicitationRequest, signal?: AbortSignal) => acp.MaybePromise<acp.CreateElicitationResponse>;
/** Observers never own protocol settlement, including accidentally async observers. */
function callObserver<T>(observer: ((value: T, extra?: unknown) => void) | undefined, value: T, extra?: unknown): void {
  // The second argument rides ONLY when present: the historical one-arg
  // call shape (and its argument-count assertions) is unchanged when no
  // leg record exists.
  const invoke = extra === undefined ? () => observer?.(value) : () => observer?.(value, extra);
  try { void Promise.resolve(invoke()).catch(() => {}); } catch { /* Isolate consumer observers. */ }
}
export interface CodingAgentAcpConnectOptions {
  /** Disable automatic reconnect/resume for explicitly opened app attachments. */
  reconnect?: boolean;
  /** Opt-in product keepalive for an explicitly selected Backend proxy; never native ACP. */
  productHeartbeat?: boolean;
  onDiagnostic?: (event: CodingAgentAcpDiagnostic) => void;
  resolveDefaultCwd?: () => Promise<string>;
  /** Optional product setup lookup; standalone ACP never assumes a platform API.
   * Recovery supplies the session's original cwd only: the MCP list is hydrated
   * host-side from pod env, so a default resume sends `[]`. */
  resolveSessionSetup?: (sessionId: string, room?: boolean) => Promise<{ cwd: string; mcpServers: acp.McpServer[] } | null>;
  signal?: AbortSignal;
  token?: string;
  cwd?: string;
  clientInfo?: { name?: string; version?: string };
  clientCapabilities?: acp.ClientCapabilities;
  mcpServers?: acp.McpServer[];
  transport?: CodingAgentAcpTransport;
  sessionId?: string;
  /** Opt in to content-free product DM history notices on the proxy connection. */
  artifactNotices?: boolean;
  /** Receive product ordering evidence for fresh DM introductions. */
  firstMessageChunks?: boolean;
  /** @deprecated Use firstMessageChunks. */
  openingChunks?: boolean;
  source?: string | null;
  /**
   * Session-update listener. A private-sessions (087) frame arrives with the
   * leg record as an optional second argument (the historical one-arg call
   * shape is unchanged when no leg record exists); the record is opaque
   * carriage data the SDK never inspects.
   */
  onUpdate?: (notification: acp.SessionNotification, legMeta?: unknown) => void;
  onPermissionRequest?: PermissionHandler;
  onElicitationRequest?: ElicitationHandler;
  onError?: (error: Error) => void;
  onClose?: (event: { code: number; reason: string }) => void;
  /** Refresh platform history before reconnect resumes the tracked sessions. */
  onReconnect?: () => void | Promise<void>;
}
export interface CodingAgentAcpTarget { url: string; token: string }
interface FirstMessageOptions {
  firstMessageMetadata?: FirstMessageMetadata;
  /** @deprecated Use firstMessageMetadata. */
  sessionOpening?: FirstMessageMetadata;
}
function correlation({ firstMessageMetadata, sessionOpening }: FirstMessageOptions) {
  if (firstMessageMetadata !== undefined && sessionOpening !== undefined) {
    throw new TypeError('Cannot supply both firstMessageMetadata and sessionOpening');
  }
  const metadata = firstMessageMetadata === undefined ? sessionOpening : firstMessageMetadata;
  return metadata === undefined ? {} : firstMessageMeta(metadata);
}
export interface FirstMessageClaim { attemptId: string; claimSeq: number }
export interface FirstMessageChunk {
  type: 'firstMessageChunk'; sessionId: string; seq: number; createdAt: string;
  firstMessageClaim: FirstMessageClaim;
}
/** @deprecated Use FirstMessageChunk. */
export interface SessionOpeningChunk {
  type: 'sessionOpeningChunk'; sessionId: string; seq: number; createdAt: string;
  sessionOpening: FirstMessageClaim;
}
/** Retained product publication, independent of native ACP. */
export interface SessionSnapshot {
  type: 'sessionSnapshot';
  sessionId: string;
  fingerprint: string | null;
}

export interface SessionAttachment {
  type: 'attachment'; id: string; sessionId: string; agentId: string; nativeSessionId: string;
  file: { type: 'resource_link'; uri: string; name: string; mimeType: string; size: number; sha256: string };
}
/** A Backend-authored publication has no native session or host identity. */
export interface SessionFilePublication extends Omit<SessionAttachment, 'agentId' | 'nativeSessionId'> {
  fileId: string;
  revisionId: string;
  senderKind: 'user' | 'agent';
  authorId: string;
}

/** Shared by live and retained product readers. A URI is never read authority. */
export function sessionAttachment(value: unknown): SessionAttachment | SessionFilePublication | undefined {
  if (!value || typeof value !== 'object' || 'enc' in value || '_meta' in value || 'jsonrpc' in value) return;
  const row = value as SessionAttachment | SessionFilePublication;
  if (row.type !== 'attachment' || typeof row.sessionId !== 'string' || !row.sessionId ||
      typeof row.id !== 'string' || !row.id || row.file?.type !== 'resource_link' ||
      typeof row.file.name !== 'string' || !row.file.name || typeof row.file.mimeType !== 'string' ||
      typeof row.file.uri !== 'string' || typeof row.file.sha256 !== 'string' ||
      !Number.isSafeInteger(row.file.size) || row.file.size < 0) return;
  if ('agentId' in row || 'nativeSessionId' in row) {
    if ('fileId' in row || 'revisionId' in row || 'senderKind' in row || 'authorId' in row) return;
    if (typeof row.agentId === 'string' && row.agentId && typeof row.nativeSessionId === 'string' &&
        row.nativeSessionId && row.file.uri.startsWith('file:///')) return row;
    return;
  }
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  if ((row.senderKind === 'agent' || row.senderKind === 'user') && row.revisionId === row.id &&
      [row.id, row.sessionId, row.fileId, row.authorId].every(id => typeof id === 'string' && uuid.test(id)) &&
      /^[0-9a-f]{64}$/.test(row.file.sha256) && row.file.uri.startsWith('https://')) return row;
}
/** Opaque product event. Never expose a link until signed-final verification. */
export interface EncryptedSessionAttachment extends Omit<SessionAttachment, 'file'> {
  enc: string;
  _meta: { [ENCRYPTED_LEG_META_KEY]: import('./private/leg.js').LegRecord };
}
interface Session { cwd: string; mcpServers: acp.McpServer[] }
interface Deferred { resolve(): void; reject(error: Error): void }

export class CodingAgentAcpClient {
  private readonly target: CodingAgentAcpTarget;
  private readonly cookieStore = new MemoryAcpCookieStore();
  private connection: acp.ClientConnection | null = null;
  private pendingConnection: acp.ClientConnection | null = null;
  private initializeValue: acp.InitializeResponse | null = null;
  private readonly sessions = new Map<string, Session>();
  private configRevision = 0;
  private readonly sessionConfig = new Map<string, { observed: number; options: acp.SessionConfigOption[] }>();
  private ready = false;
  private readonly connectedWaiters = new Set<Deferred>();
  private readonly pendingPrompts = new Set<{ sessionId: string; controller: AbortController }>();
  private readonly updateListeners = new Set<(notification: acp.SessionNotification) => void>();
  private readonly firstMessageChunks = new WeakMap<acp.SessionNotification, FirstMessageChunk>();
  private readonly pendingFirstMessages = new WeakMap<object, string>();
  private readonly attachmentListeners = new Set<(attachment: SessionAttachment | SessionFilePublication) => void>();
  private readonly encryptedAttachmentListeners = new Set<(attachment: EncryptedSessionAttachment) => void>();
  private readonly artifactListeners = new Set<(sessionId: string) => void>();
  private readonly snapshotListeners = new Set<(snapshot: SessionSnapshot) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly closeListeners = new Set<(event: { code: number; reason: string }) => void>();
  private permissionHandler: PermissionHandler | null = null;
  private elicitationHandler: ElicitationHandler | null = null;
  private closedFlag = false;
  private terminalError: CodingAgentAcpConnectionError | null = null;
  private failures = 0;
  private generation = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopHeartbeat: (() => void) | null = null;
  private nextDiagnosticOperation = 0;
  private readonly onAbort = () => this.close();

  private constructor(target: CodingAgentAcpTarget, private readonly options: CodingAgentAcpConnectOptions) {
    const url = new URL(target.url);
    if (options.transport === 'proxy' && options.artifactNotices) url.searchParams.set('artifact_notices', '1');
    if (options.firstMessageChunks !== undefined && options.openingChunks !== undefined) {
      throw new TypeError('Cannot supply both firstMessageChunks and openingChunks');
    }
    // Existing proxy opt-in; older servers only understand this spelling.
    if (options.transport === 'proxy' && (options.firstMessageChunks ?? options.openingChunks)) url.searchParams.set('opening_chunks', '1');
    if (options.source !== undefined && options.source !== null) {
      if (options.transport === 'direct') throw new Error('source requires the ACP proxy transport');
      url.searchParams.set('source', options.source);
    }
    this.target = { ...target, url: url.toString() };
  }
  static async connect(target: CodingAgentAcpTarget, options: CodingAgentAcpConnectOptions = {}): Promise<CodingAgentAcpClient> {
    const client = new CodingAgentAcpClient(target, options);
    try {
      if (options.signal?.aborted) throw new CodingAgentAcpConnectionError('ACP connect aborted');
      options.signal?.addEventListener('abort', client.onAbort, { once: true });
      await client.open();
      return client;
    } catch (error) { client.close(); throw error; }
  }
  get connected(): boolean { return this.ready && this.connection !== null && !this.closedFlag; }
  get closed(): boolean { return this.closedFlag; }
  get negotiatedProtocolVersion(): CodingAgentAcpProtocolVersion | null { return this.initializeValue ? 1 : null; }
  get initializeResponse(): acp.InitializeResponse | null { return this.initializeValue; }
  /** Agent selected by a managed platform dial. Never expose the authenticated URL. */
  get managedAgentId(): string | null {
    const url = new URL(this.target.url);
    const ids = url.searchParams.getAll('agent_id');
    return this.options.transport !== 'direct' && url.pathname.endsWith('/ws/acp') && ids.length === 1
      ? ids[0] : null;
  }
  get sessionIds(): string[] { return [...this.sessions.keys()]; }
  /** Latest native configuration advertised for an attached session. */
  sessionConfigOptions(sessionId: string): readonly acp.SessionConfigOption[] {
    return this.sessionConfig.get(sessionId)?.options ?? [];
  }
  // Only a notification for this session supersedes an outstanding reply.
  private retainConfigReply(sessionId: string, options: acp.SessionConfigOption[], started: number) {
    const observed = this.sessionConfig.get(sessionId)?.observed ?? 0;
    if (!this.closedFlag && observed <= started) this.sessionConfig.set(sessionId, { observed, options });
  }
  addUpdateListener(listener: (notification: acp.SessionNotification, legMeta?: unknown) => void): () => void {
    this.updateListeners.add(listener); return () => { this.updateListeners.delete(listener); };
  }
  /** Product evidence for this exact delivered notification, including buffered listeners. */
  firstMessageChunkFor(notification: acp.SessionNotification): FirstMessageChunk | undefined {
    return this.firstMessageChunks.get(notification);
  }
  /** @deprecated Use firstMessageChunkFor. */
  openingChunkFor(notification: acp.SessionNotification): SessionOpeningChunk | undefined {
    const notice = this.firstMessageChunkFor(notification);
    if (!notice) return;
    const { sessionId, seq, createdAt, firstMessageClaim } = notice;
    return { type: 'sessionOpeningChunk', sessionId, seq, createdAt, sessionOpening: firstMessageClaim };
  }
  addAttachmentListener(listener: (attachment: SessionAttachment | SessionFilePublication) => void): () => void {
    this.attachmentListeners.add(listener); return () => { this.attachmentListeners.delete(listener); };
  }
  addEncryptedAttachmentListener(listener: (attachment: EncryptedSessionAttachment) => void): () => void {
    this.encryptedAttachmentListeners.add(listener);
    return () => { this.encryptedAttachmentListeners.delete(listener); };
  }
  addArtifactListener(listener: (sessionId: string) => void): () => void {
    this.artifactListeners.add(listener); return () => { this.artifactListeners.delete(listener); };
  }

  addSnapshotListener(listener: (snapshot: SessionSnapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    return () => { this.snapshotListeners.delete(listener); };
  }
  addErrorListener(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener); return () => { this.errorListeners.delete(listener); };
  }
  addCloseListener(listener: (event: { code: number; reason: string }) => void): () => void {
    this.closeListeners.add(listener); return () => { this.closeListeners.delete(listener); };
  }
  setPermissionHandler(handler: PermissionHandler | null): void { this.permissionHandler = handler; }
  setElicitationHandler(handler: ElicitationHandler | null): void { this.elicitationHandler = handler; }
  waitConnected(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.connected) return Promise.resolve();
    if (this.closedFlag) return Promise.reject(this.terminalError ?? new CodingAgentAcpConnectionError('ACP client closed'));
    return new Promise((resolve, reject) => {
      const cleanup = () => { this.connectedWaiters.delete(waiter); signal?.removeEventListener('abort', abort); };
      const waiter = { resolve: () => { cleanup(); resolve(); }, reject: (error: Error) => { cleanup(); reject(error); } };
      const abort = () => waiter.reject(signal!.reason);
      this.connectedWaiters.add(waiter);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
  private diagnostic(event: CodingAgentAcpDiagnostic): void {
    callObserver(this.options.onDiagnostic, event);
  }
  private async observe<T>(stage: CodingAgentAcpStage, run: () => Promise<T>): Promise<T> {
    const operationId = ++this.nextDiagnosticOperation;
    const started = globalThis.performance.now();
    this.diagnostic({ stage, operationId, timestamp: Date.now(), elapsedMs: 0, phase: 'started' });
    try {
      const result = await run();
      this.diagnostic({ stage, operationId, timestamp: Date.now(), elapsedMs: Math.round(globalThis.performance.now() - started), phase: 'succeeded' });
      return result;
    } catch (error) {
      this.diagnostic({ stage, operationId, timestamp: Date.now(), elapsedMs: Math.round(globalThis.performance.now() - started), phase: 'failed', error: diagnosticError(error) });
      throw error;
    }
  }
  async newSession(options: FirstMessageOptions & { cwd?: string; mcpServers?: acp.McpServer[]; firstMessage?: string } = {}): Promise<acp.NewSessionResponse> {
    if (options.firstMessage !== undefined) {
      if (typeof options.firstMessage !== 'string') throw new TypeError('firstMessage must be a string');
      if (this.options.transport === 'direct') throw new Error('firstMessage requires the ACP proxy transport');
    }
    const cwd = await this.observe('cwd', async () => {
      const supplied = options.cwd ?? this.options.cwd;
      if (supplied !== undefined) return supplied;
      if (!this.options.resolveDefaultCwd) throw new CodingAgentAcpUnavailableError('session/new', 'supply cwd or a runtime path resolver');
      return this.options.resolveDefaultCwd();
    });
    // No composed defaults: the Hyper-ACP host hydrates the session MCP set
    // from pod launch env, so an unspecified list means "no client additions".
    const mcpServers = structuredClone(options.mcpServers ?? this.options.mcpServers ?? []);
    const params = {
      cwd, mcpServers, ...correlation(options),
    };
    if (options.firstMessage !== undefined) this.pendingFirstMessages.set(params, options.firstMessage);
    const started = this.configRevision;
    const result = await this.observe('new', () => this.request<acp.NewSessionResponse>('session/new', params));
    this.sessions.set(result.sessionId, { cwd, mcpServers });
    if (result.configOptions) this.retainConfigReply(result.sessionId, result.configOptions, started);
    return result;
  }
  async listSessions(options: { cwd?: string | null; cursor?: string | null } = {}): Promise<acp.ListSessionsResponse> {
    return this.observe('list', () => this.request('session/list', options));
  }
  /** Original cwd for resume/fork of a session: the tracked setup, then the
   *  peer catalog (`session/list` walk), and only as a last resort — when the
   *  catalog cannot resolve the session — the connection default. A configured
   *  default must never shadow the catalog: sessions not created by this
   *  client still resolve to their original cwd. */
  private async originalSessionCwd(sessionId: string): Promise<string> {
    const tracked = this.sessions.get(sessionId)?.cwd;
    if (tracked !== undefined) return tracked;
    try {
      return await this.sessionCwd(sessionId);
    } catch (error) {
      // sessionCwd keeps its exact semantics (it throws when untracked and
      // absent from the catalog); only that miss falls back to the default.
      if (this.options.cwd === undefined || !(error instanceof CodingAgentAcpUnavailableError)) throw error;
      return this.options.cwd;
    }
  }
  /** Exact tracked/catalog session cwd, without a launch/connection default fallback. */
  async sessionCwd(sessionId: string): Promise<string> {
    const tracked = this.sessions.get(sessionId);
    if (tracked) return tracked.cwd;
    return this.catalogSessionCwd(sessionId);
  }
  /** Exact peer catalog lookup, bypassing any prior caller-supplied cwd. */
  async catalogSessionCwd(sessionId: string): Promise<string> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.listSessions({ cursor });
      const entry = page.sessions.find(s => s.sessionId === sessionId);
      if (entry) return entry.cwd;
      cursor = page.nextCursor ?? undefined;
      if (cursor && seen.has(cursor)) throw new Error('session/list repeated a cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
    throw new CodingAgentAcpUnavailableError('session/list', 'original session cwd is unavailable');
  }
  async resumeSession(sessionId: string, options: { cwd?: string; mcpServers?: acp.McpServer[]; room?: boolean } = {}): Promise<acp.ResumeSessionResponse> {
    const previous = this.sessions.get(sessionId);
    const supplied = options.mcpServers ?? previous?.mcpServers ?? this.options.mcpServers;
    // Platform recovery resolves the original cwd only. Its MCP list is never
    // resent: the host rehydrates the session set from pod launch env, so a
    // default resume sends [] and explicit caller lists stay verbatim.
    const recovered = options.cwd === undefined && supplied === undefined
      ? await this.options.resolveSessionSetup?.(sessionId, options.room) : null;
    const mcpServers = structuredClone(supplied ?? []);
    const cwd = await this.observe('cwd', () => options.cwd !== undefined ? Promise.resolve(options.cwd)
      : recovered ? Promise.resolve(recovered.cwd) : this.originalSessionCwd(sessionId));
    const connection = this.connection, generation = this.generation;
    const started = this.configRevision;
    const result = await this.observe('resume', () => this.request<acp.ResumeSessionResponse>('session/resume', { sessionId, cwd, mcpServers }));
    if (connection !== this.connection || generation !== this.generation || this.closedFlag) throw new CodingAgentAcpConnectionError('ACP attachment interrupted');
    this.sessions.set(sessionId, { cwd, mcpServers });
    // Omission gives this attachment no catalog. Only a notification received
    // during resume can supersede it; never retain an older attachment's menu.
    this.retainConfigReply(sessionId, result.configOptions ?? [], started);
    return result;
  }
  async prompt(sessionId: string, prompt: string | acp.ContentBlock | acp.ContentBlock[],
    options: FirstMessageOptions & { encryptedLeg?: unknown } = {}): Promise<acp.PromptResponse> {
    const pending = { sessionId, controller: new AbortController() };
    this.pendingPrompts.add(pending);
    try {
      await this.waitConnected(pending.controller.signal);
      pending.controller.signal.throwIfAborted();
    } finally { this.pendingPrompts.delete(pending); }
    const blocks = typeof prompt === 'string' ? [{ type: 'text' as const, text: prompt }] : Array.isArray(prompt) ? prompt : [prompt];
    return this.observe('prompt', () => this.request<acp.PromptResponse>('session/prompt', {
      sessionId, prompt: blocks,
      ...correlation(options),
      // The second ratified `_meta` exception (the encrypted-leg record),
      // passed through opaquely — the SDK places it under the wire key and
      // never inspects it, exactly as the backend and hyper-acp preserve it.
      ...(options.encryptedLeg !== undefined ? { _meta: { [ENCRYPTED_LEG_META_KEY]: options.encryptedLeg } } : {}),
    }));
  }
  async cancel(sessionId: string): Promise<void> {
    for (const pending of this.pendingPrompts) {
      if (pending.sessionId === sessionId) pending.controller.abort(new Error('ACP prompt cancelled before delivery'));
    }
    await this.notify('session/cancel', { sessionId });
  }
  async closeSession(sessionId: string): Promise<void> { await this.request('session/close', { sessionId }); this.sessions.delete(sessionId); this.sessionConfig.delete(sessionId); }
  async deleteSession(sessionId: string): Promise<void> { await this.request('session/delete', { sessionId }); this.sessions.delete(sessionId); this.sessionConfig.delete(sessionId); }
  async unstableForkSession(sessionId: string, options: { cwd?: string; mcpServers?: acp.McpServer[] } = {}): Promise<ForkSessionResponse> {
    const cwd = options.cwd ?? await this.originalSessionCwd(sessionId);
    const mcpServers = structuredClone(options.mcpServers ?? this.sessions.get(sessionId)?.mcpServers ?? this.options.mcpServers ?? []);
    const result = await this.request<ForkSessionResponse>('session/fork', { sessionId, cwd, mcpServers });
    this.sessions.set(result.sessionId, { cwd, mcpServers });
    return result;
  }
  async setMode(sessionId: string, modeId: string): Promise<void> { await this.request('session/set_mode', { sessionId, modeId }); }
  async setConfigOption(params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse>;
  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<acp.SetSessionConfigOptionResponse>;
  async setConfigOption(...args: [acp.SetSessionConfigOptionRequest] | [string, string, string | boolean]): Promise<acp.SetSessionConfigOptionResponse> {
    const params = args.length === 1 ? args[0] : {
      sessionId: args[0], configId: args[1], value: args[2],
      ...(typeof args[2] === 'boolean' ? { type: 'boolean' as const } : {}),
    };
    const started = this.configRevision;
    const result = await this.request<acp.SetSessionConfigOptionResponse>('session/set_config_option', params);
    this.retainConfigReply(params.sessionId, result.configOptions, started);
    return result;
  }
  async setModel(sessionId: string, modelId: string): Promise<acp.SetSessionConfigOptionResponse> {
    const option = this.sessionConfigOptions(sessionId).find(o => o.category === 'model');
    if (!option) throw new CodingAgentAcpUnavailableError('session/set_config_option', 'no model configuration advertised');
    return this.setConfigOption(sessionId, option.id, modelId);
  }
  async unstableListProviders(): Promise<unknown> { return this.request('providers/list', {}); }
  async unstableSetProvider(params: SetProviderRequest): Promise<unknown> { return this.request('providers/set', params); }
  async unstableDisableProvider(params: DisableProviderRequest): Promise<unknown> { return this.request('providers/disable', params); }
  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    // `context()` throws before any frame is issued; such failures are
    // classified as pre-send (retryable) exactly like rs `require_connection`.
    const context = this.context();
    try {
      return await context.request<T>(method, params);
    } catch (error) {
      if (error instanceof acp.RequestError) throw new CodingAgentAcpRequestError(method, error.code, error.message, error.data, error);
      const classified = error instanceof CodingAgentAcpConnectionError || error instanceof CodingAgentSessionStartupError
        || error instanceof CodingAgentAcpAttachmentError || error instanceof CodingAgentAcpUnavailableError;
      // Once `session/prompt` was issued, a transport failure cannot prove the
      // frame was not delivered; classify delivery as uncertain. Other issued
      // requests fail pre-prompt from the caller's perspective and stay
      // retryable, mirroring rs's Retryable/AmbiguousDelivery split.
      if (error instanceof Error && !classified) {
        throw new CodingAgentAcpConnectionError(error.message, {
          promptInFlight: method === 'session/prompt',
          ...(error instanceof CodingAgentAcpConnectionError ? { code: error.code } : {}),
          ...(error.cause === undefined ? {} : { cause: error }),
        });
      }
      if (error instanceof CodingAgentAcpConnectionError && method === 'session/prompt' && !error.promptInFlight) {
        throw new CodingAgentAcpConnectionError(error.message, { code: error.code, promptInFlight: true, cause: error });
      }
      throw error;
    }
  }
  notify(method: string, params?: unknown): Promise<void> { return this.context().notify(method, params); }
  private context(): acp.ClientContext {
    if (!this.connection || this.closedFlag) throw this.terminalError ?? new CodingAgentAcpConnectionError('ACP connection unavailable');
    return this.connection.agent;
  }
  close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    ++this.generation;
    this.options.signal?.removeEventListener('abort', this.onAbort);
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.stopHeartbeat?.();
    const error = this.terminalError ?? new CodingAgentAcpConnectionError('ACP client closed; pending delivery is unresolved');
    this.pendingConnection?.close(error);
    this.connection?.close(error);
    this.connection = this.pendingConnection = null;
    for (const waiter of this.connectedWaiters) waiter.reject(error);
    this.connectedWaiters.clear();
    this.updateListeners.clear(); this.errorListeners.clear(); this.closeListeners.clear();
    this.sessionConfig.clear();
    this.permissionHandler = null;
    this.elicitationHandler = null;
  }
  private async open(reconnecting = false): Promise<void> {
    const generation = this.generation;
    const heartbeatEnabled = this.options.productHeartbeat === true && this.options.transport === 'proxy';
    let socket: WebSocketLike | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const stopHeartbeat = () => {
      if (heartbeat !== undefined) clearInterval(heartbeat);
      heartbeat = undefined;
      if (this.stopHeartbeat === stopHeartbeat) this.stopHeartbeat = null;
    };
    const closeInfo: { code?: number; reason: string } = { reason: '' };
    let socketOpened!: () => void;
    let socketFailed!: (error: Error) => void;
    let socketDidOpen = false;
    const opened = new Promise<void>((resolve, reject) => { socketOpened = resolve; socketFailed = reject; });
    void opened.catch(() => {});
    const WebSocketImpl = (NodeWebSocket ?? globalThis.WebSocket) as unknown as WebSocketConstructor;
    const diagnostic = (event: CodingAgentAcpDiagnostic) => this.diagnostic(event);
    const reportError = (error: Error) => {
      if (this.closedFlag || generation !== this.generation) return;
      for (const listener of [this.options.onError, ...this.errorListeners]) callObserver(listener, error);
    };
    const TrackedSocket = class {
      constructor(url: string, protocols?: string | string[], options?: { headers?: Record<string, string> }) {
        const ws = new WebSocketImpl(url, protocols, options) as WebSocketLike;
        socket = ws;
        const onOpen = () => { socketDidOpen = true; socketOpened(); };
        // Post-open the settled `opened` promise would discard these, so a
        // transport failure is reported to the error observers instead.
        const failed = (error: CodingAgentAcpConnectionError) => {
          if (socketDidOpen) reportError(error);
          else socketFailed(error);
        };
        const closed = (code?: number, reason = '') => {
          stopHeartbeat();
          closeInfo.code = code; closeInfo.reason = reason;
          if (!socketDidOpen) socketFailed(new CodingAgentAcpConnectionError('ACP socket closed before opening', { code }));
          diagnostic({ stage: 'transport', phase: 'closed', timestamp: Date.now(), code: code ?? null, reasonPresent: reason.length > 0 });
        };
        if (typeof ws.on === 'function') {
          ws.on('open', onOpen);
          ws.on('error', (error: unknown) => failed(new CodingAgentAcpConnectionError(socketDidOpen ? 'ACP socket failed' : 'ACP socket failed before opening', { cause: error })));
          ws.on('close', (...args: unknown[]) => closed(typeof args[0] === 'number' ? args[0] : undefined, String(args[1] ?? '')));
        } else {
          ws.addEventListener?.('open', onOpen);
          ws.addEventListener?.('error', (error: unknown) => failed(new CodingAgentAcpConnectionError(socketDidOpen ? 'ACP socket failed' : 'ACP socket failed before opening', { cause: error })));
          ws.addEventListener?.('close', (event: unknown) => { const e = event as { code: number; reason: string }; closed(e.code, e.reason); });
        }
        return ws;
      }
    } as unknown as WebSocketConstructor;
    const app = acp.client({ name: this.options.clientInfo?.name ?? 'hypercli-ts-sdk' });
    app.onRequest('elicitation/create', context => {
      const handler = this.elicitationHandler ?? this.options.onElicitationRequest;
      if (!handler) throw new acp.RequestError(-32603, 'No elicitation responder');
      return handler(context.params, context.signal);
    });
    app.onRequest('session/request_permission', context => {
      const handler = this.permissionHandler ?? this.options.onPermissionRequest;
      return handler ? handler(context.params, context.signal) : { outcome: { outcome: 'cancelled' as const } };
    });
    const sessionUpdate = (notification: acp.SessionNotification, legMeta?: unknown) => {
      if (this.closedFlag || generation !== this.generation) return;
      if (notification.update.sessionUpdate === 'config_option_update') {
        this.sessionConfig.set(notification.sessionId, { observed: ++this.configRevision, options: notification.update.configOptions });
      }
      for (const listener of [this.options.onUpdate, ...this.updateListeners]) {
        callObserver(listener, notification, legMeta);
      }
    };
    const productAttachment = (attachment: SessionAttachment | SessionFilePublication | EncryptedSessionAttachment) => {
      if (this.closedFlag || generation !== this.generation) return;
      if ('enc' in attachment) {
        for (const listener of this.encryptedAttachmentListeners) callObserver(listener, attachment);
      } else {
        for (const listener of this.attachmentListeners) callObserver(listener, attachment);
      }
    };
    const artifactPublished = (sessionId: string) => {
      if (this.closedFlag || generation !== this.generation) return;
      for (const listener of this.artifactListeners) callObserver(listener, sessionId);
    };
    const productSnapshot = (snapshot: SessionSnapshot) => {
      if (this.closedFlag || generation !== this.generation) return;
      for (const listener of this.snapshotListeners) callObserver(listener, snapshot);
    };
    const connection = await this.observe('connect', async () => {
      const stream = createWebSocketStream(this.target.url, {
        WebSocket: TrackedSocket, cookieStore: this.cookieStore,
        headers: this.target.token ? { Authorization: `Bearer ${this.target.token}` } : undefined,
      });
      let nextFirstMessage: FirstMessageChunk | undefined;
      const receiveFirstMessages = this.options.transport === 'proxy' && (this.options.firstMessageChunks ?? this.options.openingChunks);
      const firstMessageChunks = this.firstMessageChunks;
      const pendingFirstMessages = this.pendingFirstMessages;
      const writer = stream.writable.getWriter();
      const writable = new globalThis.WritableStream({
        async write(frame) {
          if (frame && typeof frame === 'object' && 'method' in frame && frame.method === 'session/new'
              && 'params' in frame && frame.params && typeof frame.params === 'object') {
            const text = pendingFirstMessages.get(frame.params);
            if (text !== undefined) {
              pendingFirstMessages.delete(frame.params);
              await writer.write({ type: 'firstMessage', text } as unknown as acp.AnyMessage);
            }
          }
          await writer.write(frame);
        },
        close() { return writer.close(); },
        abort(reason) { return writer.abort(reason); },
      });
      const pending = app.connect({ ...stream, writable,
        // Upstream's active-session router validates an exhaustive update union.
        // Forward notifications untouched; RPCs/callbacks remain SDK-owned.
        readable: stream.readable.pipeThrough(new globalThis.TransformStream({ transform(frame, controller) {
          if (heartbeatEnabled && frame && typeof frame === 'object'
              && Object.keys(frame).length === 1 && 'event' in frame && frame.event === 'pong') return;
          const firstMessage = nextFirstMessage;
          nextFirstMessage = undefined;
          if (frame && typeof frame === 'object' && 'type' in frame
              && (frame.type === 'firstMessageChunk' || frame.type === 'sessionOpeningChunk')) {
            const notice = frame as unknown as FirstMessageChunk | SessionOpeningChunk;
            const claim = notice.type === 'firstMessageChunk' ? notice.firstMessageClaim : notice.sessionOpening;
            if (receiveFirstMessages && !('firstMessageClaim' in notice && 'sessionOpening' in notice)
                && typeof notice.sessionId === 'string' && typeof notice.createdAt === 'string'
                && typeof claim?.attemptId === 'string' && claim.attemptId && Number.isSafeInteger(claim.claimSeq)
                && claim.claimSeq > 0 && Number.isSafeInteger(notice.seq) && notice.seq > claim.claimSeq) {
              const { sessionId, seq, createdAt } = notice;
              nextFirstMessage = { type: 'firstMessageChunk', sessionId, seq, createdAt, firstMessageClaim: claim };
            }
            return;
          }
          if (frame && typeof frame === 'object' && 'type' in frame && frame.type === 'sessionStartupError') {
            const failure = frame as unknown as { requestId?: unknown; error?: { code?: unknown; message?: unknown } };
            if ((typeof failure.requestId === 'string' || typeof failure.requestId === 'number')
                && failure.error?.code === 'unavailable' && typeof failure.error.message === 'string') {
              rejectStartup(pending, failure.requestId, failure.error.message);
            }
            return;
          }
          if (frame && typeof frame === 'object' && 'type' in frame && frame.type === 'sessionSnapshot') {
            const snapshot = frame as unknown as SessionSnapshot;
            if (typeof snapshot.sessionId === 'string'
                && (snapshot.fingerprint === null || typeof snapshot.fingerprint === 'string')) {
              productSnapshot(snapshot);
            }
            return;
          }
          if (frame && typeof frame === 'object' && 'type' in frame && frame.type === 'artifactPublished') {
            if ('sessionId' in frame && typeof frame.sessionId === 'string') artifactPublished(frame.sessionId);
            return;
          }
          if (frame && typeof frame === 'object' && 'type' in frame && frame.type === 'attachment') {
            if ('enc' in frame || '_meta' in frame) {
              const encrypted = frame as unknown as EncryptedSessionAttachment;
              if (!('file' in frame) && typeof encrypted.enc === 'string' &&
                  encrypted._meta?.[ENCRYPTED_LEG_META_KEY]) productAttachment(encrypted);
              return;
            }
            const attachment = sessionAttachment(frame);
            if (attachment) productAttachment(attachment);
            return;
          }
          if (frame && typeof frame === 'object' && 'method' in frame && frame.method === 'session/update' && !('id' in frame)) {
            const notification = frame.params as acp.SessionNotification;
            if (firstMessage && notification.sessionId === firstMessage.sessionId && notification.update?.sessionUpdate === 'agent_message_chunk'
                && notification.update.content.type === 'text') firstMessageChunks.set(notification, firstMessage);
            // The frame-level `_meta` leg record rides to the listener as an
            // optional second argument (the historical one-arg contract is
            // unchanged for listeners that ignore it).
            const legMeta = (frame as { _meta?: Record<string, unknown> })._meta?.[ENCRYPTED_LEG_META_KEY];
            sessionUpdate(notification, legMeta);
          } else controller.enqueue(frame);
        } })),
      });
      this.pendingConnection = pending;
      void pending.closed.then(() => socketFailed(new CodingAgentAcpConnectionError('ACP connection closed before opening')));
      try { await opened; return pending; }
      catch (error) { pending.close(error instanceof Error ? error : undefined); throw error; }
    });
    this.pendingConnection = connection;
    void connection.closed.then(() => {
      stopHeartbeat();
      if (this.closedFlag || this.connection !== connection) return;
      this.connection = null;
      this.ready = false;
      ++this.generation;
      this.scheduleReconnect(closeInfo.code ?? 1006, closeInfo.reason);
    });
    try {
      const response = await this.observe('initialize', () => connection.agent.request('initialize', {
        protocolVersion: 1, clientCapabilities: this.options.clientCapabilities ?? {}, clientInfo: { name: this.options.clientInfo?.name ?? 'hypercli-ts-sdk', version: this.options.clientInfo?.version ?? '' },
      }));
      if (response.protocolVersion !== 1) throw new CodingAgentAcpConnectionError('ACP peer did not select v1');
      if (this.closedFlag || generation !== this.generation) throw new CodingAgentAcpConnectionError('ACP connect aborted');
      this.initializeValue = response;
      this.connection = connection;
      if (heartbeatEnabled) {
        this.stopHeartbeat?.();
        this.stopHeartbeat = stopHeartbeat;
        heartbeat = setInterval(() => {
          if (this.closedFlag || this.connection !== connection || socket?.readyState !== 1) return;
          try { socket.send('{"event":"ping"}'); }
          catch { /* A send/close race never authorizes socket recycling. */ }
        }, 15_000);
      }
      if (!reconnecting) this.markReady();
    } catch (error) { connection.close(error instanceof Error ? error : undefined); throw error; }
    finally { if (this.pendingConnection === connection) this.pendingConnection = null; }
  }
  private markReady(): void {
    this.ready = true;
    for (const waiter of this.connectedWaiters) waiter.resolve();
    this.connectedWaiters.clear();
  }
  private scheduleReconnect(code: number, reason: string): void {
    if (this.closedFlag) return;
    if (this.options.reconnect === false || TERMINAL_CODES.has(code) || this.failures >= ACP_RECONNECT_DELAYS_MS.length) {
      this.terminalError = new CodingAgentAcpConnectionError('ACP connection closed', { code });
      const listeners = [...this.closeListeners];
      this.close();
      for (const listener of [this.options.onClose, ...listeners]) callObserver(listener, { code, reason });
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.open(true).then(async () => {
        const connection = this.connection, generation = this.generation;
        const ownsConnection = () => !this.closedFlag && connection === this.connection && generation === this.generation;
        this.failures = 0;
        try { await this.options.onReconnect?.(); }
        catch (error) {
          const failure = error instanceof Error ? error : new CodingAgentAcpConnectionError('ACP reconnect callback failed', { cause: error });
          if (ownsConnection()) for (const listener of [this.options.onError, ...this.errorListeners]) callObserver(listener, failure);
        }
        for (const [sid, setup] of this.sessions) {
          if (!ownsConnection()) return;
          try { await this.resumeSession(sid, { cwd: setup.cwd }); }
          catch (error) {
            if (!ownsConnection()) return;
            if (!(error instanceof CodingAgentAcpRequestError) && !(error instanceof CodingAgentSessionStartupError)) {
              connection?.close(error instanceof Error ? error : undefined);
              return;
            }
            this.sessions.delete(sid);
            const gap = new CodingAgentAcpAttachmentError(sid, error.message, { cause: error });
            for (const waiter of this.connectedWaiters) waiter.reject(gap);
            this.connectedWaiters.clear();
            for (const listener of [this.options.onError, ...this.errorListeners]) callObserver(listener, gap);
          }
        }
        if (ownsConnection()) this.markReady();
      }, () => this.scheduleReconnect(code, reason));
    }, ACP_RECONNECT_DELAYS_MS[this.failures++]);
  }
}
