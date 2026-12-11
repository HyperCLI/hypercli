/**
 * `hyper workspaces` — shared knowledge workspaces: content, search, grants,
 * and Markdown projections.
 *
 *   hyper workspaces list                       every workspace you can see
 *   hyper workspaces get <ref>                  one workspace's metadata
 *   hyper workspaces search <query...>          find workspaces (ranked by keywords today)
 *   hyper workspaces create/ensure <name>       create, or create-or-reuse with --slug/--description
 *   hyper workspaces update <ref>               rename, reslug, redocument
 *   hyper workspaces delete <ref>               delete a workspace (prompts unless --yes)
 *   hyper workspaces grant <ref> <user|agent> … grant a role; --email invites a user by address
 *   hyper workspaces grants <ref>               list grants (admin-gated server-side)
 *   hyper workspaces update-grant / revoke      change or remove one grant
 *   hyper workspaces accept-invite <grant-id>  accept a pending emailed invite
 *   hyper workspaces access / agents <ref>     access snapshot; agent associations
 *   hyper workspaces display <ref>             your own display alias for a workspace
 *   hyper workspaces manifest / sync / download / download-url / wait
 *   hyper workspaces files …                    upload, list, get, update, search,
 *                                               regenerate, meta, markdown, delete
 *
 * Honesty contract with the backend:
 * - Workspace and file search are keyword-ranked today; there is no vector
 *   ranking flag to expose, and no cursor/limit paging exists yet (file
 *   search answers up to 50 results).
 * - A workspace ref is passed through verbatim: the backend resolves UUID,
 *   your own display slug, or owner-scoped slug, and answers 409 when a
 *   slug is ambiguous.
 * - Errors carry the backend's detail verbatim (409 slug conflicts, invite
 *   expiry, grant denials); nothing is invented client-side.
 */

import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { basename, dirname, resolve } from 'node:path';
import { APIError } from '@hypercli.com/sdk';
import type {
  Workspace,
  WorkspaceAgentAssociation,
  WorkspaceAccessSnapshot,
  WorkspaceFile,
  WorkspaceGrant,
} from '@hypercli.com/sdk';
import { parseCommandArgs, parseUniversal } from '../core/argv.js';
import { CliError, UsageError } from '../core/errors.js';
import { renderGroupHelp } from '../core/help.js';
import type { CommandContext } from '../core/types.js';

export const name = 'workspaces';
export const summary = 'Create and manage shared knowledge workspaces, their files, grants, and Markdown projections.';
export const usage = [
  'hyper workspaces list [--json]',
  'hyper workspaces get <ref> [--json]',
  'hyper workspaces search <query...> [--json]',
  'hyper workspaces create <name> [--slug SLUG] [--description TEXT] [--json]',
  'hyper workspaces ensure <name> [--slug SLUG] [--description TEXT] [--json]',
  'hyper workspaces update <ref> [--name TEXT] [--slug SLUG] [--description TEXT] [--json]',
  'hyper workspaces delete <ref> [--yes] [--json]',
  'hyper workspaces grant <ref> <user|agent> <subject> [--role viewer|contributor|admin] [--expires-at ISO] [--email] [--json]',
  'hyper workspaces grants <ref> [--json]',
  'hyper workspaces update-grant <ref> <grant-id> [--role viewer|contributor|admin] [--expires-at ISO|none] [--json]',
  'hyper workspaces revoke <ref> <grant-id> [--yes] [--json]',
  'hyper workspaces accept-invite <grant-id> [--json]',
  'hyper workspaces access <ref> [--json]',
  'hyper workspaces agents <ref> [--json]',
  'hyper workspaces display <ref> [--name TEXT] [--slug SLUG] [--json]',
  'hyper workspaces manifest <ref> [--json]',
  'hyper workspaces sync [<ref>] --output-dir DIR [--all] [--ready-only] [--json]',
  'hyper workspaces download <ref> <path> [--raw] [--dest PATH] [--json]',
  'hyper workspaces download <ref>/<path> [--raw] [--dest PATH] [--json]',
  'hyper workspaces download-url <ref> <path> [--json]',
  'hyper workspaces wait <ref> <file-ref> [--timeout SECONDS] [--poll-interval SECONDS] [--json]',
  'hyper workspaces files list <ref> [--json]',
  'hyper workspaces files get <ref> <path> [--json]',
  'hyper workspaces files update <ref> <path> [--display-name TEXT] [--keywords KW...] [--summary TEXT] [--json]',
  'hyper workspaces files upload <ref> <path> [--ws-path WS-PATH] [--no-wait] [--json]',
  'hyper workspaces files search <ref> <query...> [--json]',
  'hyper workspaces files regenerate <ref> <path> [--wait] [--json]',
  'hyper workspaces files meta <ref> <path> [--json]',
  'hyper workspaces files markdown <ref> <path> [--json]',
  'hyper workspaces files delete <ref> <path> [--yes] [--json]',
];

// ---------- shared helpers ----------

function printHelp(): void {
  process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
}

/** Wrap a request failure, preserving the backend's detail (status + message). */
function requestFailure(action: string, err: unknown): CliError {
  if (err instanceof CliError) return err;
  if (err instanceof APIError) return new CliError(`${action}: HTTP ${err.statusCode}: ${err.detail}`);
  if (err instanceof Error && err.message) return new CliError(`${action}: ${err.message}`);
  return new CliError(`${action}: request failed`);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

type WorkspaceRole = 'viewer' | 'contributor' | 'admin';
const ROLES: readonly WorkspaceRole[] = ['viewer', 'contributor', 'admin'];

function roleOption(value: unknown, flag = '--role'): WorkspaceRole | undefined {
  if (value === undefined) return undefined;
  const role = String(value);
  if (!ROLES.includes(role as WorkspaceRole)) {
    throw new UsageError(`${flag} must be one of viewer, contributor, admin`);
  }
  return role as WorkspaceRole;
}

/** ISO timestamp passthrough; 'none' clears the field (null). */
function expiresOption(value: unknown, flag: string): string | null | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  if (text === 'none') return null;
  if (!Number.isFinite(Date.parse(text))) {
    throw new UsageError(`${flag} must be an ISO 8601 timestamp or 'none'`);
  }
  return text;
}

function positiveSeconds(value: unknown, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  if (!/^\d+$/.test(text) || Number(text) < 1 || !Number.isSafeInteger(Number(text))) {
    throw new UsageError(`${flag} must be a positive integer (seconds)`);
  }
  return Number(text);
}

/** Aligned key/value block, rooms-style. */
function rowsBlock(rows: ReadonlyArray<readonly [string, string]>): string[] {
  const width = Math.max(0, ...rows.map(([key]) => key.length));
  return rows.map(([key, value]) => `  ${key.padEnd(width)}  ${value}`.trimEnd());
}

function workspaceBlock(record: Workspace): string {
  return rowsBlock([
    ['workspace_id', String(record.id ?? '')],
    ['slug', String(record.slug ?? '')],
    ['name', String(record.name ?? '')],
    ['description', String(record.description ?? '(none)')],
    ['display_name', String(record.displayName ?? '')],
    ['display_slug', String(record.displaySlug ?? '')],
    ['role', String(record.role ?? '')],
    ['created_at', String(record.createdAt ?? '')],
    ['updated_at', String(record.updatedAt ?? '')],
  ]).join('\n');
}

function workspaceRefOf(workspace: Workspace): string {
  return workspace.slug || workspace.id;
}

async function assertReadable(path: string): Promise<void> {
  try {
    await access(path);
  } catch {
    throw new CliError(`cannot read file: ${path} — check the path exists and is readable`);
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

/**
 * Destructive-command gate, verbatim from the house pattern: --yes (or --json)
 * skips the prompt; a non-TTY stdin refuses unread; a decline aborts without
 * touching the API.
 */
async function confirmOrAbort(
  ctx: CommandContext,
  options: { yes: boolean; describe: string },
): Promise<boolean> {
  if (options.yes || ctx.format === 'json') return true;
  if (!process.stdin.isTTY) {
    throw new CliError(`refusing to ${options.describe} without confirmation: pass --yes (or --json)`);
  }
  if (!(await confirm(`${cap(options.describe)}? [y/N] `))) {
    ctx.output.info(`aborted; ${options.describe} not performed`);
    return false;
  }
  return true;
}

function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function grantBlock(grant: WorkspaceGrant, pendingHint: boolean): string {
  const rows: Array<[string, string]> = [
    ['grant_id', grant.id],
    ['workspace_id', grant.workspaceId],
    ['subject', `${grant.subjectType} ${grant.subjectId}`],
  ];
  if (grant.subjectType === 'user') {
    rows.push(['email', grant.subjectEmail ?? '']);
    if (pendingHint) rows.push(['status', grant.subjectId.startsWith('email:') ? 'pending invite' : 'member']);
    rows.push(['email_sent', grant.emailSent ? 'yes' : 'no']);
  }
  rows.push(['role', grant.role]);
  rows.push(['expires_at', grant.expiresAt ?? '(none)']);
  rows.push(['revoked_at', grant.revokedAt ?? '']);
  return rowsBlock(rows).join('\n');
}

function fileBlock(file: WorkspaceFile): string {
  return rowsBlock([
    ['file_id', file.id],
    ['workspace_id', file.workspaceId],
    ['path', file.path],
    ['display_name', file.displayName],
    ['file_state', file.fileState],
    ['upload_status', file.uploadStatus ?? ''],
    ['processing_state', file.processingState ?? ''],
    ['keywords', file.keywords.join(', ')],
    ['summary', file.summary ?? ''],
    ['current_version_id', file.currentVersionId ?? ''],
  ]).join('\n');
}

function isProcessed(file: WorkspaceFile): boolean {
  return file.fileState === 'processed' && file.processingState === 'processed';
}

// ---------- workspace lifecycle ----------

async function list(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument '${parsed.positionals[0]}' (hyper workspaces list)`);
  }
  const client = await ctx.client();
  let workspaces;
  try {
    workspaces = await client.workspaces.list();
  } catch (err) {
    throw requestFailure('failed to list workspaces', err);
  }
  ctx.output.result(workspaces, {
    columns: ['ID', 'SLUG', 'NAME', 'ROLE'],
    rows: workspaces.map((w) => [w.id, w.slug, w.name, w.role ?? '']),
  });
}

async function get(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (!ref || rest.length > 0) throw new UsageError('usage: hyper workspaces get <ref> [--json]');
  const client = await ctx.client();
  let workspace;
  try {
    workspace = await client.workspaces.get(ref);
  } catch (err) {
    throw requestFailure(`failed to get workspace ${ref}`, err);
  }
  ctx.output.result(workspace, workspaceBlock(workspace));
}

async function search(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const words = parsed.positionals;
  if (words.length === 0) throw new UsageError('usage: hyper workspaces search <query...> [--json]');
  const client = await ctx.client();
  let matches;
  try {
    matches = await client.workspaces.search(words.join(' '));
  } catch (err) {
    throw requestFailure('failed to search workspaces', err);
  }
  ctx.output.result(matches, {
    columns: ['ID', 'SLUG', 'NAME', 'ROLE'],
    rows: matches.map((w) => [w.id, w.slug, w.name, w.role ?? '']),
  });
}

async function create(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { slug: { type: 'string' }, description: { type: 'string' } });
  if (parsed.help) return printHelp();
  const [name, ...rest] = parsed.positionals;
  if (!name || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces create <name> [--slug SLUG] [--description TEXT] [--json]');
  }
  const slug = optionalText(parsed.values.slug);
  const description = optionalText(parsed.values.description);
  const client = await ctx.client();
  let workspace;
  try {
    workspace = await client.workspaces.create({
      name,
      ...(slug !== undefined ? { slug } : {}),
      ...(description !== undefined ? { description } : {}),
    });
  } catch (err) {
    throw requestFailure(`failed to create workspace ${name}`, err);
  }
  ctx.output.info(`created ${workspaceRefOf(workspace)}`);
  ctx.output.result(workspace, rowsBlock([
    ['workspace_id', workspace.id],
    ['slug', workspace.slug],
    ['name', workspace.name],
    ['description', workspace.description ?? ''],
  ]).join('\n'));
}

async function ensure(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { slug: { type: 'string' }, description: { type: 'string' } });
  if (parsed.help) return printHelp();
  const [name, ...rest] = parsed.positionals;
  if (!name || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces ensure <name> [--slug SLUG] [--description TEXT] [--json]');
  }
  const slug = optionalText(parsed.values.slug);
  const description = optionalText(parsed.values.description);
  const client = await ctx.client();
  let outcome;
  try {
    outcome = await client.workspaces.ensureWorkspace({
      name,
      ...(slug !== undefined ? { slug } : {}),
      ...(description !== undefined ? { description } : {}),
    });
  } catch (err) {
    throw requestFailure(`failed to ensure workspace ${name}`, err);
  }
  ctx.output.info(outcome.created ? `created ${workspaceRefOf(outcome.workspace)}` : `reused existing ${workspaceRefOf(outcome.workspace)}`);
  ctx.output.result({ ...outcome.workspace, created: outcome.created }, rowsBlock([
    ['workspace_id', outcome.workspace.id],
    ['slug', outcome.workspace.slug],
    ['name', outcome.workspace.name],
    ['status', outcome.created ? 'created' : 'reused'],
  ]).join('\n'));
}

async function update(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    name: { type: 'string' },
    slug: { type: 'string' },
    description: { type: 'string' },
  });
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (!ref) throw new UsageError('usage: hyper workspaces update <ref> [--name TEXT] [--slug SLUG] [--description TEXT] [--json]');
  if (rest.length > 0) throw new UsageError(`unexpected argument '${rest[0]}'`);
  const body = {
    name: optionalText(parsed.values.name),
    slug: optionalText(parsed.values.slug),
    description: optionalText(parsed.values.description),
  };
  if (body.name === undefined && body.slug === undefined && body.description === undefined) {
    throw new UsageError('workspaces update requires at least one of --name, --slug, --description');
  }
  const client = await ctx.client();
  let workspace;
  try {
    workspace = await client.workspaces.update(ref, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.slug !== undefined ? { slug: body.slug } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
    });
  } catch (err) {
    throw requestFailure(`failed to update workspace ${ref}`, err);
  }
  ctx.output.info(`updated ${ref}`);
  ctx.output.result(workspace, workspaceBlock(workspace));
}

async function deleteWorkspace(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { yes: { type: 'boolean', short: 'y', default: false } });
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (!ref || rest.length > 0) throw new UsageError('usage: hyper workspaces delete <ref> [--yes] [--json]');

  const proceed = await confirmOrAbort(ctx, {
    yes: parsed.values.yes === true,
    describe: `delete workspace ${ref}`,
  });
  if (!proceed) return;

  const client = await ctx.client();
  try {
    await client.workspaces.delete(ref);
  } catch (err) {
    throw requestFailure(`failed to delete workspace ${ref}`, err);
  }
  ctx.output.info(`deleted ${ref}`);
  ctx.output.result({ workspace: ref, deleted: true }, `Deleted ${ref}`);
}

// ---------- grants and invites ----------

async function grant(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    role: { type: 'string' },
    'expires-at': { type: 'string' },
    email: { type: 'boolean', default: false },
  });
  if (parsed.help) return printHelp();
  const [ref, kind, subject, ...rest] = parsed.positionals;
  if (!ref || !kind || !subject || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces grant <ref> <user|agent> <subject> [--role ROLE] [--expires-at ISO] [--email] [--json]');
  }
  if (kind !== 'user' && kind !== 'agent') {
    throw new UsageError("grant subject kind must be 'user' or 'agent'");
  }
  const emailInvite = parsed.values.email === true;
  if (emailInvite && kind !== 'user') {
    throw new UsageError('email invites are for user subjects; agents are granted by agent id or name');
  }
  const role = roleOption(parsed.values.role);
  const expiresAt = expiresOption(parsed.values['expires-at'], '--expires-at');

  const client = await ctx.client();
  let subjectId: string | undefined;
  let subjectEmail: string | undefined;
  if (emailInvite) {
    subjectEmail = subject;
  } else if (kind === 'agent') {
    try {
      subjectId = await client.deployments.resolveAgentId(subject);
    } catch (err) {
      throw requestFailure(`failed to resolve agent '${subject}'`, err);
    }
  } else {
    subjectId = subject;
  }

  let created;
  try {
    created = await client.workspaces.grant(ref, {
      subjectType: kind,
      ...(subjectId !== undefined ? { subjectId } : {}),
      ...(subjectEmail !== undefined ? { subjectEmail } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
  } catch (err) {
    throw requestFailure(`failed to grant ${kind} access to ${ref}`, err);
  }
  if (created.subjectId.startsWith('email:')) {
    ctx.output.info(created.emailSent
      ? `pending invite for ${created.subjectEmail ?? subject}; an email was sent`
      : `pending invite for ${created.subjectEmail ?? subject}; no invite email was sent`);
  }
  ctx.output.result(created, grantBlock(created, true));
}

async function grants(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (!ref || rest.length > 0) throw new UsageError('usage: hyper workspaces grants <ref> [--json]');
  const client = await ctx.client();
  let rows;
  try {
    rows = await client.workspaces.listGrants(ref);
  } catch (err) {
    throw requestFailure(`failed to list grants for ${ref}`, err);
  }
  ctx.output.result(rows, {
    columns: ['GRANT_ID', 'SUBJECT', 'ROLE', 'EMAIL', 'EXPIRES', 'REVOKED'],
    rows: rows.map((g) => [
      g.id,
      `${g.subjectType} ${g.subjectId}`,
      g.role,
      g.subjectEmail ?? '',
      g.expiresAt ?? '',
      g.revokedAt ?? '',
    ]),
  });
}

async function updateGrant(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    role: { type: 'string' },
    'expires-at': { type: 'string' },
  });
  if (parsed.help) return printHelp();
  const [ref, grantId, ...rest] = parsed.positionals;
  if (!ref || !grantId || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces update-grant <ref> <grant-id> [--role ROLE] [--expires-at ISO|none] [--json]');
  }
  const role = roleOption(parsed.values.role);
  const expiresAt = expiresOption(parsed.values['expires-at'], '--expires-at');
  if (role === undefined && expiresAt === undefined) {
    throw new UsageError('update-grant requires --role and/or --expires-at');
  }
  const client = await ctx.client();
  let updated;
  try {
    updated = await client.workspaces.updateGrant(ref, grantId, {
      ...(role !== undefined ? { role } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
  } catch (err) {
    throw requestFailure(`failed to update grant ${grantId}`, err);
  }
  ctx.output.result(updated, grantBlock(updated, false));
}

async function revoke(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { yes: { type: 'boolean', short: 'y', default: false } });
  if (parsed.help) return printHelp();
  const [ref, grantId, ...rest] = parsed.positionals;
  if (!ref || !grantId || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces revoke <ref> <grant-id> [--yes] [--json]');
  }

  const proceed = await confirmOrAbort(ctx, {
    yes: parsed.values.yes === true,
    describe: `revoke grant ${grantId} on ${ref}`,
  });
  if (!proceed) return;

  const client = await ctx.client();
  try {
    await client.workspaces.revokeGrant(ref, grantId);
  } catch (err) {
    throw requestFailure(`failed to revoke grant ${grantId}`, err);
  }
  ctx.output.info(`revoked ${grantId}`);
  ctx.output.result({ workspace: ref, grantId, revoked: true }, `Revoked ${grantId}`);
}

async function acceptInvite(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [grantId, ...rest] = parsed.positionals;
  if (!grantId || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces accept-invite <grant-id> [--json]');
  }
  const client = await ctx.client();
  let grant;
  try {
    grant = await client.workspaces.acceptInvite(grantId);
  } catch (err) {
    throw requestFailure(`failed to accept invite ${grantId}`, err);
  }
  ctx.output.info(`accepted invite to workspace ${grant.workspaceId}`);
  ctx.output.result(grant, grantBlock(grant, false));
}

async function accessSnapshot(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (!ref || rest.length > 0) throw new UsageError('usage: hyper workspaces access <ref> [--json]');
  const client = await ctx.client();
  let snapshot: WorkspaceAccessSnapshot;
  try {
    snapshot = await client.workspaces.accessSnapshot(ref);
  } catch (err) {
    throw requestFailure(`failed to snapshot access for ${ref}`, err);
  }
  const head = rowsBlock([
    ['workspace_id', snapshot.workspace.id],
    ['slug', snapshot.workspace.slug],
    ['name', snapshot.workspace.name],
    ['current_role', snapshot.currentRole ?? '(none)'],
    ['visibility', snapshot.visibility],
    ['captured_at', snapshot.capturedAt],
  ]).join('\n');
  let text = head;
  if (snapshot.entries !== null) {
    const listing = snapshot.entries
      .map((entry) => `  ${entry.subjectType} ${entry.subjectId}  ${entry.role}`)
      .join('\n');
    text = `${head}\n\nDirect access\n${listing}`;
  }
  ctx.output.result(snapshot, text);
}

async function agents(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (!ref || rest.length > 0) throw new UsageError('usage: hyper workspaces agents <ref> [--json]');
  const client = await ctx.client();
  let associations: WorkspaceAgentAssociation[];
  try {
    associations = await client.workspaces.listAgentAssociations(ref);
  } catch (err) {
    throw requestFailure(`failed to list agent associations for ${ref}`, err);
  }
  ctx.output.result(associations, {
    columns: ['AGENT_ID', 'ROLE', 'EXPIRES'],
    rows: associations.map((a) => [a.agentId, a.role, a.expiresAt ?? '']),
  });
}

async function display(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { name: { type: 'string' }, slug: { type: 'string' } });
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (!ref || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces display <ref> [--name TEXT] [--slug SLUG] [--json]');
  }
  const displayName = optionalText(parsed.values.name);
  const displaySlug = optionalText(parsed.values.slug);
  if (displayName === undefined && displaySlug === undefined) {
    throw new UsageError('workspaces display requires --name and/or --slug');
  }
  const client = await ctx.client();
  let grant;
  try {
    grant = await client.workspaces.updateDisplay(ref, {
      ...(displayName !== undefined ? { displayName } : {}),
      ...(displaySlug !== undefined ? { displaySlug } : {}),
    });
  } catch (err) {
    throw requestFailure(`failed to update your display alias for ${ref}`, err);
  }
  ctx.output.info(`display alias updated for ${ref}`);
  ctx.output.result(grant, rowsBlock([
    ['display_name', grant.displayName ?? ''],
    ['display_slug', grant.displaySlug ?? ''],
    ['role', grant.role],
  ]).join('\n'));
}

// ---------- content ----------

async function manifest(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (!ref || rest.length > 0) throw new UsageError('usage: hyper workspaces manifest <ref> [--json]');
  const client = await ctx.client();
  let manifestRecord;
  try {
    manifestRecord = await client.workspaces.manifest(ref);
  } catch (err) {
    throw requestFailure(`failed to read manifest for ${ref}`, err);
  }
  ctx.output.result(manifestRecord, rowsBlock([
    ['workspace_id', manifestRecord.workspaceId],
    ['slug', manifestRecord.workspaceSlug],
    ['name', manifestRecord.workspaceName],
    ['snapshot_id', manifestRecord.snapshotId],
    ['base_path', manifestRecord.basePath],
    ['markdown_files', String(manifestRecord.markdownFiles.length)],
  ]).join('\n'));
}

async function sync(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    'output-dir': { type: 'string' },
    all: { type: 'boolean', default: false },
    'ready-only': { type: 'boolean', default: false },
  });
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (rest.length > 0) throw new UsageError(`unexpected argument '${rest[0]}'`);
  const all = parsed.values.all === true;
  if (ref && all) throw new UsageError('sync takes a single workspace ref or --all, not both');
  if (!ref && !all) throw new UsageError('usage: hyper workspaces sync [<ref>] --output-dir DIR [--all] [--ready-only] [--json]');
  const outDir = optionalText(parsed.values['output-dir']);
  if (!outDir) throw new UsageError('sync requires --output-dir');
  const readyOnly = parsed.values['ready-only'] === true;

  const client = await ctx.client();
  if (all) {
    let synced: Record<string, string[]>;
    try {
      synced = await client.workspaces.syncAll(outDir, {}, { readyOnly });
    } catch (err) {
      throw requestFailure('failed to sync workspaces', err);
    }
    const summary = Object.entries(synced)
      .map(([slug, paths]) => `${slug}: ${paths.length} file(s)`)
      .join('\n');
    ctx.output.info(`wrote markdown projections to ${resolve(outDir)}`);
    ctx.output.result({ outputDir: outDir, workspaces: synced }, summary || 'No files written.');
    return;
  }
  let written: string[];
  try {
    written = await client.workspaces.syncManifest(ref as string, outDir, {}, { readyOnly });
  } catch (err) {
    throw requestFailure(`failed to sync ${ref}`, err);
  }
  ctx.output.info(`wrote ${written.length} markdown file(s) to ${resolve(outDir)}`);
  ctx.output.result(
    { workspace: ref, outputDir: outDir, files: written },
    written.length > 0 ? written.join('\n') : 'No files written.',
  );
}

async function download(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    raw: { type: 'boolean', default: false },
    dest: { type: 'string' },
  });
  if (parsed.help) return printHelp();
  const [first, second, ...rest] = parsed.positionals;
  // The backend advertises `hyper workspaces download <slug>/<path> --raw` in
  // download_command / meta / tomd frontmatter. Workspace refs (UUIDs, slugs,
  // display slugs) cannot contain '/', so a lone first positional with a '/'
  // splits unambiguously into ref + path; with both positionals given nothing
  // is split.
  let ref: string | undefined;
  let path: string | undefined;
  if (second === undefined) {
    const splitAt = first !== undefined ? first.indexOf('/') : -1;
    if (splitAt > 0) {
      ref = first.slice(0, splitAt);
      path = first.slice(splitAt + 1);
    }
  } else {
    ref = first;
    path = second;
  }
  if (!ref || !path || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces download <ref> <path> | <ref>/<path> [--raw] [--dest PATH] [--json]');
  }
  const raw = parsed.values.raw === true;
  const client = await ctx.client();
  let bytes;
  try {
    bytes = await client.workspaces.downloadFileBytes(ref, path, {}, { raw });
  } catch (err) {
    throw requestFailure(`failed to download ${ref}/${path}`, err);
  }
  const defaultName = raw || bytes.name.endsWith('.md') ? bytes.name : `${bytes.name}.md`;
  const given = optionalText(parsed.values.dest);
  let dest: string;
  if (given) {
    let givenIsDir = false;
    try {
      givenIsDir = (await stat(given)).isDirectory();
    } catch {
      // Path does not exist yet: treat it as the file to write.
    }
    dest = givenIsDir ? resolve(given, defaultName) : resolve(given);
  } else {
    dest = resolve(defaultName);
  }
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, bytes.content);
  ctx.output.info(`downloaded ${ref}/${path}${raw ? ' (raw original)' : ' (markdown projection)'}`);
  ctx.output.result(
    { workspace: ref, path: bytes.path, output: dest, raw, bytes: bytes.content.length },
    `Wrote ${dest} (${bytes.content.length} bytes)`,
  );
}

async function downloadUrl(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, path, ...rest] = parsed.positionals;
  if (!ref || !path || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces download-url <ref> <path> [--json]');
  }
  const client = await ctx.client();
  let url;
  try {
    url = await client.workspaces.downloadUrl(ref, path);
  } catch (err) {
    throw requestFailure(`failed to resolve download for ${ref}/${path}`, err);
  }
  if (!url.url) {
    throw new CliError(`no download URL available for ${ref}/${path} — the file may not be processed yet`);
  }
  // Anyone holding this URL can fetch the file; print it, never log it.
  ctx.output.result({ path: url.path, url: url.url }, url.url);
}

async function wait(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    timeout: { type: 'string' },
    'poll-interval': { type: 'string' },
  });
  if (parsed.help) return printHelp();
  const [ref, fileRef, ...rest] = parsed.positionals;
  if (!ref || !fileRef || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces wait <ref> <file-ref> [--timeout SECONDS] [--poll-interval SECONDS] [--json]');
  }
  const timeout = positiveSeconds(parsed.values.timeout, '--timeout');
  const pollInterval = positiveSeconds(parsed.values['poll-interval'], '--poll-interval');
  const client = await ctx.client();
  let file: WorkspaceFile;
  try {
    file = await client.workspaces.waitUntilProcessed(ref, fileRef, {}, {
      ...(timeout !== undefined ? { timeoutMs: timeout * 1000 } : {}),
      ...(pollInterval !== undefined ? { pollIntervalMs: pollInterval * 1000 } : {}),
    });
  } catch (err) {
    throw requestFailure(`failed waiting for ${ref}/${fileRef} to process`, err);
  }
  ctx.output.info(`processed ${file.path}`);
  ctx.output.result(file, rowsBlock([
    ['path', file.path],
    ['file_state', file.fileState],
    ['processing_state', file.processingState ?? ''],
  ]).join('\n'));
}

// ---------- the files noun cluster ----------

async function filesList(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, ...rest] = parsed.positionals;
  if (!ref || rest.length > 0) throw new UsageError('usage: hyper workspaces files list <ref> [--json]');
  const client = await ctx.client();
  let files: WorkspaceFile[];
  try {
    files = await client.workspaces.listFiles(ref);
  } catch (err) {
    throw requestFailure(`failed to list files in ${ref}`, err);
  }
  ctx.output.result(files, {
    columns: ['PATH', 'DISPLAY', 'FILE_STATE', 'PROCESSING'],
    rows: files.map((f) => [f.path, f.displayName, f.fileState, f.processingState ?? '']),
  });
}

async function filesGet(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, path, ...rest] = parsed.positionals;
  if (!ref || !path || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces files get <ref> <path> [--json]');
  }
  const client = await ctx.client();
  let file: WorkspaceFile;
  try {
    file = await client.workspaces.getFile(ref, path);
  } catch (err) {
    throw requestFailure(`failed to get ${ref}/${path}`, err);
  }
  ctx.output.result(file, fileBlock(file));
}

async function filesUpdate(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    'display-name': { type: 'string' },
    keywords: { type: 'string', multiple: true },
    summary: { type: 'string' },
  });
  if (parsed.help) return printHelp();
  const [ref, path, ...rest] = parsed.positionals;
  if (!ref || !path || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces files update <ref> <path> [--display-name TEXT] [--keywords KW...] [--summary TEXT] [--json]');
  }
  const displayName = optionalText(parsed.values['display-name']);
  const summary = optionalText(parsed.values.summary);
  const keywords = Array.isArray(parsed.values.keywords) ? parsed.values.keywords as string[] : undefined;
  if (displayName === undefined && summary === undefined && keywords === undefined) {
    throw new UsageError('files update requires at least one of --display-name, --keywords, --summary');
  }
  const client = await ctx.client();
  let file: WorkspaceFile;
  try {
    file = await client.workspaces.updateFile(ref, path, {
      ...(displayName !== undefined ? { displayName } : {}),
      ...(keywords !== undefined ? { keywords } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
  } catch (err) {
    throw requestFailure(`failed to update ${ref}/${path}`, err);
  }
  ctx.output.info(`updated ${path}`);
  ctx.output.result(file, fileBlock(file));
}

async function filesUpload(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    'ws-path': { type: 'string' },
    'no-wait': { type: 'boolean', default: false },
  });
  if (parsed.help) return printHelp();
  const [ref, localPath, ...rest] = parsed.positionals;
  if (!ref || !localPath || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces files upload <ref> <path> [--ws-path WS-PATH] [--no-wait] [--json]');
  }
  const wsPath = optionalText(parsed.values['ws-path']);
  const noWait = parsed.values['no-wait'] === true;
  await assertReadable(localPath);

  const client = await ctx.client();
  const filename = basename(localPath);
  let file: WorkspaceFile;
  try {
    const content = await readFile(localPath);
    const blob = new Blob([new Uint8Array(content)]);
    file = await client.workspaces.uploadFile(ref, blob, {
      filename,
      ...(wsPath !== undefined ? { path: wsPath } : {}),
    });
  } catch (err) {
    throw requestFailure(`failed to upload ${localPath}`, err);
  }

  if (noWait) {
    ctx.output.info(`uploaded ${file.path}; processing is ${file.processingState ?? file.fileState}`);
    ctx.output.result(file, fileBlock(file));
    return;
  }

  if (!isProcessed(file)) {
    ctx.output.info(`uploaded ${file.path}, waiting for processing to finish…`);
    try {
      file = await client.workspaces.waitUntilProcessed(ref, file.path);
    } catch (err) {
      throw requestFailure(`upload ${file.path} did not finish processing`, err);
    }
  } else {
    ctx.output.info(`uploaded ${file.path}`);
  }
  ctx.output.result(file, fileBlock(file));
}

async function filesSearch(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, ...words] = parsed.positionals;
  if (!ref || words.length === 0) {
    throw new UsageError('usage: hyper workspaces files search <ref> <query...> [--json]');
  }
  const client = await ctx.client();
  let page;
  try {
    page = await client.workspaces.searchFiles(ref, words.join(' '));
  } catch (err) {
    throw requestFailure(`failed to search files in ${ref}`, err);
  }
  ctx.output.result(page, {
    columns: ['PATH', 'SCORE', 'MATCHES'],
    rows: page.results.map((r) => [
      r.path,
      String(r.score),
      r.matchReasons.join(', '),
    ]),
  });
}

async function filesRegenerate(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { wait: { type: 'boolean', default: false } });
  if (parsed.help) return printHelp();
  const [ref, path, ...rest] = parsed.positionals;
  if (!ref || !path || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces files regenerate <ref> <path> [--wait] [--json]');
  }
  const waitFor = parsed.values.wait === true;
  const client = await ctx.client();
  let file: WorkspaceFile;
  try {
    file = await client.workspaces.regenerateFile(ref, path);
  } catch (err) {
    throw requestFailure(`failed to regenerate ${ref}/${path}`, err);
  }
  if (waitFor) {
    ctx.output.info(`requeued ${path}, waiting for processing to finish…`);
    try {
      file = await client.workspaces.waitUntilProcessed(ref, path);
    } catch (err) {
      throw requestFailure(`regeneration of ${path} did not finish processing`, err);
    }
  } else {
    ctx.output.info(`requeued ${path}; check it with files get, or pass --wait`);
  }
  ctx.output.result(file, fileBlock(file));
}

async function filesMeta(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, path, ...rest] = parsed.positionals;
  if (!ref || !path || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces files meta <ref> <path> [--json]');
  }
  const client = await ctx.client();
  let meta;
  try {
    meta = await client.workspaces.meta(ref, path);
  } catch (err) {
    throw requestFailure(`failed to read metadata for ${ref}/${path}`, err);
  }
  ctx.output.result(meta, JSON.stringify(meta, null, 2));
}

async function filesMarkdown(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const [ref, path, ...rest] = parsed.positionals;
  if (!ref || !path || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces files markdown <ref> <path> [--json]');
  }
  const client = await ctx.client();
  try {
    if (ctx.format === 'json') {
      const document = await client.workspaces.tomdDocument(ref, path);
      ctx.output.result({ frontmatter: document.frontmatter, body: document.body, contentBody: document.contentBody });
    } else {
      const rendered = await client.workspaces.markdownFile(ref, path);
      ctx.output.result(rendered.markdown, rendered.markdown);
    }
  } catch (err) {
    throw requestFailure(`failed to render markdown for ${ref}/${path}`, err);
  }
}

async function filesDelete(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { yes: { type: 'boolean', short: 'y', default: false } });
  if (parsed.help) return printHelp();
  const [ref, path, ...rest] = parsed.positionals;
  if (!ref || !path || rest.length > 0) {
    throw new UsageError('usage: hyper workspaces files delete <ref> <path> [--yes] [--json]');
  }

  const proceed = await confirmOrAbort(ctx, {
    yes: parsed.values.yes === true,
    describe: `delete ${ref}/${path}`,
  });
  if (!proceed) return;

  const client = await ctx.client();
  try {
    await client.workspaces.deleteFile(ref, path);
  } catch (err) {
    throw requestFailure(`failed to delete ${ref}/${path}`, err);
  }
  ctx.output.info(`deleted ${path}`);
  ctx.output.result({ workspace: ref, path, deleted: true }, `Deleted ${path}`);
}

// ---------- dispatch ----------

const COMMANDS: Record<string, (ctx: CommandContext, args: string[]) => Promise<void>> = {
  list,
  get,
  search,
  create,
  ensure,
  update,
  delete: deleteWorkspace,
  grant,
  grants,
  'update-grant': updateGrant,
  revoke,
  'accept-invite': acceptInvite,
  access: accessSnapshot,
  agents,
  display,
  manifest,
  sync,
  download,
  'download-url': downloadUrl,
  wait,
};

const FILES_COMMANDS: Record<string, (ctx: CommandContext, args: string[]) => Promise<void>> = {
  list: filesList,
  get: filesGet,
  update: filesUpdate,
  upload: filesUpload,
  search: filesSearch,
  regenerate: filesRegenerate,
  meta: filesMeta,
  markdown: filesMarkdown,
  delete: filesDelete,
};

async function runFiles(ctx: CommandContext, args: string[]): Promise<void> {
  const scan = parseUniversal(args);
  const [verb] = scan.positionals;
  if (scan.help || !verb) {
    printHelp();
    return;
  }
  const handler = FILES_COMMANDS[verb];
  if (!handler) {
    throw new UsageError(`unknown workspaces files command '${verb}' (expected: ${Object.keys(FILES_COMMANDS).join(', ')})`);
  }
  const subArgs = [...args];
  subArgs.splice(scan.firstPositionalIndex, 1);
  await handler(ctx, subArgs);
}

export async function run(ctx: CommandContext, args: string[]): Promise<void> {
  const scan = parseUniversal(args);
  const [first] = scan.positionals;
  if (scan.help || !first) {
    printHelp();
    return;
  }
  if (first === 'files') {
    const filesArgs = [...args];
    filesArgs.splice(scan.firstPositionalIndex, 1);
    return runFiles(ctx, filesArgs);
  }
  const handler = COMMANDS[first];
  if (!handler) {
    throw new UsageError(`unknown workspaces command '${first}' (expected: ${Object.keys(COMMANDS).join(', ')})`);
  }
  const subArgs = [...args];
  subArgs.splice(scan.firstPositionalIndex, 1);
  await handler(ctx, subArgs);
}
