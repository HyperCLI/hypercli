/**
 * Session files — durable, published conversation file metadata and transfers.
 *
 * Backend surface (PLAN.files.md): every published file of a platform session
 * is visible to every current member through the agents gateway under
 * `/sessions/{id}/files`. `stat` and `list` read the same committed metadata;
 * `upload` returns only after the Backend commits the publication (a staged
 * draft is not a publication); `tomd`/`summarize` are the only operations that
 * queue conversion or summarization; `share` mints an expiring public link as
 * a deliberate user action. Listing pages carry a listing `generation` that
 * pagination must echo for a run to count as complete.
 *
 * Wire DTOs are snake_case; client records are camelCase (the sessions.ts
 * `pick()` convention). Every DTO parse is strict — a malformed payload is a
 * contract change and throws a loud `TypeError`.
 */
import type { HTTPClient } from './http.js';
import { checkUploadSize, SESSION_FILE_MAX_BYTES } from './file-limits.js';

/** The five independent processing states, shared by `tomd_status` and `summary_status`. */
export type SessionFileProcessingState = 'notrun' | 'queued' | 'running' | 'errored' | 'done';

/** Exactly one of the verified uploader's identities (never both, never neither). */
export type SessionFileUploader = { userId: string; agentId?: never } | { agentId: string; userId?: never };

/** File metadata for one immutable revision of a session file (backend `stat`). */
export interface SessionFileStat {
  memberUrl?: string;
  sessionId: string;
  fileId: string;
  revisionId: string;
  /** Session-relative logical path of this revision. */
  path: string;
  /** Original file name at upload, independent of the current path. */
  filename: string;
  contentType: string | null;
  sizeBytes: number;
  /** Lowercase hex SHA-256 of the original bytes. */
  sha256: string;
  uploadedBy: SessionFileUploader;
  createdAt: string | null;
  uploadedAt: string | null;
  publishedAt: string | null;
  deletedAt: string | null;
  /** Last content or path change; reads and processing never move it. */
  modifiedAt: string | null;
  summary: string | null;
  keywords: string[];
  summaryMd: string | null;
  keywordsMd: string | null;
  summaryStatus: SessionFileProcessingState;
  summarizedAt: string | null;
  tomdStatus: SessionFileProcessingState;
  /** Committed ordered Markdown part count; null until a manifest commits. */
  partCount: number | null;
}

/** Metadata retained after deletion. */
export interface SessionFileTombstone {
  sessionId: string;
  fileId: string;
  path: string;
  createdAt: string;
  modifiedAt: string;
  deletedAt: string;
}

/** One page of the session file listing; the generation pins the listing snapshot. */
export interface SessionFilePage {
  items: SessionFileStat[];
  /** Opaque server cursor for the next page; null when exhausted. */
  nextCursor: string | null;
  hasMore: boolean;
  /** Listing snapshot identity; pagination must echo the first page's value. */
  generation: string;
}

/** Resolve a file by current path or by immutable file id, never both. */
export type SessionFileSelector = { path: string; fileId?: never } | { fileId: string; path?: never };

export interface SessionFileListOptions {
  /** Directory-boundary prefix match, preserved exactly once. */
  prefix?: string;
  /** Only revisions with `summaryStatus === 'done'`. */
  summarized?: boolean;
  /** UTC RFC 3339 timestamp, or a duration (`24h`, `30m`, `90s`, `7d`) resolved once client-side. */
  modifiedSince?: string;
  sort?: 'modified';
  desc?: boolean;
  limit?: number;
  cursor?: string | null;
}

export interface SessionFileUploadOptions {
  /** Deduplication key for publication retries; generated when omitted. */
  requestId?: string;
  /** Overrides the upload filename (the original name is kept separately). */
  filename?: string;
  contentType?: string;
}

export interface SessionFileShareOptions {
  /** Link lifetime in seconds; defaults to 24 hours on the server, capped at seven days. */
  ttlSeconds?: number;
  partNumber?: number;
}

export interface SessionFileTask {
  sessionId: string;
  requestId: string;
  revisionId: string;
  kind: 'tomd' | 'summary';
  status: SessionFileProcessingState;
  replay: boolean;
}

export interface SessionFileWithdrawal {
  shareId: string;
  withdrawn: true;
  withdrawnAt: string;
}

/** A minted public link. Deliberate output: keep it out of ordinary metadata. */
export interface SessionFileShare {
  shareId: string;
  revisionId: string;
  partNumber: number | null;
  url: string;
  expiresAt: string;
}

const PROCESSING_STATES: readonly SessionFileProcessingState[] = ['notrun', 'queued', 'running', 'errored', 'done'];
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DURATION = /^(\d{1,10})([dhms])$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Match the storage basename exactly, before any URL parser can normalize
// credentials, dot segments, escaping or ports. Never rebuild the request URL.
function memberLocation(origin: string, stat: SessionFileStat, value: unknown): string {
  const prefix = `${origin}/file-content/member/`;
  const object = typeof value === 'string' ? value.slice(prefix.length, prefix.length + 36) : '';
  const basename = stat.filename.split(/[/\\]/).pop()?.replace(/^[ .]+|[ .]+$/g, '') || 'file';
  const encoded = encodeURIComponent(basename).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  if (!UUID.test(object) || value !== `${prefix}${object}/${encoded}?session_id=${stat.sessionId}`) {
    throw new TypeError('Invalid session file location');
  }
  return value;
}

async function verifiedBody(response: Response, stat: SessionFileStat, current: () => void): Promise<Uint8Array> {
  const length = response.headers.get('content-length');
  const reader = response.body?.getReader();
  try {
    current();
    if (response.status !== 200 || response.redirected || response.headers.has('content-range') ||
        (length !== null && length !== String(stat.sizeBytes)) || (!reader && stat.sizeBytes)) {
      throw new Error('Incomplete session file download');
    }
    const bytes = new Uint8Array(stat.sizeBytes);
    let offset = 0;
    while (reader) {
      const { done, value } = await reader.read();
      current();
      if (done) break;
      if (value.length > bytes.length - offset) throw new Error('Excess session file data');
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== bytes.length || await sha256Hex(bytes) !== stat.sha256) throw new Error('Invalid session file data');
    current();
    return bytes;
  } finally {
    void reader?.cancel().catch(() => {});
  }
}

function pick<T>(row: Record<string, unknown>, snake: string, camel: string): T | undefined {
  const value = row[snake] ?? row[camel];
  return value as T | undefined;
}

function requireText(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`Invalid session file ${what}`);
  return value;
}

function nullableTimestamp(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !RFC3339.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`Invalid session file ${what}`);
  }
  return value;
}

function processingState(value: unknown, what: string): SessionFileProcessingState {
  if (typeof value !== 'string' || !PROCESSING_STATES.includes(value as SessionFileProcessingState)) {
    throw new TypeError(`Invalid session file ${what}`);
  }
  return value as SessionFileProcessingState;
}

function uploaderFromWire(value: unknown): SessionFileUploader {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Invalid session file uploaded_by');
  const row = value as Record<string, unknown>;
  const userId = pick<string>(row, 'user_id', 'userId');
  const agentId = pick<string>(row, 'agent_id', 'agentId');
  const keys = Object.keys(row).filter(key => ['user_id', 'userId', 'agent_id', 'agentId'].includes(key));
  if (keys.length !== 1) throw new TypeError('Invalid session file uploaded_by');
  if (typeof userId === 'string' && userId) return { userId };
  if (typeof agentId === 'string' && agentId) return { agentId };
  throw new TypeError('Invalid session file uploaded_by');
}

function tombstone(row: Record<string, unknown>, sessionId: string, selector: SessionFileSelector): SessionFileTombstone {
  const fileId = requireText(row.file_id, 'file_id');
  const path = requireText(row.path, 'path');
  checkedRelativePath(path);
  if (!UUID.test(fileId) || row.session_id !== sessionId || Object.keys(row).length !== 6 ||
      (selector.fileId !== undefined && fileId !== selector.fileId) ||
      (selector.path !== undefined && path !== selector.path)) throw new TypeError('Invalid session file tombstone');
  const stamp = (key: string) => requireText(nullableTimestamp(row[key], key), key);
  return { sessionId, fileId, path, createdAt: stamp('created_at'), modifiedAt: stamp('modified_at'), deletedAt: stamp('deleted_at') };
}

function statFromWire(row: Record<string, unknown>): SessionFileStat {
  if (row.deleted_at != null || row.deletedAt != null) throw new TypeError('Session file deleted');
  const keywords = pick<unknown>(row, 'keywords', 'keywords');
  const sizeBytes = pick<unknown>(row, 'size_bytes', 'sizeBytes');
  const partCount = pick<unknown>(row, 'part_count', 'partCount');
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new TypeError('Invalid session file size_bytes');
  }
  if (!(partCount === undefined || partCount === null ||
      (typeof partCount === 'number' && Number.isSafeInteger(partCount) && partCount >= 0))) {
    throw new TypeError('Invalid session file part_count');
  }
  const stat: SessionFileStat = {
    sessionId: requireText(pick<unknown>(row, 'session_id', 'sessionId'), 'session_id'),
    fileId: requireText(pick<unknown>(row, 'file_id', 'fileId'), 'file_id'),
    revisionId: requireText(pick<unknown>(row, 'revision_id', 'revisionId'), 'revision_id'),
    path: requireText(row.path, 'path'),
    filename: requireText(row.filename, 'filename'),
    contentType: pick<string>(row, 'content_type', 'contentType') ?? null,
    sizeBytes,
    sha256: (() => {
      const sha = pick<unknown>(row, 'sha256', 'sha256');
      if (typeof sha !== 'string' || !HEX64.test(sha)) throw new TypeError('Invalid session file sha256');
      return sha;
    })(),
    uploadedBy: uploaderFromWire(row.uploaded_by ?? row.uploadedBy),
    createdAt: nullableTimestamp(pick<unknown>(row, 'created_at', 'createdAt'), 'created_at'),
    uploadedAt: nullableTimestamp(pick<unknown>(row, 'uploaded_at', 'uploadedAt'), 'uploaded_at'),
    publishedAt: nullableTimestamp(pick<unknown>(row, 'published_at', 'publishedAt'), 'published_at'),
    deletedAt: nullableTimestamp(pick<unknown>(row, 'deleted_at', 'deletedAt'), 'deleted_at'),
    modifiedAt: nullableTimestamp(pick<unknown>(row, 'modified_at', 'modifiedAt'), 'modified_at'),
    summary: pick<string>(row, 'summary', 'summary') ?? null,
    keywords: (() => {
      if (keywords === undefined || keywords === null) return [];
      if (!Array.isArray(keywords)) throw new TypeError('Invalid session file keywords');
      return keywords.map((keyword) => requireText(keyword, 'keywords'));
    })(),
    summaryMd: pick<string>(row, 'summary_md', 'summaryMd') ?? null,
    keywordsMd: pick<string>(row, 'keywords_md', 'keywordsMd') ?? null,
    summaryStatus: processingState(pick<unknown>(row, 'summary_status', 'summaryStatus'), 'summary_status'),
    summarizedAt: nullableTimestamp(pick<unknown>(row, 'summarized_at', 'summarizedAt'), 'summarized_at'),
    tomdStatus: processingState(pick<unknown>(row, 'tomd_status', 'tomdStatus'), 'tomd_status'),
    partCount: typeof partCount === 'number' ? partCount : null,
  };
  if (row.member_url !== undefined) {
    const origin = String(row.member_url).startsWith('https://files.dev.hypercli.com/')
      ? 'https://files.dev.hypercli.com' : 'https://files.hypercli.com';
    stat.memberUrl = memberLocation(origin, stat, row.member_url);
  }
  return stat;
}

function pageFromWire(payload: unknown): SessionFilePage {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload) || !Array.isArray((payload as { items?: unknown }).items)) {
    throw new TypeError('Invalid session file page');
  }
  const row = payload as Record<string, unknown>;
  const cursor = pick<unknown>(row, 'next_cursor', 'nextCursor');
  const more = pick<unknown>(row, 'has_more', 'hasMore');
  if (!('next_cursor' in row || 'nextCursor' in row) || !(more === true || more === false) ||
      !(cursor === undefined || cursor === null || (typeof cursor === 'string' && cursor.length > 0)) ||
      more !== Boolean(cursor) || (more && !(row.items as unknown[]).length)) {
    throw new TypeError('Invalid session file page');
  }
  return {
    items: (row.items as unknown[]).map(item => statFromWire(item as Record<string, unknown>)),
    nextCursor: typeof cursor === 'string' && cursor ? cursor : null,
    hasMore: more === true,
    generation: requireText(row.generation, 'generation'),
  };
}

/** Resolve `--modified-since` once per listing: RFC 3339 passes through, durations become a cutoff. */
export function resolveSessionFileModifiedSince(value: string | undefined, now: () => Date = () => new Date()): string | undefined {
  if (value === undefined) return undefined;
  if (RFC3339.test(value) && Number.isFinite(Date.parse(value))) return value;
  const match = DURATION.exec(value);
  if (!match) throw new TypeError('Invalid modified-since: pass a UTC RFC 3339 timestamp or a duration like 24h');
  const amount = Number(match[1]);
  const unitMs = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 }[match[2] as 'd' | 'h' | 'm' | 's'];
  return new Date(now().getTime() - amount * unitMs).toISOString();
}

type TaskOptions = { revisionId?: string; requestId?: string };

function checkReceipt(row: Record<string, unknown>, sessionId: string, requestId: string): asserts row is Record<string, unknown> & { replay: boolean } {
  if (!row || row.session_id !== sessionId || row.request_id !== requestId || typeof row.replay !== 'boolean') {
    throw new TypeError('Invalid session file request receipt');
  }
}

function selectorParams(selector: SessionFileSelector, revisionId?: string): Record<string, string> {
  const params: Record<string, string> = {};
  if (selector.path !== undefined && selector.fileId !== undefined) {
    throw new TypeError('Pass exactly one of path or fileId');
  }
  if (selector.path !== undefined) {
    checkedRelativePath(selector.path);
    params.path = selector.path;
  } else if (selector.fileId !== undefined) {
    if (!selector.fileId) throw new TypeError('Invalid session file id');
    params.file_id = selector.fileId;
  } else {
    throw new TypeError('Pass exactly one of path or fileId');
  }
  if (revisionId !== undefined) {
    if (!revisionId) throw new TypeError('Invalid session file revision');
    params.revision_id = revisionId;
  }
  return params;
}

/**
 * Session file metadata and transfers on the agents gateway base. The CLI and
 * MCP surfaces are thin projections of these methods.
 */
export class SessionFilesAPI {
  constructor(
    private readonly http: Pick<HTTPClient, 'get' | 'getStream' | 'base' | 'credential'> &
      Partial<Pick<HTTPClient, 'post' | 'postRaw' | 'delete'>>,
  ) {}

  /** Whether this revision carries a committed summary. Derived, never a second stored flag. */
  isSummarized(stat: SessionFileStat): boolean {
    return stat.summaryStatus === 'done';
  }

  /**
   * Resolve one file's committed metadata by current path or file id — even
   * when it has never been synced locally. Never downloads bytes, mints a
   * link, or starts conversion or summarization.
   */
  async stat(sessionId: string, selector: SessionFileSelector, options: { revisionId?: string } = {}): Promise<SessionFileStat> {
    const stat = await this.metadata(sessionId, selector, options);
    if (!('revisionId' in stat)) throw new TypeError('Session file deleted');
    return stat;
  }

  async delete(sessionId: string, fileId: string): Promise<SessionFileTombstone> {
    if (!this.http.delete || !UUID.test(sessionId) || !UUID.test(fileId)) throw new TypeError('Invalid session file deletion');
    const row = await this.http.delete<Record<string, unknown>>(`/sessions/${sessionId}/files/${fileId}`,
      undefined, { singleTransmission: true, expectedStatus: 200 });
    return tombstone(row, sessionId, { fileId });
  }

  async metadata(sessionId: string, selector: SessionFileSelector, options: { revisionId?: string; signal?: AbortSignal } = {}):
    Promise<SessionFileStat | SessionFileTombstone> {
    const { revisionId, signal } = options;
    const row = await this.http.get(`/sessions/${encodeURIComponent(sessionId)}/files/stat`, selectorParams(selector, revisionId),
      { retries: 1, expectedStatus: 200, redirect: 'error', cache: 'no-store', signal });
    if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new TypeError('Invalid session file stat');
    if (row.deleted_at != null && revisionId === undefined) return tombstone(row, sessionId, selector);
    const stat = statFromWire(row as Record<string, unknown>);
    if (stat.sessionId !== sessionId || (selector.path !== undefined && stat.path !== selector.path) ||
        (selector.fileId !== undefined && stat.fileId !== selector.fileId) ||
        (revisionId !== undefined && stat.revisionId !== revisionId)) {
      throw new TypeError('Mismatched session file stat');
    }
    return stat;
  }

  /** Reauthorize and verify a listing's immutable original. The member URL
   * stays private to this operation and is never used as an API base. */
  async readMemberOriginal(
    sessionId: string,
    pin: Pick<SessionFileStat, 'fileId' | 'revisionId' | 'filename' | 'sizeBytes' | 'sha256'>,
    options: { signal?: AbortSignal; isCurrent?: () => boolean } = {},
  ): Promise<Uint8Array> {
    const origin = this.http.base === 'https://api.dev.hypercli.com/agents' ? 'https://files.dev.hypercli.com'
      : this.http.base === 'https://api.hypercli.com/agents' ? 'https://files.hypercli.com' : null;
    const { fileId, revisionId, filename, sizeBytes, sha256 } = pin;
    const credential = this.http.credential;
    if (!origin || !credential || !UUID.test(sessionId) || !fileId || !revisionId ||
        !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > SESSION_FILE_MAX_BYTES || !HEX64.test(sha256)) {
      throw new TypeError('Invalid session file request');
    }
    const signal = options.signal;
    const current = () => {
      if (signal?.aborted || credential !== this.http.credential || (options.isCurrent && !options.isCurrent())) {
        throw new Error('Session file selection changed');
      }
    };
    current();
    try {
      const stat = await this.metadata(sessionId, { fileId }, { revisionId, signal });
      current();
      if (!('revisionId' in stat) || stat.filename !== filename || stat.sizeBytes !== sizeBytes || stat.sha256 !== sha256) {
        throw new Error('Session file changed');
      }
      const url = memberLocation(origin, stat, stat.memberUrl);
      const request = {
        headers: { Authorization: `Bearer ${credential}` }, redirect: 'error', credentials: 'omit',
        referrerPolicy: 'no-referrer', cache: 'no-store', signal,
      } as const;
      const response = await fetch(url, request);
      return await verifiedBody(response, stat, current);
    } catch {
      // Transport exceptions and server error bodies can include private URLs.
      throw new Error('Could not verify session file');
    }
  }

  /** One authorized listing page. Filters and ordering apply across the whole listing before pagination. */
  async list(sessionId: string, options: SessionFileListOptions = {}): Promise<SessionFilePage> {
    if (options.sort !== undefined && options.sort !== 'modified') throw new TypeError("sort must be 'modified'");
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1000)) {
      throw new TypeError('Invalid session file limit');
    }
    const params: Record<string, string | number> = {};
    if (options.prefix !== undefined) {
      if (!options.prefix) throw new TypeError('Invalid session file prefix');
      params.prefix = options.prefix.replace(/\/$/, '');
      checkedRelativePath(params.prefix);
    }
    if (options.summarized === true) params.summarized = 'true';
    const modifiedSince = resolveSessionFileModifiedSince(options.modifiedSince);
    if (modifiedSince !== undefined) params.modified_since = modifiedSince;
    if (options.sort !== undefined) params.sort = options.sort;
    if (options.desc === true) params.descending = 'true';
    if (options.limit !== undefined) params.limit = options.limit;
    if (options.cursor) params.cursor = options.cursor;
    const query = new URLSearchParams(Object.entries(params).map(([key, value]): [string, string] => [key, String(value)]));
    const path = `/sessions/${encodeURIComponent(sessionId)}/files`;
    const payload = await this.http.getStream(query.size ? `${path}?${query}` : path, async response => {
      if (response.status !== 200 || response.redirected || response.headers.has('content-range')) {
        throw new TypeError('Incomplete session file listing');
      }
      return response.json();
    });
    const page = pageFromWire(payload);
    if (page.items.some(item => item.sessionId !== sessionId || !withinPrefix(item.path, options.prefix))) {
      throw new TypeError('Invalid session file listing: foreign session or prefix');
    }
    return page;
  }

  /**
   * Publish a local file at a session-relative destination. Returns only the
   * publication-committed metadata; a staged draft never resolves this
   * promise. `requestId` deduplicates retries of the same publication.
   */
  async upload(sessionId: string, localPath: string, destPath: string, options: SessionFileUploadOptions = {}): Promise<SessionFileStat> {
    // Node-only: keep this module browser-importable by loading fs lazily
    // with an opaque specifier so browser bundles skip these imports.
    const fs = await SessionFilesAPI.loadNodeBuiltin<typeof import('node:fs')>('node:fs');
    const path = await SessionFilesAPI.loadNodeBuiltin<typeof import('node:path')>('node:path');
    checkUploadSize(fs.statSync(localPath).size, 'session');
    const content = fs.readFileSync(localPath);
    const filename = options.filename ?? path.basename(localPath);
    return this.uploadBytes(sessionId, content, destPath, { ...options, filename });
  }

  /**
   * Publish in-memory bytes at a session-relative destination. Same
   * publication-commit and requestId-dedup contract as `upload`.
   */
  async uploadBytes(
    sessionId: string,
    content: Uint8Array,
    destPath: string,
    options: SessionFileUploadOptions = {},
  ): Promise<SessionFileStat> {
    return this.transfer(sessionId, content, destPath, options, 'publish');
  }

  /** Commit a DM user's file without a chat message. Retry with the same
   * requestId and payload. Never substitute ordinary publication. */
  async uploadCatalogBytes(
    sessionId: string,
    content: Uint8Array,
    destPath: string,
    options: SessionFileUploadOptions & { isCurrent?: () => boolean } = {},
  ): Promise<SessionFileStat> {
    return this.transfer(sessionId, content, destPath, options, 'publish-catalog', options.isCurrent);
  }

  private async transfer(
    sessionId: string, content: Uint8Array, destPath: string, options: SessionFileUploadOptions,
    operation: 'publish' | 'publish-catalog', isCurrent?: () => boolean,
  ): Promise<SessionFileStat> {
    if (!this.http.postRaw || !this.http.post) throw new Error('Session file upload requires a writable HTTP client');
    checkUploadSize(content.byteLength, 'session');
    checkedRelativePath(destPath);
    const requestId = SessionFilesAPI.requestId(options.requestId);
    const filename = options.filename ?? defaultUploadFilename(destPath);
    const contentType = options.contentType ?? 'application/octet-stream';
    const query = new URLSearchParams({ path: destPath, request_id: requestId, filename, content_type: contentType });
    const bytes = new Uint8Array(content);
    const digest = await sha256Hex(bytes);
    if (isCurrent && !isCurrent()) throw new Error('Session file selection changed');
    const draft = await this.http.postRaw<Record<string, unknown>>(
      `/sessions/${encodeURIComponent(sessionId)}/files/upload?${query}`, bytes, 'application/octet-stream',
      { singleTransmission: true, expectedStatus: 202 });
    checkReceipt(draft, sessionId, requestId);
    if (typeof draft.published !== 'boolean' || (draft.published && draft.replay !== true) ||
        draft.path !== destPath || draft.filename !== filename ||
        draft.content_type !== contentType || draft.size_bytes !== bytes.length || draft.sha256 !== digest ||
        !nullableTimestamp(draft.expires_at, 'expires_at')) throw new TypeError('Invalid session file draft');
    const stat = await this.commit(sessionId, requestId, destPath, operation, isCurrent);
    if (stat.sha256 !== digest || stat.sizeBytes !== bytes.length || stat.filename !== filename || stat.contentType !== contentType) {
      throw new TypeError('Mismatched session file publication');
    }
    return stat;
  }

  /** Retry publication with the original request identity, without re-staging. */
  async publish(sessionId: string, requestId: string, expectedPath?: string): Promise<SessionFileStat> {
    return this.commit(sessionId, requestId, expectedPath, 'publish');
  }

  private async commit(
    sessionId: string, requestId: string, expectedPath: string | undefined,
    operation: 'publish' | 'publish-catalog', isCurrent?: () => boolean,
  ): Promise<SessionFileStat> {
    if (!this.http.post) throw new Error('Session file publication requires a writable HTTP client');
    if (isCurrent && !isCurrent()) throw new Error('Session file selection changed');
    const row = await this.http.post<Record<string, unknown>>(`/sessions/${encodeURIComponent(sessionId)}/files/${operation}`,
      { request_id: SessionFilesAPI.requestId(requireText(requestId, 'request_id')) }, { singleTransmission: true, expectedStatus: 201 });
    checkReceipt(row, sessionId, requestId);
    const path = requireText(row.path, 'path');
    if ((operation === 'publish-catalog' && row.catalog_only !== true) ||
        row.published !== true || (expectedPath !== undefined && expectedPath !== path) || !nullableTimestamp(row.published_at, 'published_at')) {
      throw new TypeError('Invalid session file publication');
    }
    if (isCurrent && !isCurrent()) throw new Error('Session file selection changed');
    const stat = await this.stat(sessionId, { fileId: requireText(row.file_id, 'file_id') }, { revisionId: requireText(row.revision_id, 'revision_id') });
    if (isCurrent && !isCurrent()) throw new Error('Session file selection changed');
    if (stat.path !== path || stat.publishedAt !== row.published_at || stat.memberUrl !== row.member_url) {
      throw new TypeError('Mismatched session file publication');
    }
    return stat;
  }

  /** Fetch one immutable original's bytes over the authenticated member transport. */
  async getOriginal(sessionId: string, selector: SessionFileSelector, options: { revisionId?: string } = {}): Promise<Uint8Array> {
    return this.getBytes(`/sessions/${encodeURIComponent(sessionId)}/files/original`, selectorParams(selector, options.revisionId));
  }

  /** Fetch one committed, ordered Markdown part (one-based). */
  async getMarkdownPart(
    sessionId: string,
    selector: SessionFileSelector,
    part: number,
    options: { revisionId?: string } = {},
  ): Promise<Uint8Array> {
    if (!Number.isSafeInteger(part) || part < 1) throw new TypeError('Invalid Markdown part');
    return this.getBytes(`/sessions/${encodeURIComponent(sessionId)}/files/markdown`,
      { ...selectorParams(selector, options.revisionId), part });
  }

  async requestTomd(sessionId: string, selector: SessionFileSelector, options: TaskOptions = {}): Promise<SessionFileTask> {
    return this.task('tomd', sessionId, selector, options);
  }

  async requestSummarize(sessionId: string, selector: SessionFileSelector, options: TaskOptions = {}): Promise<SessionFileTask> {
    return this.task('summary', sessionId, selector, options);
  }

  private async task(kind: SessionFileTask['kind'], sessionId: string, selector: SessionFileSelector, options: TaskOptions): Promise<SessionFileTask> {
    if (!this.http.post) throw new Error('Session file requests require a writable HTTP client');
    const requestId = SessionFilesAPI.requestId(options.requestId);
    const action = kind === 'summary' ? 'summarize' : 'tomd';
    const row = await this.http.post<Record<string, unknown>>(`/sessions/${encodeURIComponent(sessionId)}/files/${action}`,
      { ...selectorParams(selector, options.revisionId), request_id: requestId }, { singleTransmission: true, expectedStatus: 202 });
    checkReceipt(row, sessionId, requestId);
    const revisionId = requireText(row.revision_id, 'revision_id');
    const status = processingState(row.status, 'status');
    if (status === 'notrun' || row.kind !== kind || (options.revisionId !== undefined && options.revisionId !== revisionId)) {
      throw new TypeError('Invalid session file task receipt');
    }
    return { sessionId, requestId, revisionId, kind, status, replay: row.replay };
  }

  /**
   * Mint one expiring public link for an immutable original or part. Only a
   * user principal may mint; the link is printed only by the explicit share
   * command and never appears in ordinary metadata.
   */
  async share(sessionId: string, selector: SessionFileSelector, options: SessionFileShareOptions & { revisionId?: string } = {}): Promise<SessionFileShare> {
    if (!this.http.post) throw new Error('Session file share requires a writable HTTP client');
    if (options.ttlSeconds !== undefined &&
        (!Number.isSafeInteger(options.ttlSeconds) || options.ttlSeconds < 1 || options.ttlSeconds > 604800)) {
      throw new TypeError('Invalid share ttl');
    }
    const partNumber = options.partNumber ?? null;
    if (partNumber !== null && (!Number.isSafeInteger(partNumber) || partNumber < 1)) throw new TypeError('Invalid share part');
    const row = await this.http.post<Record<string, unknown>>(`/sessions/${encodeURIComponent(sessionId)}/files/share`, {
      ...selectorParams(selector, options.revisionId),
      ...(options.ttlSeconds !== undefined ? { ttl_seconds: options.ttlSeconds } : {}),
      ...(partNumber !== null ? { part_number: partNumber } : {}),
    }, { singleTransmission: true, expectedStatus: 201, trace: false });
    const shareId = requireText(row.share_id, 'share_id');
    const revisionId = requireText(row.revision_id, 'revision_id');
    const expiresAt = requireText(nullableTimestamp(row.expires_at, 'expires_at'), 'expires_at');
    if (typeof row.url !== 'string' || !row.url.startsWith('https://') || row.part_number !== partNumber ||
        (options.revisionId !== undefined && revisionId !== options.revisionId)) throw new TypeError('Invalid session file share receipt');
    return { shareId, revisionId, partNumber, url: row.url, expiresAt };
  }

  async withdrawShare(sessionId: string, shareId: string): Promise<SessionFileWithdrawal> {
    if (!this.http.delete) throw new Error('Session file withdrawal requires a writable HTTP client');
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(shareId)) throw new TypeError('Invalid share ID');
    shareId = shareId.toLowerCase();
    const row = await this.http.delete<Record<string, unknown>>(`/sessions/${encodeURIComponent(sessionId)}/files/shares/${shareId}`,
      undefined, { singleTransmission: true, expectedStatus: 200 });
    if (row.share_id !== shareId || row.withdrawn !== true) throw new TypeError('Invalid session file withdrawal');
    return { shareId, withdrawn: true, withdrawnAt: requireText(nullableTimestamp(row.withdrawn_at, 'withdrawn_at'), 'withdrawn_at') };
  }

  private async getBytes(path: string, params: Record<string, string | number>): Promise<Uint8Array> {
    const query = new URLSearchParams(Object.entries(params).map(([key, value]): [string, string] => [key, String(value)]));
    return this.http.getStream(`${path}?${query}`, async response => {
      if (response.status !== 200 || response.redirected || response.headers.has('content-range')) {
        throw new TypeError('Incomplete session file download');
      }
      return new Uint8Array(await response.arrayBuffer());
    });
  }

  private static requestId(value?: string): string {
    if (value === undefined) return SessionFilesAPI.randomUUID();
    if (typeof value !== 'string' || !/^[ -~]{1,128}$/.test(value)) throw new TypeError('Invalid session file request_id');
    return value;
  }

  private static randomUUID(): string {
    const crypto = globalThis.crypto;
    if (crypto?.randomUUID) return crypto.randomUUID();
    throw new Error('Session file upload requires a runtime UUID source');
  }

  /** Node-only builtins load through an opaque specifier so browser bundles skip them. */
  private static async loadNodeBuiltin<T>(moduleName: string): Promise<T> {
    try {
      return (await import(/* webpackIgnore: true */ moduleName)) as T;
    } catch {
      throw new Error(`Session file sync requires a Node.js runtime (${moduleName} is unavailable)`);
    }
  }

  /**
   * One explicit run pulling the selected session's published originals into
   * `destDir`. No watcher, no scheduled refresh, no upload, no remote
   * deletion. Resolve all pages before writing, then confirm the same
   * authorized listing after transfers before pruning. Writes are
   * temp-plus-atomic-rename, never through symlinks, and every fetched body
   * is verified against the stat digest. `remove` prunes only unchanged,
   * previously synced paths absent from that complete listing; an invalid or
   * missing manifest, partial pagination, authorization loss, a changed
   * listing, or any transfer failure blocks pruning.
   */
  async syncToDir(sessionId: string, destDir: string, options: SessionFileSyncOptions = {}): Promise<SessionFileSyncReport> {
    const fs = await SessionFilesAPI.loadNodeBuiltin<typeof import('node:fs')>('node:fs');
    const path = await SessionFilesAPI.loadNodeBuiltin<typeof import('node:path')>('node:path');
    const os = await SessionFilesAPI.loadNodeBuiltin<typeof import('node:os')>('node:os');
    const nodeCrypto = await SessionFilesAPI.loadNodeBuiltin<typeof import('node:crypto')>('node:crypto');
    const root = path.resolve(destDir);
    fs.mkdirSync(root, { recursive: true });
    const rootStat = fs.lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`session file sync destination is not a directory: ${destDir}`);
    }
    const state = syncStatePaths(fs, path, os, nodeCrypto, this.http.base, this.http.credential, sessionId, root);
    const lock = await SessionFilesAPI.acquireLock(fs, state.lock, options.lockWaitMs ?? LOCK_WAIT_MS);
    try {
      return await this.syncToDirLocked(sessionId, root, options, state, fs, path);
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }

  private async snapshot(sessionId: string, prefix?: string) {
    const listing: SessionFileStat[] = [];
    let generation = '';
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page = await this.list(sessionId, { prefix, ...(cursor ? { cursor } : {}) });
      if (!generation) generation = page.generation;
      if (page.generation !== generation) {
        throw new Error('session file listing changed during sync; nothing was pruned');
      }
      if (cursor && !page.items.length) throw new TypeError('Empty session file continuation');
      for (const stat of page.items) listing.push(stat);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new TypeError('Repeated session file cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
    const listedPaths = new Set(listing.map(stat => stat.path));

    if (listedPaths.size !== listing.length) throw new TypeError('Duplicate session file path');
    return { generation, listing, listedPaths };
  }

  private async syncToDirLocked(
    sessionId: string,
    root: string,
    options: SessionFileSyncOptions,
    state: { manifest: string },
    fs: typeof import('node:fs'),
    path: typeof import('node:path'),
  ): Promise<SessionFileSyncReport> {
    const report: SessionFileSyncReport = { written: [], unchanged: [], conflicting: [], removed: [], failed: [], pruneBlockedReason: null };
    let manifest = SessionFilesAPI.readManifest(fs, state.manifest);
    if (!manifest || manifest.session_id !== sessionId) {
      manifest = null;
      report.pruneBlockedReason = 'missing or invalid local sync manifest';
    }

    const { generation, listing, listedPaths } = await this.snapshot(sessionId, options.prefix);
    if (manifest && generation !== manifest.generation &&
        (![generation, manifest.generation].every(g => /^(0|[1-9][0-9]{0,19})$/.test(g)) ||
         BigInt(generation) < BigInt(manifest.generation))) {
      throw new Error('Session file generation regressed or cannot be compared');
    }
    let transferFailure = false;
    for (const stat of listing) {
      let segments: string[];
      try {
        segments = checkedRelativePath(stat.path);
      } catch {
        report.failed.push({ path: stat.path, reason: 'unsafe path from listing' });
        transferFailure = true;
        continue;
      }
      const target = path.resolve(root, ...segments);
      if (!target.startsWith(root + path.sep)) {
        report.failed.push({ path: stat.path, reason: 'unsafe path from listing' });
        transferFailure = true;
        continue;
      }
      if (SessionFilesAPI.symlinkOnPath(fs, root, target)) {
        report.failed.push({ path: stat.path, reason: 'refusing to write through a symlink' });
        transferFailure = true;
        continue;
      }
      try {
        const existing = SessionFilesAPI.readLocalFile(fs, target);
        if (existing !== null && existing.length === stat.sizeBytes && await sha256Hex(existing) === stat.sha256) {
          report.unchanged.push(stat.path);
          continue;
        }
        if (existing !== null && !options.overwrite) {
          report.conflicting.push(stat.path);
          continue;
        }
        const body = await this.getOriginal(sessionId, { fileId: stat.fileId }, { revisionId: stat.revisionId });
        const digest = await sha256Hex(body);
        if (body.length !== stat.sizeBytes || digest !== stat.sha256) {
          report.failed.push({ path: stat.path, reason: 'downloaded body failed digest verification' });
          transferFailure = true;
          continue;
        }
        SessionFilesAPI.atomicWrite(fs, path, root, target, body);
        report.written.push(stat.path);
      } catch {
        report.failed.push({ path: stat.path, reason: 'session file transfer failed' });
        transferFailure = true;
      }
    }
    if (transferFailure) report.pruneBlockedReason ??= 'a transfer failed during this run';

    // Track synced paths, revisions and digests: exact syncs overwrite their
    // entry; conflicts and failures keep the last-synced entry.
    const entries: Record<string, SyncManifestEntry> = Object.create(null);
    for (const stat of listing) {
      if (report.written.includes(stat.path) || report.unchanged.includes(stat.path)) {
        entries[stat.path] = { revision_id: stat.revisionId, sha256: stat.sha256 };
      }
    }
    for (const [entryPath, entry] of Object.entries(manifest?.entries ?? {})) {
      if (!entries[entryPath]) entries[entryPath] = entry;
    }

    if (options.remove && manifest && !report.pruneBlockedReason) {
      const absent = Object.keys(manifest.entries).filter(p => withinPrefix(p, options.prefix) && !listedPaths.has(p));
      if (absent.length) {
        const final = await this.snapshot(sessionId, options.prefix);
        if (generation !== final.generation || JSON.stringify(listing) !== JSON.stringify(final.listing)) {
          throw new Error('Session file listing changed before prune');
        }
      }
      for (const entryPath of absent) {
        try {
          const target = path.resolve(root, ...checkedRelativePath(entryPath));
          if (SessionFilesAPI.symlinkOnPath(fs, root, target)) {
            report.failed.push({ path: entryPath, reason: 'refusing to prune a symlink' });
            continue;
          }
          const existing = SessionFilesAPI.readLocalFile(fs, target);
          if (existing === null) {
            delete entries[entryPath];
            continue;
          }
          if (await sha256Hex(existing) !== manifest.entries[entryPath].sha256) {
            report.conflicting.push(entryPath);
            continue;
          }
          fs.rmSync(target);
          report.removed.push(entryPath);
          delete entries[entryPath];
        } catch (error) {
          report.failed.push({ path: entryPath, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }

    const next: SyncManifest = { version: MANIFEST_VERSION, session_id: sessionId, generation, entries };
    fs.writeFileSync(state.manifest, JSON.stringify(next, null, 2));
    return report;
  }

  /** Exclusive create with a bounded wait; the sibling lock serializes overlapping runs. */
  private static async acquireLock(fs: typeof import('node:fs'), lockPath: string, waitMs: number): Promise<string> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        fs.closeSync(fs.openSync(lockPath, 'wx'));
        return lockPath;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (Date.now() >= deadline) {
        throw new Error('another session file sync holds the lock for this destination');
      }
      await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS));
    }
  }

  private static readManifest(fs: typeof import('node:fs'), manifestPath: string): SyncManifest | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      return null;
    }
    const row = parsed as SyncManifest;
    if (!row || typeof row !== 'object' || row.version !== MANIFEST_VERSION || typeof row.session_id !== 'string' ||
        typeof row.generation !== 'string' || row.generation === '' ||
        typeof row.entries !== 'object' || row.entries === null || Array.isArray(row.entries)) {
      return null;
    }
    for (const [filePath, entry] of Object.entries(row.entries)) {
      try { checkedRelativePath(filePath); } catch { return null; }
      if (!entry || typeof entry !== 'object' || typeof entry.revision_id !== 'string' || !entry.revision_id ||
          typeof entry.sha256 !== 'string' || !HEX64.test(entry.sha256)) return null;
    }
    return row;
  }

  /** A local file's bytes, or null when absent. Refuses symlinks and non-regular files. */
  private static readLocalFile(fs: typeof import('node:fs'), target: string): Uint8Array | null {
    let info: import('node:fs').Stats;
    try {
      info = fs.lstatSync(target);
    } catch {
      return null;
    }
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return new Uint8Array(fs.readFileSync(target));
  }

  /** True when any path component between root and target is a symlink. */
  private static symlinkOnPath(fs: typeof import('node:fs'), root: string, target: string): boolean {
    let current = root;
    const segments = target.slice(root.length + 1).split(/[\\/]/).filter(Boolean);
    for (const segment of segments) {
      current = `${current}/${segment}`;
      let info: import('node:fs').Stats;
      try {
        info = fs.lstatSync(current);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) return true;
    }
    return false;
  }

  /** Write to a unique temp file beside the target, then rename atomically into place. */
  private static atomicWrite(fs: typeof import('node:fs'), path: typeof import('node:path'), root: string, target: string, body: Uint8Array): void {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (SessionFilesAPI.symlinkOnPath(fs, root, target)) {
      throw new Error(`refusing to write through a symlink: ${target}`);
    }
    const temp = path.join(path.dirname(target), `.${path.basename(target)}.${SessionFilesAPI.randomUUID()}.hyper-sync-tmp`);
    try {
      fs.writeFileSync(temp, body);
      fs.renameSync(temp, target);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
  }
}

/** Original filename default for byte uploads without an explicit name. */
function defaultUploadFilename(destPath: string): string {
  const segments = destPath.split('/').filter(Boolean);
  return segments.length ? segments[segments.length - 1] : 'file';
}

/** A safe session-relative path: no absolute form, no empty or dot segments, no traversal. */
function checkedRelativePath(value: string): string[] {
  if (!value || /^[A-Za-z]:/.test(value) || value.includes('\\') || value.includes('\0') || value.startsWith('/')) {
    throw new TypeError(`unsafe session file path: ${value}`);
  }
  const segments = value.split('/');
  if (segments[0] === '.tomd' || segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new TypeError(`unsafe session file path: ${value}`);
  }
  return segments;
}

/** SHA-256 hex digest via the runtime WebCrypto implementation. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Session file sync requires a runtime SHA-256 implementation');
  const digest = new Uint8Array(await subtle.digest('SHA-256', bytes as unknown as ArrayBuffer));
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Directory-boundary prefix scope: `research` excludes `research-old`. */
function withinPrefix(relPath: string, prefix: string | undefined): boolean {
  if (!prefix) return true;
  const boundary = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return relPath.startsWith(boundary);
}

/** The five-bucket local sync report. Paths are relative to the destination root. */
export interface SessionFileSyncReport {
  written: string[];
  unchanged: string[];
  conflicting: string[];
  removed: string[];
  failed: { path: string; reason: string }[];
  /** Set when `remove` was requested but pruning was blocked; removed stays empty. */
  pruneBlockedReason: string | null;
}

export interface SessionFileSyncOptions {
  /** Directory-boundary listing prefix; omitted selects the session root. */
  prefix?: string;
  /** Atomically replace differing local files at matching remote paths. */
  overwrite?: boolean;
  /** Prune unchanged, previously synced paths absent from the complete listing. */
  remove?: boolean;
  /** Bounded wait for the sibling lock before failing; default 10 seconds. */
  lockWaitMs?: number;
}

interface SyncManifestEntry {
  revision_id: string;
  sha256: string;
}

interface SyncManifest {
  version: 1;
  session_id: string;
  generation: string;
  entries: Record<string, SyncManifestEntry>;
}

const MANIFEST_VERSION = 1;
const LOCK_POLL_MS = 250;
const LOCK_WAIT_MS = 10_000;

function hyperHomeDir(os: typeof import('node:os'), path: typeof import('node:path')): string {
  const override = typeof process !== 'undefined' ? process.env?.HYPER_HOME : undefined;
  return (override && override.trim()) || path.join(os.homedir(), '.hypercli');
}

/** Local manifest and lock live outside the synced tree, keyed by (endpoint, principal, session, root). */
function syncStatePaths(
  fs: typeof import('node:fs'),
  path: typeof import('node:path'),
  os: typeof import('node:os'),
  crypto: typeof import('node:crypto'),
  endpoint: string,
  principal: string,
  sessionId: string,
  root: string,
): { manifest: string; lock: string; dir: string } {
  const dir = path.join(hyperHomeDir(os, path), 'session-file-sync');
  fs.mkdirSync(dir, { recursive: true });
  const key = crypto.createHash('sha256')
    .update(`${endpoint}\n${principal}\n${sessionId}\n${root}`)
    .digest('hex');
  return { manifest: path.join(dir, `${key}.json`), lock: path.join(dir, `${key}.lock`), dir };
}
