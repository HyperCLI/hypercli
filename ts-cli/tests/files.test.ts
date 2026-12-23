/**
 * Tests for `hyper files` (src/commands/files.ts).
 *
 * Mock seam: CommandContext.client is an injectable lazy factory — tests pass
 * a fake HyperCLI straight through ctx, capturing stdout/stderr via spies.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { File as HyperFile, SessionFileStat, HyperCLI } from '@hypercli.com/sdk';
import * as files from '../src/commands/files.js';
import { CliError, exitCodeFor, printError, UsageError } from '../src/core/errors.js';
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

function fileFixture(overrides: Partial<HyperFile> = {}): HyperFile {
  return {
    id: 'file_123',
    userId: 'user_123',
    filename: 'image.png',
    contentType: 'image/png',
    fileSize: 2048,
    url: 's3://hypercli/files/file_123.png',
    downloadUrl: 'https://storage.example/file?signature=private',
    expiresAt: '2026-10-01T00:00:00Z',
    state: 'done',
    error: null,
    createdAt: '2026-09-01T00:00:00Z',
    ...overrides,
  };
}

interface FakeHandlers {
  upload?: (path: string) => Promise<HyperFile>;
  get?: (fileId: string) => Promise<HyperFile>;
  delete?: (fileId: string) => Promise<unknown>;
  downloadUrl?: (fileId: string) => Promise<string>;
}

function fakeClient(handlers: FakeHandlers = {}): HyperCLI {
  return {
    files: {
      upload: handlers.upload ?? (async () => fileFixture()),
      get: handlers.get ?? (async () => fileFixture()),
      downloadUrl: handlers.downloadUrl,
      delete: handlers.delete ?? (async () => ({})),
      isReady: (f: HyperFile) => f.state === 'done',
      waitReady: async (fileId: string) => fileFixture({ id: fileId }),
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

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'hyper-files-test-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

// ---------- tests ----------

describe('hyper files', () => {
  it('upload: missing file -> CliError naming the path, API never touched', async () => {
    const upload = vi.fn(async () => fileFixture());
    const client = fakeClient({ upload });
    const ctx = makeCtx(client, 'json');
    const missing = join(workDir, 'nope.png');

    const err: unknown = await files.run(ctx, ['upload', missing, '--json']).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeTruthy();
    expect(exitCodeFor(err)).toBe(1);
    printError(err);
    expect(stderr()).toContain(missing);
    expect(stdout()).toBe('');
    expect(upload).not.toHaveBeenCalled();
    expect(ctx.client).not.toHaveBeenCalled();
  });

  it('upload: prints the id record (table) and stderr info carries id + url', async () => {
    const client = fakeClient();
    const ctx = makeCtx(client, 'table');
    const source = join(workDir, 'image.png');
    await writeFile(source, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    await files.run(ctx, ['upload', source]);

    const out = stdout();
    expect(out).toContain('file_123');
    expect(out).toContain('image.png');
    expect(out).toContain('s3://hypercli/files/file_123.png');
    expect(stderr()).toContain('file_123');
  });

  it('upload --json: raw record on stdout', async () => {
    const client = fakeClient();
    const ctx = makeCtx(client, 'json');
    const source = join(workDir, 'image.png');
    await writeFile(source, Buffer.from([1, 2, 3]));

    await files.run(ctx, ['upload', source, '--json']);

    const payload = JSON.parse(stdout());
    expect(payload.id).toBe('file_123');
    expect(payload.filename).toBe('image.png');
    expect(payload.fileSize).toBe(2048);
    expect(payload.expiresAt).toBe('2026-10-01T00:00:00Z');
    expect(stdout() + stderr()).not.toContain('signature=private');
  });

  it('prints the signed URL only on explicit download output', async () => {
    const signed = 'https://storage.example/file?signature=private';
    const downloadUrl = vi.fn().mockResolvedValueOnce(signed).mockRejectedValueOnce(new Error(signed));
    const ctx = makeCtx(fakeClient({ downloadUrl }), 'json');
    await files.run(ctx, ['download-url', 'file_123', '--json']);
    expect(downloadUrl).toHaveBeenCalledWith('file_123');
    expect(JSON.parse(stdout())).toEqual({ id: 'file_123', downloadUrl: signed });
    await expect(files.run(ctx, ['download-url', 'file_123'])).rejects.toThrow('failed to resolve download: request failed');
    expect(stderr()).toBe('');
  });

  it('upload: waits for processing when the upload is not yet ready', async () => {
    const waitReady = vi.fn(async (id: string) => fileFixture({ id, state: 'done' }));
    const client = {
      files: {
        upload: async () => fileFixture({ state: 'processing' }),
        isReady: (f: HyperFile) => f.state === 'done',
        waitReady,
      },
    } as unknown as HyperCLI;
    const ctx = makeCtx(client, 'json');
    const source = join(workDir, 'image.png');
    await writeFile(source, Buffer.from([1]));

    await files.run(ctx, ['upload', source, '--json']);

    expect(waitReady).toHaveBeenCalledWith('file_123');
    const payload = JSON.parse(stdout());
    expect(payload.state).toBe('done');
  });

  it('upload: accepts a synchronous legacy upload with a raw URL and no state', async () => {
    const client = fakeClient({ upload: async () => fileFixture({ state: null }) });
    const wait = vi.spyOn(client.files, 'waitReady');
    const path = join(workDir, 'empty.bin');
    await writeFile(path, Buffer.alloc(0));
    await files.run(makeCtx(client, 'json'), ['upload', path, '--json']);
    expect(wait).not.toHaveBeenCalled();
    expect(JSON.parse(stdout()).state).toBeNull();
  });

  it.each([
    ['notes.txt', Buffer.from('arbitrary text\n'), 'text/plain'],
    ['archive.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'application/zip'],
    ['report.pdf', Buffer.from('%PDF-1.7\n'), 'application/pdf'],
    ['payload.bin', Buffer.from([0x00, 0xff, 0x7f]), 'application/octet-stream'],
    ['Makefile', Buffer.from('all:\n\t@true\n'), 'application/octet-stream'],
    ['PHOTO.PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png'],
  ])('upload --json: accepts arbitrary file %s (%s)', async (filename, bytes, contentType) => {
    const source = join(workDir, filename);
    await writeFile(source, bytes);
    const upload = vi.fn(async () => fileFixture({
      filename,
      contentType,
      fileSize: bytes.length,
      url: `s3://hypercli-files/user_123/file_123/${filename}`,
    }));
    const client = fakeClient({ upload });
    const ctx = makeCtx(client, 'json');

    await files.run(ctx, ['upload', source, '--json']);

    expect(upload).toHaveBeenCalledWith(source);
    const payload = JSON.parse(stdout());
    expect(payload).toMatchObject({
      id: 'file_123',
      filename,
      contentType,
      fileSize: bytes.length,
      state: 'done',
    });
    expect(stdout() + stderr()).not.toContain('signature=private');
  });

  it('get: renders id/name/url/created/size', async () => {
    const get = vi.fn(async () => fileFixture());
    const client = fakeClient({ get });
    const ctx = makeCtx(client, 'table');

    await files.run(ctx, ['get', 'file_123']);

    expect(get).toHaveBeenCalledWith('file_123');
    const out = stdout();
    expect(out).toContain('file_123');
    expect(out).toContain('image.png');
    expect(out).toContain('s3://hypercli/files/file_123.png');
    expect(out).toContain('2026-09-01T00:00:00Z');
    expect(out).toContain('2048');
  });

  it('delete --json: proceeds without any prompt', async () => {
    const del = vi.fn(async () => ({}));
    const client = fakeClient({ delete: del });
    const ctx = makeCtx(client, 'json');

    await files.run(ctx, ['delete', 'file_123', '--json']);

    expect(del).toHaveBeenCalledWith('file_123');
    const payload = JSON.parse(stdout());
    expect(payload).toEqual({ id: 'file_123', deleted: true });
  });

  it('delete: non-TTY without --yes/--json refuses (exit 1) and never calls the API', async () => {
    const del = vi.fn(async () => ({}));
    const client = fakeClient({ delete: del });
    const ctx = makeCtx(client, 'table');

    const err: unknown = await files.run(ctx, ['delete', 'file_123']).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeTruthy();
    expect(exitCodeFor(err)).toBe(1);
    printError(err);
    expect(stderr()).toContain('--yes');
    expect(del).not.toHaveBeenCalled();
  });

  it('delete --yes: skips the prompt and deletes', async () => {
    const del = vi.fn(async () => ({}));
    const client = fakeClient({ delete: del });
    const ctx = makeCtx(client, 'table');

    await files.run(ctx, ['delete', 'file_123', '--yes']);

    expect(del).toHaveBeenCalledWith('file_123');
    expect(stdout()).toContain('Deleted file_123');
  });

  it('unknown subcommand -> UsageError (exit 2)', async () => {
    const client = fakeClient();
    const ctx = makeCtx(client, 'table');

    const err: unknown = await files.run(ctx, ['frobnicate']).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeTruthy();
    expect(exitCodeFor(err)).toBe(2);
    expect(stdout()).toBe('');
  });

  it('--help prints help without touching the API', async () => {
    const client = fakeClient();
    const ctx = makeCtx(client, 'table');

    await files.run(ctx, ['--help']);

    expect(ctx.client).not.toHaveBeenCalled();
    expect(stdout()).toContain('hyper files');
  });
});

// ---------- session fixtures ----------

const SESSION = '0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92';

function sessionStatFixture(overrides: Partial<SessionFileStat> = {}): SessionFileStat {
  return {
    sessionId: SESSION,
    fileId: '1c8d6f5e-9a2b-4c3d-8e7f-a0b1c2d3e4f5',
    revisionId: '2d9e706f-8b3c-4d4e-9f60-b1c2d3e4f5a6',
    path: 'research/report.pdf',
    filename: 'report.pdf',
    contentType: 'application/pdf',
    sizeBytes: 11,
    sha256: 'a'.repeat(64),
    uploadedBy: { userId: 'user-1' },
    createdAt: '2026-12-01T00:00:00Z',
    uploadedAt: '2026-12-01T00:00:01Z',
    publishedAt: '2026-12-01T00:00:02Z',
    deletedAt: null,
    modifiedAt: '2026-12-02T03:04:05Z',
    summary: null,
    keywords: [],
    summaryMd: null,
    keywordsMd: null,
    summaryStatus: 'notrun',
    summarizedAt: null,
    tomdStatus: 'done',
    partCount: 2,
    ...overrides,
  };
}

it('session delete uses the exact logical UUID and never falls through to account deletion', async () => {
  const del = vi.fn(async () => ({ sessionId: SESSION, fileId: SESSION, deletedAt: '2026-12-01T00:00:00Z' }));
  const account = vi.fn();
  const ctx = makeCtx(fakeSessionClient({ delete: del }, { delete: account }), 'json');
  await files.run(ctx, ['delete', SESSION, '--session-id', SESSION, '--yes', '--json']);
  expect(del).toHaveBeenCalledWith(SESSION, SESSION);
  await expect(files.run(ctx, ['delete', 'dir/name', '--id', SESSION, '--yes'])).rejects.toThrow();
  expect(account).not.toHaveBeenCalled();
});

function fakeSessionClient(sessionFiles: Record<string, unknown>, handlers: FakeHandlers = {}): HyperCLI {
  return {
    files: {
      upload: handlers.upload ?? (async () => fileFixture()),
      get: handlers.get ?? (async () => fileFixture()),
      delete: handlers.delete ?? (async () => ({})),
      downloadUrl: handlers.downloadUrl,
      isReady: (f: HyperFile) => f.state === 'done',
      waitReady: async (fileId: string) => fileFixture({ id: fileId }),
    },
    sessionFiles: { metadata: sessionFiles.stat, ...sessionFiles },
  } as unknown as HyperCLI;
}

// ---------- session selection ----------

describe('hyper files session selection', () => {
  const realEnv = process.env.HYPER_SESSION_ID;
  afterEach(() => {
    if (realEnv === undefined) delete process.env.HYPER_SESSION_ID;
    else process.env.HYPER_SESSION_ID = realEnv;
  });

  it('selects the session from --id, and the positional stays a path', async () => {
    const stat = vi.fn(async () => sessionStatFixture());
    const client = fakeSessionClient({ stat });
    const ctx = makeCtx(client, 'table');

    await files.run(ctx, ['stat', 'research/report.pdf', '--id', SESSION]);

    expect(stat).toHaveBeenCalledWith(SESSION, { path: 'research/report.pdf' }, {});
  });

  it('accepts --session-id and rejects conflicting explicit selectors', async () => {
    const stat = vi.fn(async () => sessionStatFixture());
    const ctx = makeCtx(fakeSessionClient({ stat }), 'table');

    await files.run(ctx, ['stat', 'research/report.pdf', '--session-id', SESSION.toUpperCase()]);
    expect(stat).toHaveBeenCalled();

    const conflicting: unknown = await files.run(ctx, ['stat', 'x', '--id', SESSION, '--session-id', '11111111-1111-4111-8111-111111111111']).then(
      () => null, (e: unknown) => e,
    );
    expect(conflicting).toBeInstanceOf(UsageError);
    expect(exitCodeFor(conflicting)).toBe(2);
  });

  it('uses HYPER_SESSION_ID when no explicit selector is given', async () => {
    process.env.HYPER_SESSION_ID = SESSION;
    const stat = vi.fn(async () => sessionStatFixture());
    const ctx = makeCtx(fakeSessionClient({ stat }), 'table');

    await files.run(ctx, ['stat', 'research/report.pdf']);

    expect(stat).toHaveBeenCalledWith(SESSION, { path: 'research/report.pdf' }, {});
  });

  it('--account forces account mode inside a bound environment and rejects session flags', async () => {
    process.env.HYPER_SESSION_ID = SESSION;
    const get = vi.fn(async () => fileFixture());
    const stat = vi.fn(async () => sessionStatFixture());
    const ctx = makeCtx(fakeSessionClient({ stat }, { get }), 'table');

    await files.run(ctx, ['get', 'file_123', '--account']);
    expect(get).toHaveBeenCalledWith('file_123');
    expect(stat).not.toHaveBeenCalled();

    const mixed: unknown = await files.run(ctx, ['stat', 'x', '--account', '--id', SESSION]).then(
      () => null, (e: unknown) => e,
    );
    expect(mixed).toBeInstanceOf(UsageError);
  });

  it('rejects session flags and nested paths in account mode before lookup', async () => {
    const ctx = makeCtx(fakeSessionClient({}), 'table');
    for (const args of [['get', 'file', '--account', '--markdown'], ['get', 'a/b', '--account'], ['get', 'file', '--account', '--out', 'x']]) {
      await expect(files.run(ctx, args)).rejects.toBeInstanceOf(UsageError);
    }
    expect(ctx.client).not.toHaveBeenCalled();
  });

  it('withdraws a specific share in the selected session', async () => {
    const withdrawShare = vi.fn(async () => ({ shareId: SESSION, withdrawn: true, withdrawnAt: '2026-12-29T00:00:00Z' }));
    await files.run(makeCtx(fakeSessionClient({ withdrawShare }), 'json'), ['withdraw', SESSION, '--id', SESSION]);
    expect(withdrawShare).toHaveBeenCalledWith(SESSION, SESSION);
    expect(JSON.parse(stdout()).withdrawn).toBe(true);
  });

  it('session-only commands require a session' , async () => {
    const ctx = makeCtx(fakeSessionClient({}), 'table');
    const err: unknown = await files.run(ctx, ['ls']).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect(exitCodeFor(err)).toBe(2);
    expect(ctx.client).not.toHaveBeenCalled();
  });

  it('a file-UUID positional resolves by id, never as a session', async () => {
    const stat = vi.fn(async () => sessionStatFixture());
    const ctx = makeCtx(fakeSessionClient({ stat }), 'table');
    await files.run(ctx, ['stat', '1c8d6f5e-9a2b-4c3d-8e7f-a0b1c2d3e4f5', '--id', SESSION]);
    expect(stat).toHaveBeenCalledWith(SESSION, { fileId: '1c8d6f5e-9a2b-4c3d-8e7f-a0b1c2d3e4f5' }, {});
  });
});

// ---------- session commands ----------

describe('hyper files session commands', () => {
  it('ls: human table shows relative ages, --json keeps exact UTC', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    const page = { items: [sessionStatFixture({ modifiedAt: twoHoursAgo })], nextCursor: null, hasMore: false, generation: 'gen-1' };
    const list = vi.fn(async () => page);
    const client = fakeSessionClient({ list });
    await files.run(makeCtx(client, 'table'), ['ls', '--id', SESSION]);
    expect(stdout()).toContain('2h ago');
    expect(stdout()).not.toContain(twoHoursAgo);

    stdoutChunks.length = 0;
    await files.run(makeCtx(client, 'json'), ['ls', '--id', SESSION, '--json']);
    expect(JSON.parse(stdout()).files[0].modifiedAt).toBe(twoHoursAgo);
    expect(list).toHaveBeenCalledWith(SESSION, {});
  });

  it('ls: passes filters through and paginates the full listing', async () => {
    const pages = [
      { items: [sessionStatFixture()], nextCursor: 'c1', hasMore: true, generation: 'gen-1' },
      { items: [sessionStatFixture({ path: 'research/other.pdf' })], nextCursor: null, hasMore: false, generation: 'gen-1' },
    ];
    let call = 0;
    const list = vi.fn(async (_sessionId: string, options: Record<string, unknown>) => {
      const page = pages[call];
      call += 1;
      return options && 'cursor' in options ? page : pages[0];
    });
    const client = fakeSessionClient({ list });
    await files.run(makeCtx(client, 'json'), [
      'ls', 'research/', '--id', SESSION, '--summarized', '--modified-since', '24h',
      '--sort', 'modified', '--desc', '--limit', '5',
    ]);
    const options = list.mock.calls[0][1] as Record<string, unknown>;
    expect(options).toMatchObject({
      prefix: 'research/', summarized: true, modifiedSince: expect.stringMatching(/^\d{4}-/), sort: 'modified', desc: true, limit: 5,
    });
    expect(JSON.parse(stdout()).files).toHaveLength(2);
  });

  it('ls: rejects a non-modified sort value', async () => {
    const ctx = makeCtx(fakeSessionClient({ list: vi.fn() }), 'table');
    const err: unknown = await files.run(ctx, ['ls', '--id', SESSION, '--sort', 'name']).then(
      () => null, (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UsageError);
  });

  it('stat: prints the metadata table and the exact DTO with --json', async () => {
    const stat = vi.fn(async () => sessionStatFixture());
    const client = fakeSessionClient({ stat });
    await files.run(makeCtx(client, 'table'), ['stat', 'research/report.pdf', '--id', SESSION]);
    expect(stdout()).toContain('research/report.pdf');
    expect(stdout()).toContain('TOMD');
    expect(stdout()).toContain('done');

    stdoutChunks.length = 0;
    await files.run(makeCtx(client, 'json'), ['stat', 'research/report.pdf', '--id', SESSION, '--revision', '2d9e706f-8b3c-4d4e-9f60-b1c2d3e4f5a6', '--json']);
    expect(JSON.parse(stdout()).revisionId).toBe('2d9e706f-8b3c-4d4e-9f60-b1c2d3e4f5a6');
    expect(stat).toHaveBeenLastCalledWith(SESSION, { path: 'research/report.pdf' }, { revisionId: '2d9e706f-8b3c-4d4e-9f60-b1c2d3e4f5a6' });
  });

  it('get: downloads the original to a local file and reports revision, tomd status and parts', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const stat = vi.fn(async () => sessionStatFixture({ sizeBytes: 3, sha256: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81' }));
    const getOriginal = vi.fn(async () => bytes);
    const getMarkdownPart = vi.fn(async () => bytes);
    const client = fakeSessionClient({ stat, getOriginal, getMarkdownPart });
    const out = join(workDir, 'report.pdf');
    await files.run(makeCtx(client, 'table'), ['get', 'research/report.pdf', '--id', SESSION, '--out', out]);
    expect(getOriginal).toHaveBeenCalledWith(SESSION, { fileId: sessionStatFixture().fileId }, { revisionId: sessionStatFixture().revisionId });
    expect(new Uint8Array((await import('node:fs')).readFileSync(out))).toEqual(bytes);
    expect(stdout()).toContain(out);
    expect(stdout()).toContain('done');

    stdoutChunks.length = 0;
    await files.run(makeCtx(client, 'json'), ['get', 'research/report.pdf', '--id', SESSION, '--markdown', '--part', '2', '--out', `${out}.2`, '--json']);
    const payload = JSON.parse(stdout());
    expect(payload.downloadedPart).toBe(true);
    expect(payload.part).toBe(2);
  });

  it('get --markdown refuses an unconverted or out-of-range part honestly', async () => {
    const stat = vi.fn(async () => sessionStatFixture({ tomdStatus: 'queued' }));
    const getMarkdownPart = vi.fn(async () => new Uint8Array());
    const client = fakeSessionClient({ stat, getMarkdownPart });
    const ctx = makeCtx(client, 'table');
    const unconverted: unknown = await files.run(ctx, ['get', 'research/report.pdf', '--id', SESSION, '--markdown']).then(
      () => null, (e: unknown) => e,
    );
    expect(unconverted).toBeInstanceOf(CliError);
    expect(String((unconverted as Error).message)).toContain('tomd_status=queued');
    expect(getMarkdownPart).not.toHaveBeenCalled();
  });

  it('upload: publishes into the session with --dest and requires it', async () => {
    const upload = vi.fn(async () => sessionStatFixture());
    const client = fakeSessionClient({ upload });
    const source = join(workDir, 'report.pdf');
    await writeFile(source, Buffer.from('hello'));

    await files.run(makeCtx(client, 'table'), ['upload', source, '--dest', 'research/report.pdf', '--id', SESSION]);
    expect(upload).toHaveBeenCalledWith(SESSION, source, 'research/report.pdf', {});
    expect(stdout()).toContain('research/report.pdf');

    const missingDest: unknown = await files.run(makeCtx(client, 'table'), ['upload', source, '--id', SESSION]).then(
      () => null, (e: unknown) => e,
    );
    expect(missingDest).toBeInstanceOf(UsageError);

    const absolute: unknown = await files.run(makeCtx(client, 'table'), ['upload', source, '--dest', '/etc/x', '--id', SESSION]).then(
      () => null, (e: unknown) => e,
    );
    expect(absolute).toBeInstanceOf(UsageError);
  });

  it('sync: reports the five buckets and the prune block', async () => {
    const report = {
      written: ['research/a.pdf'], unchanged: ['research/b.pdf'], conflicting: [], removed: [], failed: [],
      pruneBlockedReason: 'a transfer failed during this run',
    };
    const syncToDir = vi.fn(async () => report);
    const client = fakeSessionClient({ syncToDir });
    await files.run(makeCtx(client, 'json'), ['sync', '--id', SESSION, '--dest', workDir, '--rm', '--json']);
    expect(syncToDir).toHaveBeenCalledWith(SESSION, workDir, { remove: true });
    const payload = JSON.parse(stdout());
    expect(payload.written).toEqual(['research/a.pdf']);
    expect(payload.pruneBlockedReason).toBe('a transfer failed during this run');

    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    await files.run(makeCtx(client, 'table'), ['sync', '--id', SESSION, '--overwrite']);
    expect(syncToDir).toHaveBeenLastCalledWith(SESSION, `files/${SESSION}`, { overwrite: true });
    expect(stderr()).toContain('written:');
    expect(stderr()).toContain('research/a.pdf');
  });

  it('tomd and summarize queue the explicit operations only', async () => {
    const requestTomd = vi.fn(async () => ({ kind: 'tomd', status: 'queued', revisionId: 'rev', requestId: 'req' }));
    const requestSummarize = vi.fn(async () => ({ kind: 'summary', status: 'queued', revisionId: 'rev', requestId: 'req' }));
    const client = fakeSessionClient({ requestTomd, requestSummarize });
    await files.run(makeCtx(client, 'table'), ['tomd', 'research/report.pdf', '--id', SESSION]);
    expect(requestTomd).toHaveBeenCalledWith(SESSION, { path: 'research/report.pdf' }, {});
    expect(stdout()).toContain('queued');
    stdoutChunks.length = 0;
    await files.run(makeCtx(client, 'json'), ['summarize', 'research/report.pdf', '--id', SESSION, '--json']);
    expect(JSON.parse(stdout()).status).toBe('queued');
  });

  it('share: prints the link only from the explicit command and redacts it from errors', async () => {
    const link = 'https://files.hypercli.com/file-content/download/x/report.pdf?sig=secret';
    const share = vi.fn(async () => ({ shareId: SESSION, url: link, expiresAt: '2026-12-29T00:00:00Z' }));
    const stat = vi.fn(async () => sessionStatFixture());
    const client = fakeSessionClient({ share, stat });

    await files.run(makeCtx(client, 'table'), ['share', 'research/report.pdf', '--id', SESSION, '--ttl-seconds', '3600']);
    expect(share).toHaveBeenCalledWith(SESSION, { path: 'research/report.pdf' }, { ttlSeconds: 3600 });
    expect(stdout()).toContain(link);

    // stat never prints a link.
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    await files.run(makeCtx(client, 'table'), ['stat', 'research/report.pdf', '--id', SESSION]);
    expect(stdout()).not.toContain('sig=');

    const failing = fakeSessionClient({ share: vi.fn(async () => { throw new Error(`mint failed: ${link}`); }), stat });
    const err: unknown = await files.run(makeCtx(failing, 'table'), ['share', 'research/report.pdf', '--id', SESSION]).then(
      () => null, (e: unknown) => e,
    );
    printError(err);
    expect(stderr()).toContain('failed to mint share link');
    expect(stderr()).not.toContain('sig=');
  });
});

// ---------- dispatcher ----------

describe('hyper files dispatcher', () => {
  it('splices the subcommand by argv index when a flag value equals it', async () => {
    const upload = vi.fn(async () => sessionStatFixture());
    const client = fakeSessionClient({ upload });
    const source = join(workDir, 'report.pdf');
    await writeFile(source, Buffer.from('hello'));

    // '--dest upload' consumed a value that textually equals the subcommand;
    // the old textual splice removed the flag value instead of the verb.
    await files.run(makeCtx(client, 'table'), ['--dest', 'upload', 'upload', source, '--id', SESSION]);
    expect(upload).toHaveBeenCalledWith(SESSION, source, 'upload', {});
  });

  it('still rejects unknown commands with exit code 2', async () => {
    const ctx = makeCtx(fakeClient(), 'table');
    const err: unknown = await files.run(ctx, ['teleport']).then(() => null, (e: unknown) => e);
    expect(exitCodeFor(err)).toBe(2);
    expect(String((err as Error).message)).toContain("unknown files command 'teleport'");
  });
});
