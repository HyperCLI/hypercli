/**
 * `hyper files` — upload, inspect, download, and delete account files;
 * stat, list, transfer, convert, summarize, share, and sync session files.
 *
 * Account commands:
 *   hyper files upload <path>     upload a local file to account storage
 *   hyper files get <id>          show file metadata
 *   hyper files download-url <id> resolve a signed download link
 *   hyper files delete <id>       delete an uploaded file
 *
 * Session commands (a platform session must be selected with
 * --id/--session-id or HYPER_SESSION_ID; --account forces account mode):
 *   hyper files ls [prefix]                    list session files
 *   hyper files stat <path-or-file-id>        show one file's metadata
 *   hyper files get <path-or-file-id>         download the original or a Markdown part
 *   hyper files upload <path> --dest <rel>    publish a local file into the session
 *   hyper files sync                          one explicit pull into a directory
 *   hyper files tomd <path-or-file-id>        queue Markdown conversion
 *   hyper files summarize <path-or-file-id>   queue summarization
 *   hyper files share <path-or-file-id>       mint an expiring public link
 *
 * The positional is a session-relative path or a file UUID — never a
 * session ID. Session selection is flags-only (--id/--session-id or
 * HYPER_SESSION_ID) with conflict rejection. Human output shows relative
 * ages; --json keeps exact UTC timestamps. The share link prints only from
 * the explicit share command and is redacted from every error.
 */

import { createHash } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { APIError, resolveSessionFileModifiedSince } from '@hypercli.com/sdk';
import type { File as HyperFile, SessionFileStat, SessionFileShare, SessionFileSyncReport, HyperCLI } from '@hypercli.com/sdk';
import { FULL_UUID, parseCommandArgs, parseUniversal } from '../core/argv.js';
import { CliError, redactDownloadLinks, UsageError } from '../core/errors.js';
import { renderGroupHelp } from '../core/help.js';
import { resolveSessionId, sessionIdOptions } from '../core/session-id.js';
import type { CommandContext } from '../core/types.js';

export const name = 'files';
export const summary = 'Upload, inspect, download, and delete files.';
export const usage = [
  'hyper files upload <path> [--account] [--json]',
  'hyper files get <id> [--account] [--json]',
  'hyper files download-url <id> [--json]',
  'hyper files delete <id> [--id SESSION_ID | --account] [--yes] [--json]',
  'hyper files ls [prefix] [--id SESSION_ID] [--summarized] [--modified-since 24h] [--sort modified] [--desc] [--limit N] [--json]',
  'hyper files stat <path-or-file-id> [--id SESSION_ID] [--revision REVISION_ID] [--json]',
  'hyper files get <path-or-file-id> [--id SESSION_ID] [--revision REVISION_ID] [--markdown] [--part N] [--out PATH] [--json]',
  'hyper files upload <path> --dest REL [--id SESSION_ID] [--request-id KEY] [--json]',
  'hyper files sync [--dest DIR] [--prefix PREFIX] [--id SESSION_ID] [--overwrite] [--rm] [--json]',
  'hyper files tomd <path-or-file-id> [--id SESSION_ID] [--revision REVISION_ID] [--request-id KEY] [--json]',
  'hyper files summarize <path-or-file-id> [--id SESSION_ID] [--revision REVISION_ID] [--request-id KEY] [--json]',
  'hyper files withdraw <share-id> [--id SESSION_ID] [--json]',
  'hyper files share <path-or-file-id> [--id SESSION_ID] [--revision REVISION_ID] [--part N] [--ttl-seconds N] [--json]',
];

function describeError(err: unknown): string {
  if (err instanceof APIError) return `HTTP ${err.statusCode}`;
  return 'request failed';
}

/** Routine metadata output omits download credentials and preserves null fields. */
function fileRecord(file: HyperFile): Record<string, unknown> {
  return {
    id: file.id,
    userId: file.userId,
    filename: file.filename,
    contentType: file.contentType,
    fileSize: file.fileSize,
    url: file.url,
    state: file.state,
    error: file.error && redactDownloadLinks(file.error),
    createdAt: file.createdAt,
    expiresAt: file.expiresAt ?? null,
  };
}

async function assertReadable(path: string): Promise<void> {
  try {
    await access(path);
  } catch {
    throw new CliError(`cannot read file: ${path} — check the path exists and is readable`);
  }
}

// ---------- session selection ----------

const sessionOptions = {
  ...sessionIdOptions,
  account: { type: 'boolean', default: false },
} as const;

interface SessionSelection {
  /** Null means account mode: no explicit selector and no worker binding. */
  sessionId: string | null;
}

/**
 * Flags-only session resolution: --id/--session-id (explicit, conflict-checked)
 * wins over HYPER_SESSION_ID; --account opts out inside a bound environment.
 * The positional never selects a session.
 */
function selectSession(values: Record<string, unknown>): SessionSelection {
  const explicit = [...(values.id as string[] | undefined ?? []), ...(values['session-id'] as string[] | undefined ?? [])];
  if (values.account === true) {
    if (explicit.length) throw new UsageError('--account cannot be combined with --id/--session-id');
    return { sessionId: null };
  }
  if (!explicit.length && !process.env.HYPER_SESSION_ID) return { sessionId: null };
  return { sessionId: resolveSessionId(values) };
}

function requireSession(values: Record<string, unknown>): string {
  if (values.account === true) {
    throw new UsageError('this command operates on a session; --account is not accepted here');
  }
  return resolveSessionId(values);
}

/** The positional is a session-relative path or a file UUID, never a session. */
function fileSelector(positional: string | undefined): { path: string; fileId?: never } | { fileId: string; path?: never } {
  if (!positional) throw new UsageError('expected a session-relative path or file UUID');
  if (FULL_UUID.test(positional)) return { fileId: positional.toLowerCase() };
  checkedPath(positional);
  return { path: positional };
}

function checkedPath(path: string): void {
  const parts = path.split('/');
  if (path.includes('\\') || parts[0] === '.tomd' || parts.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new UsageError('destination must be a session-relative path');
  }
}

function revisionOption(values: Record<string, unknown>): { revisionId?: string } {
  const revision = values.revision as string | undefined;
  if (revision !== undefined && !FULL_UUID.test(revision)) throw new UsageError('Invalid revision UUID');
  return revision === undefined ? {} : { revisionId: revision.toLowerCase() };
}

function sessionError(action: string, err: unknown): CliError {
  return new CliError(`failed to ${action}: ${describeError(err)}`);
}

// ---------- session output helpers ----------

/** Human tables render relative ages; --json keeps the exact UTC timestamp. */
function relativeAge(timestamp: string | null, now = Date.now()): string {
  if (!timestamp) return '';
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return timestamp;
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return timestamp.slice(0, 10);
}

function uploadedByLabel(stat: SessionFileStat): string {
  return 'userId' in stat.uploadedBy ? `user ${stat.uploadedBy.userId}` : `agent ${stat.uploadedBy.agentId}`;
}

function statRows(stat: SessionFileStat): [string, string][] {
  return [
    ['PATH', stat.path],
    ['FILE_ID', stat.fileId],
    ['REVISION_ID', stat.revisionId],
    ['SIZE', String(stat.sizeBytes)],
    ['MODIFIED', relativeAge(stat.modifiedAt)],
    ['TOMD', stat.tomdStatus],
    ['PARTS', stat.partCount === null ? '—' : String(stat.partCount)],
    ['SUMMARY', stat.summaryStatus],
    ['UPLOADED_BY', uploadedByLabel(stat)],
  ];
}

// ---------- account commands (unchanged behavior) ----------

async function upload(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    ...sessionOptions,
    dest: { type: 'string' },
    'request-id': { type: 'string' },
  });
  if (parsed.help) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const [path, ...rest] = parsed.positionals;
  if (!path || rest.length > 0) {
    throw new UsageError('usage: hyper files upload <path> [--json]');
  }
  const { sessionId } = selectSession(parsed.values);
  if (sessionId) {
    return sessionUpload(ctx, path, parsed.values, sessionId);
  }
  if (parsed.values['request-id'] !== undefined) throw new UsageError('--request-id requires a session');
  if (parsed.values.dest !== undefined) {
    throw new UsageError('--dest publishes into a session: pass --id SESSION_ID or set HYPER_SESSION_ID');
  }

  await assertReadable(path);

  const client = await ctx.client();
  let file: HyperFile;
  try {
    file = await client.files.upload(path);
  } catch (err) {
    throw new CliError(`failed to upload ${path}: ${describeError(err)}`);
  }

  // Return only once backend processing finishes and the file is ready.
  const legacyReady = file.state == null && Boolean(file.url);
  if (!legacyReady && !client.files.isReady(file)) {
    ctx.output.info(`uploaded ${file.id}, waiting for processing to finish…`);
    try {
      file = await client.files.waitReady(file.id);
    } catch (err) {
      throw new CliError(`upload ${file.id} did not become ready: ${describeError(err)}`);
    }
  }

  ctx.output.info(`uploaded ${file.id}`);
  ctx.output.result(fileRecord(file), {
    columns: ['ID', 'NAME', 'URL'],
    rows: [[file.id, file.filename, file.url]],
  });
}

async function get(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    ...sessionOptions,
    revision: { type: 'string' },
    markdown: { type: 'boolean', default: false },
    part: { type: 'string' },
    out: { type: 'string' },
  });
  if (parsed.help) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const [id, ...rest] = parsed.positionals;
  if (!id || rest.length > 0) {
    throw new UsageError('usage: hyper files get <id> [--json]');
  }
  const { sessionId } = selectSession(parsed.values);
  if (sessionId) {
    return sessionGet(ctx, id, parsed.values, sessionId);
  }

  if (parsed.values.markdown || parsed.values.part !== undefined || parsed.values.out !== undefined || parsed.values.revision !== undefined) {
    throw new UsageError('--markdown/--part/--out/--revision require a session');
  }
  accountId(id);
  const client = await ctx.client();
  let file: HyperFile;
  try {
    file = await client.files.get(id);
  } catch (err) {
    throw new CliError(`failed to get file ${id}: ${describeError(err)}`);
  }

  ctx.output.result(fileRecord(file), {
    columns: ['ID', 'NAME', 'URL', 'CREATED', 'SIZE', 'EXPIRES'],
    rows: [[file.id, file.filename, file.url, file.createdAt ?? '', file.fileSize ?? '', file.expiresAt ?? '']],
  });
}

function accountId(id: string): void {
  if (!/^[a-zA-Z0-9._~-]+$/.test(id) || id === '.' || id === '..') throw new UsageError('Invalid account file ID');
}

async function downloadUrl(ctx: CommandContext, args: string[]): Promise<void> {
  const { positionals } = parseCommandArgs(args);
  const [id, ...rest] = positionals;
  if (!id || rest.length) throw new UsageError('usage: hyper files download-url <id> [--json]');
  accountId(id);
  const client = await ctx.client();
  try {
    const url = await client.files.downloadUrl(id);
    ctx.output.result({ id, downloadUrl: url }, url);
  } catch (err) {
    throw new CliError(`failed to resolve download: ${describeError(err)}`);
  }
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

async function del(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    ...sessionOptions,
    yes: { type: 'boolean', short: 'y', default: false },
  });
  if (parsed.help) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const [id, ...rest] = parsed.positionals;
  if (!id || rest.length > 0) {
    throw new UsageError('usage: hyper files delete <id> [--yes] [--json]');
  }

  const { sessionId } = selectSession(parsed.values);
  if (sessionId) {
    if (!FULL_UUID.test(id)) throw new UsageError('Session deletion requires a file UUID');
  } else {
    accountId(id);
  }
  const skipPrompt = parsed.values.yes === true || parsed.format === 'json';
  if (!skipPrompt) {
    if (!process.stdin.isTTY) {
      throw new CliError(`refusing to delete ${id} without confirmation: pass --yes (or --json)`);
    }
    if (!(await confirm(`Delete file ${id}${sessionId ? ` from session ${sessionId}` : ''}? [y/N] `))) {
      ctx.output.info(`aborted; file ${id} not deleted`);
      return;
    }
  }

  const client = await ctx.client();
  if (sessionId) {
    try {
      const receipt = await client.sessionFiles.delete(sessionId, id.toLowerCase());
      ctx.output.result(receipt, `Deleted ${receipt.fileId}`);
    } catch (err) {
      throw sessionError(`confirm deletion of ${id}; retry with the same UUID`, err);
    }
    return;
  }
  try {
    await client.files.delete(id);
  } catch (err) {
    throw new CliError(`failed to delete file ${id}: ${describeError(err)}`);
  }

  ctx.output.info(`deleted ${id}`);
  ctx.output.result({ id, deleted: true }, `Deleted ${id}`);
}

// ---------- session commands ----------

async function ls(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    ...sessionOptions,
    summarized: { type: 'boolean', default: false },
    'modified-since': { type: 'string' },
    sort: { type: 'string' },
    desc: { type: 'boolean', default: false },
    limit: { type: 'string' },
  });
  if (parsed.help) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const sessionId = requireSession(parsed.values);
  const [prefix, ...rest] = parsed.positionals;
  if (rest.length) throw new UsageError('usage: hyper files ls [prefix] [--id SESSION_ID] [--json]');
  if (parsed.values.sort !== undefined && parsed.values.sort !== 'modified') {
    throw new UsageError("sort must be 'modified'");
  }
  let limit: number | undefined;
  if (parsed.values.limit !== undefined) {
    limit = Number(parsed.values.limit);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new UsageError('Invalid limit');
  }

  const client = await ctx.client();
  const stats: SessionFileStat[] = [];
  try {
    let cursor: string | null = null;
    const seen = new Set<string>();
    let generation: string | undefined;
    const modifiedSince = resolveSessionFileModifiedSince(parsed.values['modified-since'] as string | undefined);
    do {
      const page = await client.sessionFiles.list(sessionId, {
        ...(prefix ? { prefix } : {}),
        ...(parsed.values.summarized === true ? { summarized: true } : {}),
        ...(modifiedSince ? { modifiedSince } : {}),
        ...(parsed.values.sort !== undefined ? { sort: 'modified' as const } : {}),
        ...(parsed.values.desc === true ? { desc: true } : {}),
        ...(limit !== undefined ? { limit: Math.min(1000, limit) } : {}),
        ...(cursor ? { cursor } : {}),
      });
      generation ??= page.generation;
      if (page.generation !== generation) throw new Error('Session file listing changed');
      stats.push(...page.items);
      if (limit !== undefined && stats.length >= limit) {
        stats.length = limit;
        break;
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('Repeated session file cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
  } catch (err) {
    throw sessionError('list session files', err);
  }

  if (parsed.format === 'json') {
    ctx.output.result({ sessionId, files: stats });
    return;
  }
  ctx.output.result({ sessionId, files: stats }, {
    columns: ['PATH', 'SIZE', 'MODIFIED', 'TOMD', 'SUMMARY'],
    rows: stats.map(stat => [
      stat.path, `${stat.sizeBytes}`, relativeAge(stat.modifiedAt), stat.tomdStatus, stat.summaryStatus,
    ]),
  });
}

async function statCommand(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { ...sessionOptions, revision: { type: 'string' } });
  if (parsed.help) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const sessionId = requireSession(parsed.values);
  const [target, ...rest] = parsed.positionals;
  if (!target || rest.length) throw new UsageError('usage: hyper files stat <path-or-file-id> [--id SESSION_ID] [--json]');
  const client = await ctx.client();
  let stat;
  try {
    stat = await client.sessionFiles.metadata(sessionId, fileSelector(target), revisionOption(parsed.values));
  } catch (err) {
    throw sessionError('stat session file', err);
  }
  if (parsed.format === 'json') {
    ctx.output.result(stat);
    return;
  }
  ctx.output.result({ ...stat }, {
    columns: ['FIELD', 'VALUE'],
    rows: 'revisionId' in stat ? statRows(stat) : [['PATH', stat.path], ['FILE_ID', stat.fileId], ['DELETED', stat.deletedAt]],
  });
}

async function sessionUpload(ctx: CommandContext, localPath: string, values: Record<string, unknown>, sessionId: string): Promise<void> {
  const dest = values.dest as string | undefined;
  if (!dest) throw new UsageError('usage: hyper files upload <path> --dest REL [--id SESSION_ID] [--request-id KEY] [--json]');
  checkedPath(dest);
  await assertReadable(localPath);
  const client = await ctx.client();
  let stat: SessionFileStat;
  try {
    const requestId = values['request-id'] as string | undefined;
    stat = await client.sessionFiles.upload(sessionId, localPath, dest, { requestId });
  } catch (err) {
    throw sessionError(`publish ${dest}`, err);
  }
  ctx.output.info(`published ${stat.path} at revision ${stat.revisionId}`);
  ctx.output.result({ ...stat }, {
    columns: ['FIELD', 'VALUE'],
    rows: statRows(stat),
  });
}

async function sessionGet(ctx: CommandContext, target: string, values: Record<string, unknown>, sessionId: string): Promise<void> {
  const selector = fileSelector(target);
  const markdown = values.markdown === true;
  const partText = values.part as string | undefined;
  const out = values.out as string | undefined;
  let part = 1;
  if (partText !== undefined) {
    if (!markdown) throw new UsageError('--part requires --markdown');
    part = Number(partText);
    if (!Number.isSafeInteger(part) || part < 1) throw new UsageError('Invalid Markdown part');
  }
  const client = await ctx.client();
  let stat: SessionFileStat;
  try {
    stat = await client.sessionFiles.stat(sessionId, selector, revisionOption(values));
  } catch (err) {
    throw sessionError('stat session file', err);
  }
  let bytes: Uint8Array;
  try {
    if (markdown) {
      if (stat.tomdStatus !== 'done') {
        throw new CliError(`conversion is not committed (tomd_status=${stat.tomdStatus}); request it with 'hyper files tomd' first`);
      }
      if (stat.partCount !== null && part > stat.partCount) {
        throw new CliError(`part ${part} does not exist; this revision has ${stat.partCount} Markdown parts`);
      }
      bytes = await client.sessionFiles.getMarkdownPart(sessionId, { fileId: stat.fileId }, part, { revisionId: stat.revisionId });
    } else {
      bytes = await client.sessionFiles.getOriginal(sessionId, { fileId: stat.fileId }, { revisionId: stat.revisionId });
      if (bytes.length !== stat.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== stat.sha256) {
        throw new CliError('Downloaded original does not match the selected revision');
      }
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw sessionError('download session file', err);
  }
  if (out === undefined && (!stat.filename || /[\\/:\0]/.test(stat.filename) || ['.', '..'].includes(stat.filename))) {
    throw new CliError('Unsafe download filename; specify --out');
  }
  const localPath = out ?? (markdown
    ? `${(stat.filename || 'file').replace(/(\.[^./]*)?$/, '')}.part${part}.md`
    : stat.filename || 'file');
  try {
    await writeFile(localPath, bytes);
  } catch (err) {
    throw new CliError(`cannot write ${localPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  ctx.output.info(`downloaded ${stat.path} → ${localPath}`);
  ctx.output.result({
    localPath, remotePath: stat.path, revisionId: stat.revisionId,
    tomdStatus: stat.tomdStatus, partCount: stat.partCount, part: markdown ? part : null,
    sha256: stat.sha256, bytes: bytes.byteLength, downloadedPart: markdown,
  }, {
    columns: ['FIELD', 'VALUE'],
    rows: [
      ['PATH', stat.path],
      ['LOCAL', localPath],
      ['REVISION_ID', stat.revisionId],
      ['TOMD', stat.tomdStatus],
      ['PARTS', stat.partCount === null ? '—' : String(stat.partCount)],
    ],
  });
}

async function sync(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    ...sessionOptions,
    dest: { type: 'string' },
    prefix: { type: 'string' },
    overwrite: { type: 'boolean', default: false },
    rm: { type: 'boolean', default: false },
  });
  if (parsed.help) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const sessionId = requireSession(parsed.values);
  if (parsed.positionals.length) throw new UsageError('usage: hyper files sync [--dest DIR] [--prefix PREFIX] [--id SESSION_ID] [--overwrite] [--rm] [--json]');
  const client = await ctx.client();
  const dest = (parsed.values.dest as string | undefined) ?? `files/${sessionId}`;
  let report: SessionFileSyncReport;
  try {
    report = await client.sessionFiles.syncToDir(sessionId, dest, {
      ...('prefix' in parsed.values ? { prefix: parsed.values.prefix as string } : {}),
      ...(parsed.values.overwrite === true ? { overwrite: true } : {}),
      ...(parsed.values.rm === true ? { remove: true } : {}),
    });
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(redactDownloadLinks(`sync failed: ${err instanceof Error ? err.message : describeError(err)}`));
  }
  const buckets: [string, string[]][] = [
    ['written', report.written],
    ['unchanged', report.unchanged],
    ['conflicting', report.conflicting],
    ['removed', report.removed],
  ];
  if (parsed.format === 'json') {
    ctx.output.result({ sessionId, dest, ...report });
    return;
  }
  for (const [bucket, paths] of buckets) {
    if (!paths.length) continue;
    ctx.output.info(`${bucket}:`);
    for (const path of paths) ctx.output.info(`  ${path}`);
  }
  if (report.failed.length) {
    ctx.output.info('failed:');
    for (const failure of report.failed) ctx.output.info(`  ${failure.path} (${failure.reason})`);
  }
  if (report.pruneBlockedReason && parsed.values.rm === true) {
    ctx.output.info(`pruning blocked: ${report.pruneBlockedReason}`);
  }
  ctx.output.result({
    sessionId, dest,
    written: report.written.length, unchanged: report.unchanged.length,
    conflicting: report.conflicting.length, removed: report.removed.length, failed: report.failed.length,
    pruneBlockedReason: report.pruneBlockedReason,
  }, `synced ${report.written.length} written, ${report.unchanged.length} unchanged, ` +
    `${report.conflicting.length} conflicting, ${report.removed.length} removed, ${report.failed.length} failed`);
}

async function processFile(ctx: CommandContext, args: string[], action: 'tomd' | 'summarize'): Promise<void> {
  const parsed = parseCommandArgs(args, { ...sessionOptions, revision: { type: 'string' }, 'request-id': { type: 'string' } });
  const sessionId = requireSession(parsed.values);
  const [target, ...rest] = parsed.positionals;
  if (!target || rest.length) throw new UsageError(`usage: hyper files ${action} <path-or-file-id> [--id SESSION_ID] [--request-id KEY]`);
  const client = await ctx.client();
  const method = action === 'tomd' ? 'requestTomd' : 'requestSummarize';
  try {
    const task = await client.sessionFiles[method](sessionId, fileSelector(target), {
      ...revisionOption(parsed.values), requestId: parsed.values['request-id'] as string | undefined,
    });
    ctx.output.result(task, `${task.kind} ${task.status} for revision ${task.revisionId} (request ${task.requestId})`);
  } catch (err) {
    throw sessionError(`queue ${action}`, err);
  }
}

async function withdraw(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, sessionOptions);
  const sessionId = requireSession(parsed.values);
  const [id, ...rest] = parsed.positionals;
  if (!id || rest.length || !FULL_UUID.test(id)) throw new UsageError('usage: hyper files withdraw <share-id> [--id SESSION_ID]');
  const client = await ctx.client();
  try {
    const receipt = await client.sessionFiles.withdrawShare(sessionId, id);
    ctx.output.result(receipt, `Withdrew share ${receipt.shareId} at ${receipt.withdrawnAt}`);
  } catch (err) {
    throw sessionError('withdraw share', err);
  }
}

async function share(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    ...sessionOptions,
    revision: { type: 'string' },
    'ttl-seconds': { type: 'string' },
    part: { type: 'string' },
  });
  if (parsed.help) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const sessionId = requireSession(parsed.values);
  const [target, ...rest] = parsed.positionals;
  if (!target || rest.length) throw new UsageError('usage: hyper files share <path-or-file-id> [--id SESSION_ID] [--part N] [--ttl-seconds N] [--json]');
  let ttlSeconds: number | undefined;
  if (parsed.values['ttl-seconds'] !== undefined) {
    ttlSeconds = Number(parsed.values['ttl-seconds']);
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 604800) throw new UsageError('Invalid ttl-seconds');
  }
  const partNumber = parsed.values.part === undefined ? undefined : Number(parsed.values.part);
  if (partNumber !== undefined && (!Number.isSafeInteger(partNumber) || partNumber < 1)) throw new UsageError('Invalid part');
  const client = await ctx.client();
  let link: SessionFileShare;
  try {
    link = await client.sessionFiles.share(sessionId, fileSelector(target), { ...revisionOption(parsed.values), ttlSeconds, partNumber });
  } catch (err) {
    // Never let a rejected mint echo a signed URL into the error channel.
    throw new CliError(redactDownloadLinks(`failed to mint share link: ${describeError(err)}`));
  }
  ctx.output.result(link, `Share ${link.shareId} (expires ${link.expiresAt}): ${link.url}`);
}

// ---------- dispatcher ----------

const COMMANDS: Record<string, (ctx: CommandContext, args: string[]) => Promise<void>> = {
  upload,
  get,
  'download-url': downloadUrl,
  delete: del,
  ls,
  stat: statCommand,
  sync,
  tomd: (ctx, args) => processFile(ctx, args, 'tomd'),
  summarize: (ctx, args) => processFile(ctx, args, 'summarize'),
  share,
  withdraw,
};

export async function run(ctx: CommandContext, args: string[]): Promise<void> {
  // Non-strict scan: --help routes to group help regardless of position, and
  // the subcommand token is located by its argv index (a textual search can
  // collide with an equal flag value and splice the wrong token out).
  const scan = parseUniversal(args);
  const [sub] = scan.positionals;
  if (scan.help || !sub) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const handler = COMMANDS[sub];
  if (!handler) {
    throw new UsageError(`unknown files command '${sub}'\nusage: ${usage.join('\n       ')}`);
  }
  const subArgs = [...args];
  subArgs.splice(scan.firstPositionalIndex, 1);
  await handler(ctx, subArgs);
}
