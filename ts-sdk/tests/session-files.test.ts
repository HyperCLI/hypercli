import { describe, expect, it, vi } from 'vitest';
import { APIError } from '../src/errors.js';
import {
  SessionFilesAPI,
  resolveSessionFileModifiedSince,
} from '../src/session-files.js';

const id = '0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92';
const fileId = '1c8d6f5e-9a2b-4c3d-8e7f-a0b1c2d3e4f5';
const revisionId = '2d9e706f-8b3c-4d4e-9f60-b1c2d3e4f5a6';

const statWire = {
  session_id: id,
  file_id: fileId,
  revision_id: revisionId,
  path: 'research/report.pdf',
  filename: 'report.pdf',
  content_type: 'application/pdf',
  size_bytes: 11,
  sha256: 'a'.repeat(64),
  uploaded_by: { user_id: 'user-1' },
  created_at: '2026-12-01T00:00:00Z',
  uploaded_at: '2026-12-01T00:00:01Z',
  published_at: '2026-12-01T00:00:02Z',
  deleted_at: null,
  modified_at: '2026-12-02T03:04:05Z',
  summary: null,
  keywords: [],
  summary_md: null,
  keywords_md: null,
  summary_status: 'notrun',
  summarized_at: null,
  tomd_status: 'done',
  part_count: 2,
};

function page(items: unknown[], generation = 'gen-1', cursor: string | null = null) {
  return { items, next_cursor: cursor, has_more: cursor !== null, generation };
}

function listingApi(get: ReturnType<typeof vi.fn>) {
  const getStream = async (path: string, consume: (response: Response) => Promise<unknown>) => {
    const url = new URL(path, 'https://example.test');
    const result = await get(url.pathname, Object.fromEntries(url.searchParams));
    return consume(result instanceof Response ? result : Response.json(result));
  };
  return new SessionFilesAPI({ get, getStream } as never);
}

describe('SessionFilesAPI', () => {
  it('deletes only an exact UUID and rejects content in tombstone receipts', async () => {
    const tomb = { session_id: id, file_id: fileId, path: statWire.path, created_at: statWire.created_at,
      modified_at: statWire.modified_at, deleted_at: statWire.modified_at };
    const del = vi.fn().mockResolvedValue(tomb);
    const api = new SessionFilesAPI({ delete: del, get: vi.fn().mockResolvedValue(tomb) });
    const receipt = await api.delete(id, fileId);
    expect(del).toHaveBeenCalledWith(`/sessions/${id}/files/${fileId}`, undefined,
      { singleTransmission: true, expectedStatus: 200 });
    expect(await api.metadata(id, { fileId })).toEqual(receipt);
    await expect(api.delete(id, 'dir/path')).rejects.toThrow();
    del.mockResolvedValue({ ...tomb, summary: 'private' });
    await expect(api.delete(id, fileId)).rejects.toThrow();
  });
  it('parses the committed stat DTO with null and empty-list conventions', async () => {
    const get = vi.fn().mockResolvedValueOnce({ ...statWire, uploaded_by: { agent_id: 'agent-7' }, summary_status: 'done' });
    const api = new SessionFilesAPI({ get });
    const stat = await api.stat(id, { path: 'research/report.pdf' });
    expect(stat).toMatchObject({
      sessionId: id, fileId, revisionId, path: 'research/report.pdf', filename: 'report.pdf',
      sizeBytes: 11, uploadedBy: { agentId: 'agent-7' }, deletedAt: null, keywords: [],
      summaryStatus: 'done', tomdStatus: 'done', partCount: 2,
    });
    expect(get).toHaveBeenCalledExactlyOnceWith(`/sessions/${id}/files/stat`, { path: 'research/report.pdf' },
      expect.objectContaining({ expectedStatus: 200 }));
  });

  it('derives isSummarized from summary_status alone', async () => {
    const get = vi.fn().mockResolvedValueOnce(statWire);
    const api = new SessionFilesAPI({ get });
    const stat = await api.stat(id, { fileId });
    expect(api.isSummarized(stat)).toBe(false);
    expect(api.isSummarized({ ...stat, summaryStatus: 'done' })).toBe(true);
  });

  it('rejects malformed stat payloads loudly', async () => {
    const api = new SessionFilesAPI({ get: vi.fn() });
    for (const bad of [
      { ...statWire, uploaded_by: { user_id: 'u', agent_id: 'a' } },
      { ...statWire, uploaded_by: {} },
      { ...statWire, summary_status: 'finished' },
      { ...statWire, tomd_status: null },
      { ...statWire, size_bytes: -1 },
      { ...statWire, sha256: 'not-hex' },
      { ...statWire, part_count: 'two' },
      { ...statWire, created_at: 'yesterday' },
      { ...statWire, path: '' },
      { ...statWire, keywords: 'none' },
    ]) {
      (api as unknown as { http: { get: ReturnType<typeof vi.fn> } }).http.get.mockResolvedValueOnce(bad);
      await expect(api.stat(id, { fileId }), JSON.stringify(bad)).rejects.toThrow(TypeError);
    }
  });

  it('resolves modifiedSince once client-side and sends server-ordering params', async () => {
    const get = vi.fn().mockResolvedValueOnce(page([]));
    const api = listingApi(get);
    const fixed = new Date('2026-12-22T00:00:00Z');
    expect(resolveSessionFileModifiedSince('24h', () => fixed)).toBe('2026-12-21T00:00:00.000Z');
    expect(resolveSessionFileModifiedSince('2026-12-20T12:00:00Z', () => fixed)).toBe('2026-12-20T12:00:00Z');
    expect(resolveSessionFileModifiedSince(undefined)).toBeUndefined();
    expect(() => resolveSessionFileModifiedSince('24x')).toThrow(TypeError);
    await api.list(id, { prefix: 'research/', summarized: true, modifiedSince: '24h', sort: 'modified', desc: true, limit: 1 });
    expect(get).toHaveBeenCalledExactlyOnceWith(`/sessions/${id}/files`, expect.objectContaining({
      prefix: 'research', summarized: 'true', modified_since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      sort: 'modified', descending: 'true', limit: '1',
    }));
  });

  it('parses a listing page with its generation cursor contract', async () => {
    const get = vi.fn().mockResolvedValueOnce(page([statWire], 'gen-9', 'cursor-2'));
    const api = listingApi(get);
    const first = await api.list(id, { cursor: 'cursor-1' });
    expect(first).toMatchObject({ generation: 'gen-9', nextCursor: 'cursor-2', hasMore: true });
    expect(first.items).toHaveLength(1);
    get.mockResolvedValueOnce(page([], 'gen-9'));
    expect(await api.list(id, { cursor: 'cursor-2' })).toMatchObject({ hasMore: false, nextCursor: null });
    for (const bad of [Response.json(page([]), { status: 206 }), Response.json(page([]), { headers: { 'Content-Range': 'items 0-1/*' } }),
      { items: [], has_more: false, generation: 'gen-9' }]) {
      get.mockResolvedValueOnce(bad);
      await expect(api.list(id)).rejects.toThrow(TypeError);
    }
    (get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ items: [] });
    await expect(api.list(id)).rejects.toThrow(TypeError);
    (get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ items: [], has_more: true, next_cursor: null, generation: 'g' });
    await expect(api.list(id)).rejects.toThrow(TypeError);
  });

  it('sends selector params for markdown parts and originals without inventing fields', async () => {
    const getStream = vi.fn(async (_path: string, consume: (response: Response) => Promise<Uint8Array>) =>
      consume(new Response(new Uint8Array([1, 2, 3]), { status: 200 })));
    const api = new SessionFilesAPI({ get: vi.fn(), getStream, base: 'https://example.test/agents', credential: 'k' });
    expect(await api.getMarkdownPart(id, { fileId }, 2)).toEqual(new Uint8Array([1, 2, 3]));
    expect(getStream.mock.calls[0][0]).toBe(`/sessions/${id}/files/markdown?file_id=${fileId}&part=2`);
    await api.getOriginal(id, { path: 'a b/c.pdf' }, { revisionId: revisionId });
    expect(getStream.mock.calls[1][0]).toBe(`/sessions/${id}/files/original?path=${encodeURIComponent('a b/c.pdf').replace(/%20/g, '+')}&revision_id=${revisionId}`);
    await expect(api.getMarkdownPart(id, { fileId }, 0)).rejects.toThrow(TypeError);
    await expect(api.getMarkdownPart(id, { path: 'x', fileId }, 1)).rejects.toThrow(TypeError);
    await expect(api.getMarkdownPart(id, {}, 1)).rejects.toThrow(TypeError);
  });

  it('uploads publication-committed bytes with a request id and parses the receipt', async () => {
    const common = { session_id: id, path: statWire.path, request_id: 'req-1', replay: false };
    const wire = { ...statWire, size_bytes: 1, sha256: '4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a' };
    const stage = { ...common, filename: wire.filename, content_type: wire.content_type, size_bytes: 1,
      sha256: wire.sha256, published: false, expires_at: wire.created_at };
    const postRaw = vi.fn().mockResolvedValue(stage);
    const post = vi.fn().mockResolvedValue({ ...common, published: true, published_at: wire.published_at, file_id: fileId, revision_id: revisionId });
    const get = vi.fn().mockResolvedValue(wire);
    const api = new SessionFilesAPI({ get, getStream: vi.fn(), postRaw, post } as never);
    const bytes = new Uint8Array([1]);
    const options = { requestId: 'req-1', contentType: wire.content_type };
    expect((await api.uploadBytes(id, bytes, wire.path, options)).revisionId).toBe(revisionId);
    const [url, body] = postRaw.mock.calls[0];
    expect(body).toEqual(bytes);
    expect(url.split('?')[0]).toBe(`/sessions/${id}/files/upload`);
    expect(Object.fromEntries(new URLSearchParams(url.split('?')[1]))).toEqual({ path: wire.path, request_id: 'req-1', filename: wire.filename, content_type: wire.content_type });
    expect(post.mock.calls[0].slice(0, 2)).toEqual([`/sessions/${id}/files/publish`, { request_id: 'req-1' }]);
    expect(get.mock.calls[0][1]).toEqual({ file_id: fileId, revision_id: revisionId });
    for (const [published, replay] of [[true, false], [true, 1], [1, true]]) {
      postRaw.mockResolvedValueOnce({ ...stage, published, replay });
      await expect(api.uploadBytes(id, bytes, wire.path, options)).rejects.toThrow(TypeError);
    }
    expect(post).toHaveBeenCalledTimes(1);

    postRaw.mockResolvedValueOnce({ ...stage, published: true, replay: true });
    post.mockResolvedValueOnce({ ...common, published: true, replay: true, published_at: wire.published_at, file_id: fileId, revision_id: revisionId });
    expect((await api.uploadBytes(id, bytes, wire.path, options)).revisionId).toBe(revisionId);
    postRaw.mockResolvedValueOnce({ ...stage, request_id: 'other' });
    await expect(api.uploadBytes(id, bytes, wire.path, options)).rejects.toThrow(TypeError);
    expect(post).toHaveBeenCalledTimes(2);
    get.mockResolvedValueOnce({ ...wire, revision_id: 'other' });
    await expect(api.publish(id, 'req-1')).rejects.toThrow(TypeError);
  });

  it('commits DM catalog bytes only through the dedicated route and fences every phase', async () => {
    const bytes = new Uint8Array([1]);
    const common = { session_id: id, path: statWire.path, request_id: 'dm-upload', replay: false };
    const wire = { ...statWire, size_bytes: 1, sha256: '4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a' };
    const stage = { ...common, filename: wire.filename, content_type: wire.content_type, size_bytes: 1,
      sha256: wire.sha256, published: false, expires_at: wire.created_at };
    const receipt = { ...common, published: true, published_at: wire.published_at, file_id: fileId,
      revision_id: revisionId, catalog_only: true };
    const postRaw = vi.fn().mockResolvedValue(stage);
    const post = vi.fn().mockResolvedValue(receipt);
    const get = vi.fn().mockResolvedValue(wire);
    const api = new SessionFilesAPI({ postRaw, post, get, getStream: vi.fn(), base: 'https://example.test', credential: '' });
    let active = true;
    const upload = () => api.uploadCatalogBytes(id, bytes, wire.path, {
      requestId: common.request_id, contentType: wire.content_type, isCurrent: () => active,
    });
    post.mockRejectedValueOnce(new Error('404'));
    await expect(upload()).rejects.toThrow('404');
    expect(post).toHaveBeenCalledTimes(1);
    post.mockResolvedValueOnce({ ...receipt, catalog_only: undefined });
    await expect(upload()).rejects.toThrow(TypeError);
    get.mockRejectedValueOnce(new Error('lost stat'));
    await expect(upload()).rejects.toThrow('lost stat');
    postRaw.mockResolvedValueOnce({ ...stage, published: true, replay: true });
    post.mockResolvedValueOnce({ ...receipt, replay: true });
    expect((await upload()).revisionId).toBe(revisionId);
    expect(get).toHaveBeenCalledTimes(2);
    post.mockImplementationOnce(async () => { active = false; return receipt; });
    await expect(upload()).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(2);
    active = true;
    postRaw.mockImplementationOnce(async () => { active = false; return stage; });
    await expect(upload()).rejects.toThrow();
    await expect(upload()).rejects.toThrow();
    expect(postRaw).toHaveBeenCalledTimes(6);
    expect(post).toHaveBeenCalledTimes(5);
    for (const call of post.mock.calls) expect(call).toEqual([`/sessions/${id}/files/publish-catalog`,
      { request_id: common.request_id }, { singleTransmission: true, expectedStatus: 201 }]);
  });

  it('correlates processing receipts and rejects mismatched replies', async () => {
    const post = vi.fn();
    const api = new SessionFilesAPI({ post } as never);
    for (const [kind, method] of [['tomd', 'requestTomd'], ['summary', 'requestSummarize']] as const) {
      post.mockResolvedValue({ session_id: id, request_id: 'key', revision_id: revisionId, kind, status: 'queued', replay: false });
      expect(await api[method](id, { fileId }, { revisionId, requestId: 'key' })).toMatchObject({ kind, status: 'queued' });
      expect(post.mock.lastCall?.[1]).toEqual({ file_id: fileId, revision_id: revisionId, request_id: 'key' });
      await expect(api[method](id, { fileId }, { requestId: 'other' })).rejects.toThrow(TypeError);
    }
  });

  it('preserves the server share lifetime and withdrawal identity', async () => {
    const expires_at = '2026-12-29T00:00:00Z';
    const post = vi.fn().mockResolvedValue({ share_id: id, revision_id: revisionId, part_number: 1, url: 'https://example.test/x', expires_at });
    const del = vi.fn().mockResolvedValue({ share_id: id, withdrawn: true, withdrawn_at: expires_at });
    const api = new SessionFilesAPI({ post, delete: del } as never);
    expect(await api.share(id, { fileId }, { partNumber: 1 })).toMatchObject({ shareId: id, revisionId, partNumber: 1 });
    expect(post.mock.calls[0][1]).toEqual({ file_id: fileId, part_number: 1 });
    expect((await api.withdrawShare(id, id)).withdrawn).toBe(true);
    expect(del.mock.calls[0][0]).toBe(`/sessions/${id}/files/shares/${id}`);
    await expect(api.share(id, { fileId }, { ttlSeconds: 604801 })).rejects.toThrow(TypeError);
  });

  it('propagates denials and entitlement failures without falling back', async () => {
    const get = vi.fn().mockRejectedValueOnce(new APIError(403, 'denied'));
    const api = new SessionFilesAPI({ get });
    await expect(api.stat(id, { fileId })).rejects.toMatchObject({ statusCode: 403 });
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('resolveSessionFileModifiedSince', () => {
  it('accepts every documented duration unit', () => {
    const fixed = new Date('2026-12-22T00:00:00Z');
    expect(resolveSessionFileModifiedSince('90s', () => fixed)).toBe('2026-12-21T23:58:30.000Z');
    expect(resolveSessionFileModifiedSince('30m', () => fixed)).toBe('2026-12-21T23:30:00.000Z');
    expect(resolveSessionFileModifiedSince('7d', () => fixed)).toBe('2026-12-15T00:00:00.000Z');
  });
});
