import { mkdtemp, mkdir, rm, symlink, writeFile, chmod } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionFilesAPI } from '../src/session-files.js';

const id = '0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92';
const nodeCrypto = await import('node:crypto');

function sha(body: Uint8Array): string {
  return nodeCrypto.createHash('sha256').update(body).digest('hex');
}

function statWire(path: string, body: Uint8Array, extra: Record<string, unknown> = {}) {
  return {
    session_id: id,
    file_id: `file-${path.replace(/\W+/g, '-')}`,
    revision_id: `rev-${path.replace(/\W+/g, '-')}`,
    path,
    filename: path.split('/').pop(),
    content_type: 'application/octet-stream',
    size_bytes: body.byteLength,
    sha256: sha(body),
    uploaded_by: { user_id: 'user-1' },
    created_at: '2026-12-01T00:00:00Z',
    uploaded_at: '2026-12-01T00:00:00Z',
    published_at: '2026-12-01T00:00:00Z',
    deleted_at: null,
    modified_at: '2026-12-02T03:04:05Z',
    summary: null,
    keywords: [],
    summary_md: null,
    keywords_md: null,
    summary_status: 'notrun',
    summarized_at: null,
    tomd_status: 'notrun',
    part_count: null,
    ...extra,
  };
}

function page(items: unknown[], generation = 'gen-1', nextCursor: string | null = null) {
  return { items, next_cursor: nextCursor, has_more: nextCursor !== null, generation };
}

type HttpSeam = ConstructorParameters<typeof SessionFilesAPI>[0];

/** HTTP seam: one queued listing page per GET, per-file original downloads. */
function pagedHttp(pages: unknown[], bodies: Map<string, Uint8Array>): HttpSeam {
  const queue = [...pages];
  const get = vi.fn(async () => {
    const next = queue.shift();
    if (next === undefined) throw new Error('listing exhausted');
    if (next instanceof Error) throw next;
    return next;
  });
  const getStream = vi.fn(async (path: string, consume: (response: Response) => Promise<Uint8Array>) => {
    if (!path.includes('/files/original')) return consume(Response.json(await get()));
    const match = /file_id=([^&]+)/.exec(path);
    const body = bodies.get(decodeURIComponent(match?.[1] ?? ''));
    if (!body) throw new Error('no body for file');
    return consume(new Response(new Uint8Array(body), { status: 200 }));
  });
  return { get, getStream, base: 'https://example.test/agents', credential: 'test-key' } as HttpSeam;
}

describe('SessionFilesAPI.syncToDir', () => {
  let home: string;
  let dest: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'hypercli-home-'));
    dest = await mkdtemp(join(tmpdir(), 'hypercli-sync-'));
    process.env.HYPER_HOME = home;
  });

  afterEach(async () => {
    delete process.env.HYPER_HOME;
    await rm(home, { recursive: true, force: true });
    await rm(dest, { recursive: true, force: true });
  });

  it('writes missing files atomically, skips unchanged on a repeat no-op run', async () => {
    const a = new TextEncoder().encode('alpha');
    const b = new TextEncoder().encode('beta');
    const bodies = new Map<string, Uint8Array>([['file-docs-a-txt', a], ['file-nested-deep-b-txt', b]]);
    const listing = page([statWire('docs/a.txt', a), statWire('nested/deep/b.txt', b)]);
    const http = pagedHttp([listing, listing], bodies);
    const api = new SessionFilesAPI(http);

    const first = await api.syncToDir(id, dest);
    expect(first).toMatchObject({
      written: ['docs/a.txt', 'nested/deep/b.txt'], unchanged: [], conflicting: [],
      removed: [], failed: [], pruneBlockedReason: 'missing or invalid local sync manifest',
    });
    expect(new Uint8Array(readFileSync(join(dest, 'docs/a.txt')))).toEqual(a);
    expect(new Uint8Array(readFileSync(join(dest, 'nested/deep/b.txt')))).toEqual(b);

    const second = await api.syncToDir(id, dest);
    expect(second).toMatchObject({
      written: [], unchanged: ['docs/a.txt', 'nested/deep/b.txt'], removed: [], pruneBlockedReason: null,
    });
    expect(http.get).toHaveBeenCalledTimes(2);
  });

  it('paginates the full listing before any write', async () => {
    const a = new TextEncoder().encode('alpha');
    const b = new TextEncoder().encode('beta');
    const bodies = new Map<string, Uint8Array>([['file-docs-a-txt', a], ['file-docs-b-txt', b]]);
    const http = pagedHttp(
      [page([statWire('docs/a.txt', a)], 'gen-7', 'cursor-1'), page([statWire('docs/b.txt', b)], 'gen-7')],
      bodies,
    );
    const api = new SessionFilesAPI(http);
    const run = await api.syncToDir(id, dest);
    expect(run.written).toEqual(['docs/a.txt', 'docs/b.txt']);
    expect(http.get).toHaveBeenCalledTimes(2);
    expect(http.getStream).toHaveBeenCalledTimes(4);
  });

  it('reports conflicts without touching the local edit, overwrites only with the option', async () => {
    const remote = new TextEncoder().encode('remote');
    const edited = new TextEncoder().encode('local edit');
    await mkdir(join(dest, 'docs'), { recursive: true });
    await writeFile(join(dest, 'docs/c.txt'), edited);
    const bodies = new Map<string, Uint8Array>([['file-docs-c-txt', remote]]);
    const listing = page([statWire('docs/c.txt', remote)]);
    const http = pagedHttp([listing, listing], bodies);

    const without = await new SessionFilesAPI(http).syncToDir(id, dest);
    expect(without.conflicting).toEqual(['docs/c.txt']);
    expect(new Uint8Array(readFileSync(join(dest, 'docs/c.txt')))).toEqual(edited);

    const withOverwrite = await new SessionFilesAPI(http).syncToDir(id, dest, { overwrite: true });
    expect(withOverwrite.written).toEqual(['docs/c.txt']);
    expect(new Uint8Array(readFileSync(join(dest, 'docs/c.txt')))).toEqual(remote);
  });

  it('refuses partial, malformed, or repeated pages before any write or prune', async () => {
    const bytes = new Uint8Array([5]);
    const item = statWire('a.txt', bytes);
    const http = pagedHttp([page([item])], new Map([[item.file_id, bytes]]));
    await new SessionFilesAPI(http).syncToDir(id, dest);
    for (const pages of [
      [page([null])], [page([], 'g', 'c')], [{ ...page([]), has_more: true }],
      [page([item], 'g', 'c'), page([item], 'g', 'c')], [page([item, item])],
    ]) {
      const api = new SessionFilesAPI(pagedHttp(pages, new Map()));
      await expect(api.syncToDir(id, dest, { remove: true })).rejects.toThrow(TypeError);
      expect([...readFileSync(join(dest, 'a.txt'))]).toEqual([5]);
    }
  });

  it('aborts before writing when a later page drifts off the first page generation', async () => {
    const a = new TextEncoder().encode('alpha');
    const bodies = new Map<string, Uint8Array>([['file-docs-a-txt', a]]);
    const http = pagedHttp(
      [page([statWire('docs/a.txt', a)], 'gen-1', 'cursor-1'), page([], 'gen-2')],
      bodies,
    );
    await expect(new SessionFilesAPI(http).syncToDir(id, dest)).rejects.toThrow(/listing changed during sync/);
    expect(existsSync(join(dest, 'docs'))).toBe(false);
  });

  it.each(['older', 'revoked', 'changed', 'different'])('rechecks access and generation before prune: %s', async mode => {
    const bytes = new TextEncoder().encode('abc');
    const bodies = new Map([['file-old', bytes], ['file-new', bytes]]);
    const sync = (pages: unknown[]) => new SessionFilesAPI(pagedHttp(pages, bodies)).syncToDir(id, dest, { remove: true });
    await sync([page([statWire('old', bytes)], '10')]);
    const current = statWire('new', bytes);
    const final = mode === 'revoked' ? new Error('HTTP 403') : mode === 'changed' ? page([current], '12') : page([], '11');
    await expect(sync(mode === 'older' ? [page([], '9'), page([], '9')] : [page([current], '11'), final])).rejects.toThrow();
    expect(readFileSync(join(dest, 'old'), 'utf8')).toBe('abc');
    if (mode !== 'older') expect(readFileSync(join(dest, 'new'), 'utf8')).toBe('abc');
  });

  it('prunes only unchanged previously synced paths absent from the complete listing', async () => {
    const a = new TextEncoder().encode('alpha');
    const b = new TextEncoder().encode('beta');
    const bodies = new Map<string, Uint8Array>([['file-docs-a-txt', a], ['file-docs-keep-b-txt', b]]);
    const http = pagedHttp([page([statWire('docs/a.txt', a), statWire('docs/keep/b.txt', b)])], bodies);
    await new SessionFilesAPI(http).syncToDir(id, dest);

    const pruned = await new SessionFilesAPI(pagedHttp(
      [page([statWire('docs/keep/b.txt', b)]), page([statWire('docs/keep/b.txt', b)])], bodies,
    )).syncToDir(id, dest, { remove: true });
    expect(pruned.removed).toEqual(['docs/a.txt']);
    expect(pruned.unchanged).toEqual(['docs/keep/b.txt']);
    expect(existsSync(join(dest, 'docs/a.txt'))).toBe(false);
    expect(existsSync(join(dest, 'docs/keep/b.txt'))).toBe(true);

    // An edited local file is never pruned; it is reported as conflicting.
    await writeFile(join(dest, 'docs/keep/b.txt'), new TextEncoder().encode('edited'));
    const preserved = await new SessionFilesAPI(pagedHttp(
      [page([]), page([])], bodies,
    )).syncToDir(id, dest, { remove: true });
    expect(preserved.removed).toEqual([]);
    expect(preserved.conflicting).toEqual(['docs/keep/b.txt']);
    expect(new Uint8Array(readFileSync(join(dest, 'docs/keep/b.txt')))).toEqual(new TextEncoder().encode('edited'));
  });

  it('blocks pruning on any transfer failure and refuses symlinks', async () => {
    const a = new TextEncoder().encode('alpha');
    const real = new TextEncoder().encode('real');
    const bodies = new Map<string, Uint8Array>([['file-docs-a-txt', a], ['file-link-txt', real]]);
    // Seed a valid manifest first so the later failure is the only prune blocker.
    await new SessionFilesAPI(pagedHttp([page([statWire('docs/a.txt', a)])], bodies)).syncToDir(id, dest);
    await mkdir(join(dest, 'docs'), { recursive: true });
    await writeFile(join(dest, 'docs/outside.txt'), real);
    await symlink('docs/outside.txt', join(dest, 'link.txt'));

    const run = await new SessionFilesAPI(pagedHttp(
      [page([statWire('docs/a.txt', a), statWire('link.txt', real)])], bodies,
    )).syncToDir(id, dest);
    expect(run.failed).toEqual([{ path: 'link.txt', reason: expect.stringContaining('symlink') }]);
    expect(run.unchanged).toEqual(['docs/a.txt']);
    expect(run.pruneBlockedReason).toBe('a transfer failed during this run');

    // A later clean run without the symlink in the listing leaves it untouched:
    // its failed write never entered the manifest.
    const cleanRun = await new SessionFilesAPI(pagedHttp(
      [page([statWire('docs/a.txt', a)])], bodies,
    )).syncToDir(id, dest, { remove: true });
    expect(cleanRun.pruneBlockedReason).toBe(null);
    expect(cleanRun.removed).toEqual([]);
    expect(existsSync(join(dest, 'link.txt'))).toBe(true);
  });

  it('serializes overlapping runs with the sibling lock file', async () => {
    const a = new TextEncoder().encode('alpha');
    const bodies = new Map<string, Uint8Array>([['file-docs-a-txt', a]]);
    const listing = page([statWire('docs/a.txt', a)]);
    const slowHttp = pagedHttp([listing], bodies);
    const slowApi = new SessionFilesAPI(slowHttp);
    const realList = slowApi.list.bind(slowApi);
    vi.spyOn(slowApi, 'list').mockImplementation(async (...args: Parameters<typeof realList>) => {
      await new Promise(resolve => setTimeout(resolve, 600));
      return realList(...args);
    });
    const slow = slowApi.syncToDir(id, dest);
    await new Promise(resolve => setTimeout(resolve, 150));
    const contender = new SessionFilesAPI(pagedHttp([listing], bodies));
    await expect(contender.syncToDir(id, dest, { lockWaitMs: 100 })).rejects.toThrow(/holds the lock/);
    await expect(slow).resolves.toBeDefined();
    // After the holder releases, the same contender proceeds.
    const retried = new SessionFilesAPI(pagedHttp([listing], bodies));
    await expect(retried.syncToDir(id, dest, { lockWaitMs: 5000 })).resolves.toBeDefined();
  }, 15000);

  it('refuses a corrupted manifest and records prune-blocking rather than deleting', async () => {
    const a = new TextEncoder().encode('alpha');
    const bodies = new Map<string, Uint8Array>([['file-docs-a-txt', a]]);
    const http = pagedHttp([page([statWire('docs/a.txt', a)]), page([statWire('docs/a.txt', a)])], bodies);
    const api = new SessionFilesAPI(http);
    await api.syncToDir(id, dest);
    const stateDir = join(home, 'session-file-sync');
    const manifestFile = readdirSync(stateDir).find(name => name.endsWith('.json'));
    writeFileSync(join(stateDir, manifestFile as string), '{not json');
    const run = await api.syncToDir(id, dest, { remove: true });
    expect(run.pruneBlockedReason).toBe('missing or invalid local sync manifest');
    expect(run.removed).toEqual([]);
    expect(run.unchanged).toEqual(['docs/a.txt']);
  });

  it('verifies the sha256 of every fetched body and fails closed on mismatch', async () => {
    const a = new TextEncoder().encode('alpha');
    const tampered = new TextEncoder().encode('tampered');
    const bodies = new Map<string, Uint8Array>([['file-docs-a-txt', tampered]]);
    const run = await new SessionFilesAPI(pagedHttp(
      [page([statWire('docs/a.txt', a)])], bodies,
    )).syncToDir(id, dest);
    expect(run.failed).toEqual([{ path: 'docs/a.txt', reason: expect.stringContaining('digest') }]);
    expect(existsSync(join(dest, 'docs/a.txt'))).toBe(false);
  });

  it('keeps the strict stat DTO parse for listing rows too', async () => {
    const a = new TextEncoder().encode('alpha');
    const bodies = new Map<string, Uint8Array>([['file-docs-a-txt', a]]);
    const bad = statWire('docs/a.txt', a, { summary_status: 'unknown' });
    await expect(new SessionFilesAPI(pagedHttp(
      [page([bad])], bodies,
    )).syncToDir(id, dest)).rejects.toThrow(TypeError);
  });

  it('refuses traversal and absolute paths from the listing without writing', async () => {
    const a = new TextEncoder().encode('alpha');
    const bodies = new Map<string, Uint8Array>([['file-evil', a], ['file-abs', a]]);
    const run = await new SessionFilesAPI(pagedHttp(
      [page([statWire('../escape.txt', a), statWire('/absolute.txt', a)])], bodies,
    )).syncToDir(id, dest);
    expect(run.failed).toHaveLength(2);
    expect(run.written).toEqual([]);
    expect(run.pruneBlockedReason).toBe('missing or invalid local sync manifest');
    expect(existsSync(join(dest, 'escape.txt'))).toBe(false);
  });
});
