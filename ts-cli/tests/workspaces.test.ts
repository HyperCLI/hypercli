/**
 * Tests for `hyper workspaces` (src/commands/workspaces.ts).
 *
 * Mock seam: CommandContext.client is an injectable lazy factory — tests pass
 * a fake HyperCLI (workspaces + deployments namespaces) straight through ctx,
 * capturing stdout/stderr via spies. No network, no config file.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HyperCLI, Workspace, WorkspaceFile, WorkspaceGrant } from '@hypercli.com/sdk';
import * as workspaces from '../src/commands/workspaces.js';
import { exitCodeFor, printError } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';

let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let stdoutChunks: string[];
let stderrChunks: string[];

const stdout = () => stdoutChunks.join('');
const stderr = () => stderrChunks.join('');

beforeEach(() => {
  stdoutChunks = [];
  stderrChunks = [];
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof stdoutSpy;
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof stderrSpy;
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
});

// ---------- fixtures ----------

function workspaceFixture(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'workspace-1',
    name: 'Team Knowledge',
    slug: 'team-knowledge',
    description: 'Shared launch context',
    displayName: null,
    displaySlug: null,
    role: 'admin',
    createdAt: '2026-07-20T10:00:00Z',
    updatedAt: '2026-07-21T11:00:00Z',
    ...overrides,
  };
}

function grantFixture(overrides: Partial<WorkspaceGrant> = {}): WorkspaceGrant {
  return {
    id: 'grant-1',
    workspaceId: 'workspace-1',
    subjectType: 'agent',
    subjectId: 'agent-1',
    subjectEmail: null,
    role: 'viewer',
    displayName: null,
    displaySlug: null,
    isOwner: false,
    expiresAt: null,
    revokedAt: null,
    emailSent: false,
    ...overrides,
  };
}

function fileFixture(overrides: Partial<WorkspaceFile> = {}): WorkspaceFile {
  return {
    id: 'file-1',
    workspaceId: 'workspace-1',
    path: 'docs/report.pdf',
    displayName: 'report.pdf',
    currentVersionId: 'version-1',
    fileState: 'uploaded',
    uploadStatus: 'uploaded',
    processingState: 'pending',
    keywords: [],
    summary: null,
    ...overrides,
  };
}

interface FakeHandlers {
  workspaces?: Record<string, (...args: never[]) => unknown>;
  resolveAgentId?: (ref: string) => Promise<string>;
}

function fakeClient(handlers: FakeHandlers = {}): HyperCLI {
  const workspacesApi: Record<string, (...args: never[]) => unknown> = {
    list: async () => [workspaceFixture()],
    get: async () => workspaceFixture(),
    search: async (query: string) => [workspaceFixture()],
    create: async () => workspaceFixture(),
    ensureWorkspace: async () => ({ workspace: workspaceFixture(), created: true }),
    update: async () => workspaceFixture(),
    delete: async () => undefined,
    grant: async () => grantFixture(),
    listGrants: async () => [grantFixture()],
    updateGrant: async () => grantFixture({ role: 'contributor' }),
    acceptInvite: async () => grantFixture({ subjectType: 'user', subjectId: 'user-1' }),
    revokeGrant: async () => undefined,
    accessSnapshot: async () => ({ workspace: workspaceFixture(), currentRole: 'viewer', visibility: 'current-access-only', capturedAt: '2026-07-22T12:00:00.000Z', entries: null, grants: null }),
    listAgentAssociations: async () => [{ workspaceId: 'workspace-1', agentId: 'agent-1', role: 'viewer', expiresAt: null }],
    updateDisplay: async () => grantFixture({ subjectType: 'user', subjectId: 'user-1', displayName: 'Team Docs', displaySlug: 'team-docs' }),
    manifest: async () => ({ workspaceId: 'workspace-1', workspaceName: 'Team Knowledge', workspaceSlug: 'team-knowledge', snapshotId: 'snapshot-1', basePath: '/shared/team-knowledge', markdownFiles: [{ path: 'docs/report.pdf', state: 'processed' }] }),
    syncManifest: async () => ['/tmp/out/team-knowledge/docs/report.pdf.md'],
    syncAll: async () => ({ 'team-knowledge': ['/tmp/out/team-knowledge/docs/report.pdf.md'] }),
    downloadFileBytes: async () => ({ content: new Uint8Array([1, 2, 3]), path: 'docs/report.pdf', name: 'report.pdf' }),
    downloadUrl: async () => ({ fileId: 'file-1', path: 'docs/report.pdf', version: 1, url: 'https://signed.example/download?token=x', downloadCommand: '' }),
    waitUntilProcessed: async () => fileFixture({ fileState: 'processed', processingState: 'processed' }),
    listFiles: async () => [fileFixture()],
    getFile: async () => fileFixture(),
    updateFile: async () => fileFixture({ displayName: 'Renamed' }),
    uploadFile: async () => fileFixture(),
    searchFiles: async () => ({ results: [{ ...fileFixture(), matchReasons: ['keyword'], keywordScore: 0.8, vectorScore: null, score: 0.8 }], nextCursor: null, hasMore: false }),
    regenerateFile: async () => fileFixture({ fileState: 'uploaded', processingState: 'pending' }),
    meta: async () => ({ workspace: 'team-knowledge', path: 'docs/report.pdf', state: 'processed' }),
    markdownFile: async () => ({ markdownFile: { path: 'docs/report.pdf' }, markdown: '# Project\n\nBody text.\n' }),
    tomdDocument: async () => ({ markdownFile: { path: 'docs/report.pdf' }, markdown: '# Project\n', frontmatter: { path: 'docs/report.pdf', state: 'processed', extra: {} }, body: '# Project\n', contentBody: 'Body text.' }),
    deleteFile: async () => undefined,
    ...handlers.workspaces,
  };
  return {
    workspaces: workspacesApi,
    deployments: {
      resolveAgentId: handlers.resolveAgentId ?? (async (ref: string) => ref),
    },
  } as unknown as HyperCLI;
}

function makeCtx(client: HyperCLI, format: 'table' | 'json'): CommandContext {
  return {
    client: vi.fn(async () => client),
    output: createOutput(format),
    format,
  };
}

/** Capture the thrown value without try/catch noise at every call site. */
async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (err: unknown) => err,
  );
}

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'hyper-workspaces-test-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

// ---------- help / dispatch ----------

describe('hyper workspaces', () => {
  it('--help prints usage without touching the API', async () => {
    const ctx = makeCtx(fakeClient(), 'table');
    await workspaces.run(ctx, ['--help']);
    expect(ctx.client).not.toHaveBeenCalled();
    expect(stdout()).toContain('hyper workspaces');
    expect(stdout()).not.toContain('--vector');
  });

  it('nested files --help resolves offline too', async () => {
    const ctx = makeCtx(fakeClient(), 'table');
    await workspaces.run(ctx, ['files', 'upload', '--help']);
    expect(ctx.client).not.toHaveBeenCalled();
    expect(stdout()).toContain('hyper workspaces');
  });

  it('bare "files" prints group help', async () => {
    const ctx = makeCtx(fakeClient(), 'table');
    await workspaces.run(ctx, ['files']);
    expect(ctx.client).not.toHaveBeenCalled();
    expect(stdout()).toContain('hyper workspaces files list <ref>');
  });

  it('unknown command -> UsageError (exit 2) listing the verbs', async () => {
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['frobnicate']));
    expect(exitCodeFor(err)).toBe(2);
    const typed = err as Error;
    expect(typed.message).toContain("unknown workspaces command 'frobnicate'");
    printError(err);
    expect(stderr()).toContain('expected:');
  });

  it('unknown files verb -> UsageError (exit 2)', async () => {
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['files', 'frobnicate']));
    expect(exitCodeFor(err)).toBe(2);
    expect(stdout()).toBe('');
  });

  // ---------- workspace lifecycle ----------

  it('list: renders the sighting table and the raw array under --json', async () => {
    const ctx = makeCtx(fakeClient(), 'json');
    await workspaces.run(ctx, ['list', '--json']);
    const payload = JSON.parse(stdout());
    expect(payload).toHaveLength(1);
    expect(payload[0].slug).toBe('team-knowledge');
  });

  it('list: table mode shows id, slug, name and role', async () => {
    await workspaces.run(makeCtx(fakeClient(), 'table'), ['list']);
    expect(stdout()).toContain('workspace-1');
    expect(stdout()).toContain('team-knowledge');
  });

  it('get: passes the ref through verbatim and renders metadata', async () => {
    const get = vi.fn(async () => workspaceFixture());
    const client = fakeClient({ workspaces: { get: get as never } });
    await workspaces.run(makeCtx(client, 'table'), ['get', 'team knowledge/#1']);
    expect(get).toHaveBeenCalledWith('team knowledge/#1');
    expect(stdout()).toContain('workspace_id');
    expect(stdout()).toContain('team-knowledge');
  });

  it('get 409: backend detail is preserved in the error', async () => {
    const { APIError } = await import('@hypercli.com/sdk');
    const get = vi.fn(async () => {
      throw new APIError(409, 'Workspace display slug is ambiguous; use workspace ID');
    });
    const client = fakeClient({ workspaces: { get: get as never } });
    const err = await failure(workspaces.run(makeCtx(client, 'table'), ['get', 'docs']));
    expect(exitCodeFor(err)).toBe(1);
    printError(err);
    expect(stderr()).toContain('HTTP 409');
    expect(stderr()).toContain('Workspace display slug is ambiguous; use workspace ID');
  });

  it('search: joins the query words into one string', async () => {
    const search = vi.fn(async (query: string) => [workspaceFixture()]);
    const client = fakeClient({ workspaces: { search: search as never } });
    await workspaces.run(makeCtx(client, 'table'), ['search', 'launch', 'handoff']);
    expect(search).toHaveBeenCalledWith('launch handoff');
  });

  it('search without a query -> UsageError', async () => {
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['search']));
    expect(exitCodeFor(err)).toBe(2);
  });

  it('create: sends only the provided flags', async () => {
    const create = vi.fn(async () => workspaceFixture());
    const client = fakeClient({ workspaces: { create: create as never } });
    await workspaces.run(makeCtx(client, 'table'), ['create', 'Team Knowledge', '--slug', 'team-knowledge', '--description', 'Context']);
    expect(create).toHaveBeenCalledWith({ name: 'Team Knowledge', slug: 'team-knowledge', description: 'Context' });
    expect(stderr()).toContain('created team-knowledge');
  });

  it('ensure: reports reused honestly in table mode', async () => {
    const ensure = vi.fn(async () => ({ workspace: workspaceFixture(), created: false }));
    const client = fakeClient({ workspaces: { ensureWorkspace: ensure as never } });
    await workspaces.run(makeCtx(client, 'table'), ['ensure', 'Team Knowledge']);
    expect(ensure).toHaveBeenCalledWith({ name: 'Team Knowledge' });
    expect(stderr()).toContain('reused existing team-knowledge');
    expect(stdout()).toContain('reused');
  });

  it('ensure --json: the record carries the created flag', async () => {
    const ctx = makeCtx(fakeClient(), 'json');
    await workspaces.run(ctx, ['ensure', 'Team Knowledge', '--json']);
    const payload = JSON.parse(stdout());
    expect(payload.created).toBe(true);
    expect(payload.slug).toBe('team-knowledge');
  });

  it('update: requires at least one field flag and never calls the API without one', async () => {
    const update = vi.fn(async () => workspaceFixture());
    const client = fakeClient({ workspaces: { update: update as never } });
    const err = await failure(workspaces.run(makeCtx(client, 'table'), ['update', 'team-knowledge']));
    expect(exitCodeFor(err)).toBe(2);
    expect(update).not.toHaveBeenCalled();
  });

  it('update: sends only the flags given', async () => {
    const update = vi.fn(async () => workspaceFixture());
    const client = fakeClient({ workspaces: { update: update as never } });
    await workspaces.run(makeCtx(client, 'table'), ['update', 'team-knowledge', '--description', 'New context']);
    expect(update).toHaveBeenCalledWith('team-knowledge', { description: 'New context' });
  });

  it('delete: non-TTY without --yes refuses (exit 1) and never calls the API', async () => {
    const del = vi.fn(async () => undefined);
    const client = fakeClient({ workspaces: { delete: del as never } });
    const err = await failure(workspaces.run(makeCtx(client, 'table'), ['delete', 'team-knowledge']));
    expect(exitCodeFor(err)).toBe(1);
    printError(err);
    expect(stderr()).toContain('--yes');
    expect(del).not.toHaveBeenCalled();
  });

  it('delete --json skips the prompt and reports deleted', async () => {
    const del = vi.fn(async () => undefined);
    const client = fakeClient({ workspaces: { delete: del as never } });
    const ctx = makeCtx(client, 'json');
    await workspaces.run(ctx, ['delete', 'team-knowledge', '--json']);
    expect(del).toHaveBeenCalledWith('team-knowledge');
    expect(JSON.parse(stdout())).toEqual({ workspace: 'team-knowledge', deleted: true });
    expect(stderr()).toContain('deleted team-knowledge');
  });

  // ---------- grants and invites ----------

  it('grant: resolves agent refs through the deployments resolver before granting', async () => {
    const grant = vi.fn(async () => grantFixture({ subjectType: 'agent', subjectId: 'agent-uuid', role: 'contributor' }));
    const resolveAgentId = vi.fn(async () => 'agent-uuid');
    const client = fakeClient({ workspaces: { grant: grant as never }, resolveAgentId });
    await workspaces.run(makeCtx(client, 'table'), ['grant', 'team-knowledge', 'agent', 'research-agent', '--role', 'contributor']);
    expect(resolveAgentId).toHaveBeenCalledWith('research-agent');
    expect(grant).toHaveBeenCalledWith('team-knowledge', {
      subjectType: 'agent',
      subjectId: 'agent-uuid',
      role: 'contributor',
    });
  });

  it('grant --email: invites a user by email, sends no subject id, and surfaces the pending invite', async () => {
    const grant = vi.fn(async () => grantFixture({
      subjectType: 'user',
      subjectId: 'email:bob@example.com',
      subjectEmail: 'bob@example.com',
      role: 'contributor',
      emailSent: true,
    }));
    const client = fakeClient({ workspaces: { grant: grant as never } });
    const ctx = makeCtx(client, 'table');
    await workspaces.run(ctx, ['grant', 'team-knowledge', 'user', 'bob@example.com', '--email', '--role', 'contributor']);
    expect(grant).toHaveBeenCalledWith('team-knowledge', {
      subjectType: 'user',
      subjectEmail: 'bob@example.com',
      role: 'contributor',
    });
    expect(stderr()).toContain('pending invite for bob@example.com');
    expect(stdout()).toContain('email_sent');
  });

  it('grant --email with an agent subject -> UsageError', async () => {
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['grant', 'ws', 'agent', 'x@y.z', '--email']));
    expect(exitCodeFor(err)).toBe(2);
  });

  it('grant: rejects an unknown role before calling the API', async () => {
    const grant = vi.fn(async () => grantFixture());
    const client = fakeClient({ workspaces: { grant: grant as never } });
    const err = await failure(workspaces.run(makeCtx(client, 'table'), ['grant', 'ws', 'agent', 'a1', '--role', 'owner']));
    expect(exitCodeFor(err)).toBe(2);
    expect(grant).not.toHaveBeenCalled();
  });

  it('grant: rejects an unparseable --expires-at before calling the API', async () => {
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['grant', 'ws', 'agent', 'a1', '--expires-at', 'never']));
    expect(exitCodeFor(err)).toBe(2);
    expect((err as Error).message).toContain('--expires-at');
  });

  it('grants: lists grants with the pending invite surfaced as subject email', async () => {
    const listGrants = vi.fn(async () => [
      grantFixture(),
      grantFixture({ id: 'grant-2', subjectType: 'user', subjectId: 'email:bob@example.com', subjectEmail: 'bob@example.com', role: 'contributor' }),
    ]);
    const client = fakeClient({ workspaces: { listGrants: listGrants as never } });
    await workspaces.run(makeCtx(client, 'table'), ['grants', 'team-knowledge']);
    expect(listGrants).toHaveBeenCalledWith('team-knowledge');
    expect(stdout()).toContain('email:bob@example.com');
    expect(stdout()).toContain('bob@example.com');
  });

  it('update-grant: translates none to a null expiration and requires a flag', async () => {
    const updateGrant = vi.fn(async () => grantFixture({ role: 'viewer', expiresAt: null }));
    const client = fakeClient({ workspaces: { updateGrant: updateGrant as never } });
    await workspaces.run(makeCtx(client, 'table'), ['update-grant', 'ws', 'grant-1', '--role', 'viewer', '--expires-at', 'none']);
    expect(updateGrant).toHaveBeenCalledWith('ws', 'grant-1', { role: 'viewer', expiresAt: null });
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['update-grant', 'ws', 'grant-1']));
    expect(exitCodeFor(err)).toBe(2);
  });

  it('revoke: --yes skips the prompt and revokes', async () => {
    const revokeGrant = vi.fn(async () => undefined);
    const client = fakeClient({ workspaces: { revokeGrant: revokeGrant as never } });
    await workspaces.run(makeCtx(client, 'table'), ['revoke', 'ws', 'grant-9', '--yes']);
    expect(revokeGrant).toHaveBeenCalledWith('ws', 'grant-9');
    expect(stdout()).toContain('Revoked grant-9');
  });

  it('revoke: non-TTY without --yes refuses and never calls the API', async () => {
    const revokeGrant = vi.fn(async () => undefined);
    const client = fakeClient({ workspaces: { revokeGrant: revokeGrant as never } });
    const err = await failure(workspaces.run(makeCtx(client, 'table'), ['revoke', 'ws', 'grant-9']));
    expect(exitCodeFor(err)).toBe(1);
    printError(err);
    expect(stderr()).toContain('--yes');
    expect(revokeGrant).not.toHaveBeenCalled();
  });

  it('accept-invite: 409 expiry detail passes through to the error message', async () => {
    const { APIError } = await import('@hypercli.com/sdk');
    const acceptInvite = vi.fn(async () => {
      throw new APIError(409, 'Workspace invite has expired');
    });
    const client = fakeClient({ workspaces: { acceptInvite: acceptInvite as never } });
    const err = await failure(workspaces.run(makeCtx(client, 'table'), ['accept-invite', 'grant-9']));
    expect(exitCodeFor(err)).toBe(1);
    printError(err);
    expect(stderr()).toContain('Workspace invite has expired');
  });

  it('accept-invite: success reports the workspace and role', async () => {
    const ctx = makeCtx(fakeClient(), 'table');
    await workspaces.run(ctx, ['accept-invite', 'grant-1']);
    expect(stderr()).toContain('accepted invite');
    expect(stdout()).toContain('grant_id');
  });

  it('access: renders visibility honestly for non-admins', async () => {
    await workspaces.run(makeCtx(fakeClient(), 'table'), ['access', 'ws']);
    expect(stdout()).toContain('current-access-only');
    expect(stdout()).not.toContain('Direct access');
  });

  it('agents: lists the admin-only agent associations; the SDK admin error is preserved', async () => {
    const client = fakeClient();
    await workspaces.run(makeCtx(client, 'table'), ['agents', 'ws']);
    expect(stdout()).toContain('agent-1');
    const restricted = fakeClient({
      workspaces: {
        listAgentAssociations: (async () => {
          throw new Error('Workspace agent associations are available only to Workspace admins.');
        }) as never,
      },
    });
    const err = await failure(workspaces.run(makeCtx(restricted, 'table'), ['agents', 'ws']));
    expect(exitCodeFor(err)).toBe(1);
    printError(err);
    expect(stderr()).toContain('available only to Workspace admins');
  });

  it('display: requires --name or --slug; sends only the given one', async () => {
    const updateDisplay = vi.fn(async () => grantFixture({ displayName: 'Team Docs' }));
    const client = fakeClient({ workspaces: { updateDisplay: updateDisplay as never } });
    await workspaces.run(makeCtx(client, 'table'), ['display', 'ws', '--slug', 'team-docs']);
    expect(updateDisplay).toHaveBeenCalledWith('ws', { displaySlug: 'team-docs' });
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['display', 'ws']));
    expect(exitCodeFor(err)).toBe(2);
  });

  // ---------- content ----------

  it('manifest: renders the snapshot summary and file count', async () => {
    await workspaces.run(makeCtx(fakeClient(), 'table'), ['manifest', 'ws']);
    expect(stdout()).toContain('snapshot_id');
    expect(stdout()).toContain('1');
  });

  it('sync: requires --output-dir; a ref and --all are mutually exclusive', async () => {
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['sync', 'ws']));
    expect(exitCodeFor(err)).toBe(2);
    const both = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['sync', 'ws', '--all', '--output-dir', '/tmp/x']));
    expect(exitCodeFor(both)).toBe(2);
    const neither = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['sync', '--output-dir', '/tmp/x']));
    expect(exitCodeFor(neither)).toBe(2);
  });

  it('sync: single ref syncs one manifest and reports the written files', async () => {
    const syncManifest = vi.fn(async () => ['/tmp/out/team-knowledge/docs/report.pdf.md']);
    const client = fakeClient({ workspaces: { syncManifest: syncManifest as never } });
    await workspaces.run(makeCtx(client, 'table'), ['sync', 'team-knowledge', '--output-dir', '/tmp/out']);
    expect(syncManifest).toHaveBeenCalledWith('team-knowledge', '/tmp/out', {}, { readyOnly: false });
    expect(stdout()).toContain('/tmp/out/team-knowledge/docs/report.pdf.md');
  });

  it('sync --all: syncs every workspace, keyed by slug', async () => {
    const syncAll = vi.fn(async () => ({ 'team-knowledge': ['/a.md'] }));
    const client = fakeClient({ workspaces: { syncAll: syncAll as never } });
    const ctx = makeCtx(client, 'json');
    await workspaces.run(ctx, ['sync', '--all', '--ready-only', '--output-dir', '/tmp/out', '--json']);
    expect(syncAll).toHaveBeenCalledWith('/tmp/out', {}, { readyOnly: true });
    const payload = JSON.parse(stdout());
    expect(payload.workspaces['team-knowledge']).toEqual(['/a.md']);
  });

  it('download: writes the markdown projection under an .md name, and originals with --raw', async () => {
    const downloadFileBytes = vi.fn(async () => ({ content: new Uint8Array([1, 2, 3]), path: 'docs/report.pdf', name: 'report.pdf' }));
    const client = fakeClient({ workspaces: { downloadFileBytes } as never });
    const dest = join(workDir, 'downloads');
    await (await import('node:fs/promises')).mkdir(dest);
    await workspaces.run(makeCtx(client, 'table'), ['download', 'ws', 'docs/report.pdf', '--dest', dest]);
    expect(downloadFileBytes).toHaveBeenCalledWith('ws', 'docs/report.pdf', {}, { raw: false });
    const { readFile } = await import('node:fs/promises');
    const written = await readFile(join(dest, 'report.pdf.md'));
    expect(Array.from(written)).toEqual([1, 2, 3]);

    const rawClient = fakeClient({ workspaces: { downloadFileBytes: (async () => ({ content: new Uint8Array([9]), path: 'docs/report.pdf', name: 'report.pdf' })) as never } });
    await workspaces.run(makeCtx(rawClient, 'table'), ['download', 'ws', 'docs/report.pdf', '--raw', '--dest', dest]);
    const rawWritten = await readFile(join(dest, 'report.pdf'));
    expect(Array.from(rawWritten)).toEqual([9]);
  });

  it('download --json reports the destination and size, never the bytes', async () => {
    const dest = join(workDir, 'out.md');
    const ctx = makeCtx(fakeClient(), 'json');
    await workspaces.run(ctx, ['download', 'ws', 'docs/report.pdf', '--dest', dest, '--json']);
    const payload = JSON.parse(stdout());
    expect(payload.output).toBe(dest);
    expect(payload.raw).toBe(false);
    expect(payload.bytes).toBe(3);
    expect(stdout()).not.toContain('"content"');
  });

  it('download: accepts the backend-advertised joined form <ref>/<path>', async () => {
    const downloadFileBytes = vi.fn(async () => ({ content: new Uint8Array([1, 2, 3]), path: 'docs/report.pdf', name: 'report.pdf' }));
    const client = fakeClient({ workspaces: { downloadFileBytes } as never });
    const ctx = makeCtx(client, 'json');
    const dest = join(workDir, 'joined-report.pdf');
    await workspaces.run(ctx, ['download', 'team-knowledge/docs/report.pdf', '--raw', '--dest', dest, '--json']);
    // The combined positional splits at the first slash; file paths keep theirs.
    expect(downloadFileBytes).toHaveBeenCalledWith('team-knowledge', 'docs/report.pdf', {}, { raw: true });
    expect(JSON.parse(stdout())).toMatchObject({ path: 'docs/report.pdf', raw: true });
  });

  it('download: with both positionals a first containing "/" is never split', async () => {
    const downloadFileBytes = vi.fn(async () => ({ content: new Uint8Array([4]), path: 'doc.md', name: 'doc.md' }));
    const client = fakeClient({ workspaces: { downloadFileBytes } as never });
    const ctx = makeCtx(client, 'json');
    const dest = join(workDir, 'plain-doc.md');
    await workspaces.run(ctx, ['download', 'weird/ref', 'doc.md', '--dest', dest, '--json']);
    expect(downloadFileBytes).toHaveBeenCalledWith('weird/ref', 'doc.md', {}, { raw: false });
  });

  it('download: a lone positional without a "/" is a usage error, never a fetch', async () => {
    const downloadFileBytes = vi.fn(async () => ({ content: new Uint8Array(), path: 'x', name: 'x' }));
    const client = fakeClient({ workspaces: { downloadFileBytes } as never });
    const err = await failure(workspaces.run(makeCtx(client, 'table'), ['download', 'team-knowledge']));
    expect(exitCodeFor(err)).toBe(2);
    // "slug/" splits but leaves an empty path: still a usage error.
    const trailing = await failure(workspaces.run(makeCtx(client, 'table'), ['download', 'team-knowledge/']));
    expect(exitCodeFor(trailing)).toBe(2);
    expect(downloadFileBytes).not.toHaveBeenCalled();
  });

  it('download-url: prints only the URL; a null URL is an honest error', async () => {
    const ctx = makeCtx(fakeClient(), 'json');
    await workspaces.run(ctx, ['download-url', 'ws', 'docs/report.pdf', '--json']);
    const payload = JSON.parse(stdout());
    expect(payload.url).toBe('https://signed.example/download?token=x');
    const absent = fakeClient({ workspaces: { downloadUrl: (async () => ({ fileId: 'file-1', path: 'docs/report.pdf', version: 1, url: null, downloadCommand: '' })) as never } });
    const err = await failure(workspaces.run(makeCtx(absent, 'table'), ['download-url', 'ws', 'docs/report.pdf']));
    expect(exitCodeFor(err)).toBe(1);
    expect((err as Error).message).toContain('no download URL available');
  });

  it('wait: translates seconds into the SDK millisecond options', async () => {
    const waitUntilProcessed = vi.fn(async () => fileFixture({ fileState: 'processed', processingState: 'processed' }));
    const client = fakeClient({ workspaces: { waitUntilProcessed: waitUntilProcessed as never } });
    await workspaces.run(makeCtx(client, 'table'), ['wait', 'ws', 'docs/report.pdf', '--timeout', '5', '--poll-interval', '1']);
    expect(waitUntilProcessed).toHaveBeenCalledWith('ws', 'docs/report.pdf', {}, { timeoutMs: 5000, pollIntervalMs: 1000 });
  });

  it('wait: rejects non-positive timeouts as usage errors', async () => {
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['wait', 'ws', 'p', '--timeout', '0']));
    expect(exitCodeFor(err)).toBe(2);
  });

  // ---------- files cluster ----------

  it('files list: renders paths and states', async () => {
    await workspaces.run(makeCtx(fakeClient(), 'table'), ['files', 'list', 'ws']);
    expect(stdout()).toContain('docs/report.pdf');
    expect(stdout()).toContain('uploaded');
  });

  it('files get: renders file metadata', async () => {
    await workspaces.run(makeCtx(fakeClient(), 'table'), ['files', 'get', 'ws', 'docs/report.pdf']);
    expect(stdout()).toContain('file_state');
    expect(stdout()).toContain('processing_state');
  });

  it('files update: sends only the given fields (keywords repeat per flag)', async () => {
    const updateFile = vi.fn(async () => fileFixture());
    const client = fakeClient({ workspaces: { updateFile: updateFile as never } });
    await workspaces.run(makeCtx(client, 'table'), ['files', 'update', 'ws', 'p', '--display-name', 'Brief', '--keywords', 'launch', '--keywords', 'pricing']);
    expect(updateFile).toHaveBeenCalledWith('ws', 'p', { displayName: 'Brief', keywords: ['launch', 'pricing'] });
  });

  it('files update: requires at least one field flag', async () => {
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['files', 'update', 'ws', 'p']));
    expect(exitCodeFor(err)).toBe(2);
  });

  it('files upload: missing local file -> CliError naming the path, API never touched', async () => {
    const uploadFile = vi.fn(async () => fileFixture());
    const client = fakeClient({ workspaces: { uploadFile: uploadFile as never } });
    const ctx = makeCtx(client, 'json');
    const missing = join(workDir, 'nope.pdf');
    const err = await failure(workspaces.run(ctx, ['files', 'upload', 'ws', missing, '--json']));
    expect(exitCodeFor(err)).toBe(1);
    printError(err);
    expect(stderr()).toContain('cannot read file');
    expect(uploadFile).not.toHaveBeenCalled();
    expect(ctx.client).not.toHaveBeenCalled();
  });

  it('files upload: waits for processing by default and reports the processed state', async () => {
    const uploadFile = vi.fn(async () => fileFixture({ fileState: 'uploaded', processingState: 'pending' }));
    const waitUntilProcessed = vi.fn(async () => fileFixture({ fileState: 'processed', processingState: 'processed' }));
    const client = fakeClient({ workspaces: { uploadFile: uploadFile as never, waitUntilProcessed: waitUntilProcessed as never } });
    const ctx = makeCtx(client, 'json');
    const source = join(workDir, 'brief.pdf');
    await writeFile(source, Buffer.from('%PDF-1.4'));
    await workspaces.run(ctx, ['files', 'upload', 'team-knowledge', source, '--ws-path', 'docs/brief.pdf', '--json']);
    expect(uploadFile).toHaveBeenCalledWith('team-knowledge', expect.any(Blob), { filename: 'brief.pdf', path: 'docs/brief.pdf' });
    expect(waitUntilProcessed).toHaveBeenCalledWith('team-knowledge', 'docs/report.pdf');
    expect(stderr()).toContain('waiting for processing');
    expect(JSON.parse(stdout()).fileState).toBe('processed');
  });

  it('files upload --no-wait: returns immediately with the processing state', async () => {
    const waitUntilProcessed = vi.fn(async () => fileFixture({ fileState: 'processed', processingState: 'processed' }));
    const client = fakeClient({ workspaces: { waitUntilProcessed: waitUntilProcessed as never } });
    const source = join(workDir, 'brief.pdf');
    await writeFile(source, Buffer.from('%PDF-1.4'));
    await workspaces.run(makeCtx(client, 'table'), ['files', 'upload', 'ws', source, '--no-wait']);
    expect(waitUntilProcessed).not.toHaveBeenCalled();
    expect(stderr()).toContain('processing is pending');
  });

  it('files upload: an already-processed upload does not wait', async () => {
    const waitUntilProcessed = vi.fn(async () => fileFixture());
    const client = fakeClient({
      workspaces: {
        uploadFile: (async () => fileFixture({ fileState: 'processed', processingState: 'processed' })) as never,
        waitUntilProcessed: waitUntilProcessed as never,
      },
    });
    const source = join(workDir, 'brief.pdf');
    await writeFile(source, Buffer.from('%PDF-1.4'));
    await workspaces.run(makeCtx(client, 'table'), ['files', 'upload', 'ws', source]);
    expect(waitUntilProcessed).not.toHaveBeenCalled();
  });

  it('files search: emits the honest page contract and scores', async () => {
    const ctx = makeCtx(fakeClient(), 'json');
    await workspaces.run(ctx, ['files', 'search', 'ws', 'visual', 'language', '--json']);
    const payload = JSON.parse(stdout());
    expect(payload.hasMore).toBe(false);
    expect(payload.nextCursor).toBeNull();
    expect(payload.results[0].keywordScore).toBe(0.8);
    expect(payload.results[0].vectorScore).toBeNull();
  });

  it('files search --vector is not a flag this CLI exposes', async () => {
    const err = await failure(workspaces.run(makeCtx(fakeClient(), 'table'), ['files', 'search', 'ws', 'q', '--vector']));
    expect(exitCodeFor(err)).toBe(2);
  });

  it('files regenerate: requeues without waiting unless --wait is given', async () => {
    const waitUntilProcessed = vi.fn(async () => fileFixture());
    const client = fakeClient({ workspaces: { waitUntilProcessed: waitUntilProcessed as never } });
    await workspaces.run(makeCtx(client, 'table'), ['files', 'regenerate', 'ws', 'docs/report.pdf']);
    expect(waitUntilProcessed).not.toHaveBeenCalled();
    expect(stderr()).toContain('requeued docs/report.pdf');
    await workspaces.run(makeCtx(client, 'table'), ['files', 'regenerate', 'ws', 'docs/report.pdf', '--wait']);
    expect(waitUntilProcessed).toHaveBeenCalledWith('ws', 'docs/report.pdf');
  });

  it('files meta: prints the raw server metadata as pretty JSON', async () => {
    await workspaces.run(makeCtx(fakeClient(), 'table'), ['files', 'meta', 'ws', 'docs/report.pdf']);
    expect(stdout()).toContain('"state": "processed"');
  });

  it('files markdown: prints the markdown body in table mode', async () => {
    await workspaces.run(makeCtx(fakeClient(), 'table'), ['files', 'markdown', 'ws', 'docs/report.pdf']);
    expect(stdout()).toContain('# Project');
  });

  it('files markdown --json emits the parsed {frontmatter, body, contentBody} document', async () => {
    const ctx = makeCtx(fakeClient(), 'json');
    await workspaces.run(ctx, ['files', 'markdown', 'ws', 'docs/report.pdf', '--json']);
    const payload = JSON.parse(stdout());
    expect(payload.frontmatter.path).toBe('docs/report.pdf');
    expect(payload.body).toContain('# Project');
    expect(payload.contentBody).toBe('Body text.');
  });

  it('files delete: non-TTY refusal, --yes deletes, --json skips the prompt', async () => {
    const deleteFile = vi.fn(async () => undefined);
    const client = fakeClient({ workspaces: { deleteFile: deleteFile as never } });
    const err = await failure(workspaces.run(makeCtx(client, 'table'), ['files', 'delete', 'ws', 'docs/report.pdf']));
    expect(exitCodeFor(err)).toBe(1);
    expect(deleteFile).not.toHaveBeenCalled();
    await workspaces.run(makeCtx(client, 'json'), ['files', 'delete', 'ws', 'docs/report.pdf', '--json']);
    expect(deleteFile).toHaveBeenCalledWith('ws', 'docs/report.pdf');
    expect(JSON.parse(stdout())).toEqual({ workspace: 'ws', path: 'docs/report.pdf', deleted: true });
  });
});
