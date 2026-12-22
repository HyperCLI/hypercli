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

describe('SessionFilesAPI', () => {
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
    const api = new SessionFilesAPI({ get });
    const fixed = new Date('2026-12-22T00:00:00Z');
    expect(resolveSessionFileModifiedSince('24h', () => fixed)).toBe('2026-12-21T00:00:00.000Z');
    expect(resolveSessionFileModifiedSince('2026-12-20T12:00:00Z', () => fixed)).toBe('2026-12-20T12:00:00Z');
    expect(resolveSessionFileModifiedSince(undefined)).toBeUndefined();
    expect(() => resolveSessionFileModifiedSince('24x')).toThrow(TypeError);
    await api.list(id, { prefix: 'research/', summarized: true, modifiedSince: '24h', sort: 'modified', desc: true, limit: 1 });
    expect(get).toHaveBeenCalledExactlyOnceWith(`/sessions/${id}/files`, expect.objectContaining({
      prefix: 'research/', summarized: 'true', modified_since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      sort: 'modified', desc: 'true', limit: 1,
    }), expect.anything());
  });

  it('parses a listing page with its generation cursor contract', async () => {
    const get = vi.fn().mockResolvedValueOnce(page([statWire], 'gen-9', 'cursor-2'));
    const api = new SessionFilesAPI({ get });
    const first = await api.list(id, { cursor: 'cursor-1' });
    expect(first).toMatchObject({ generation: 'gen-9', nextCursor: 'cursor-2', hasMore: true });
    expect(first.items).toHaveLength(1);
    (get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ items: [], has_more: false, generation: 'gen-9' });
    expect(await api.list(id, { cursor: 'cursor-2' })).toMatchObject({ hasMore: false, nextCursor: null });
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
    const postForm = vi.fn().mockResolvedValueOnce({ ...statWire, path: 'research/report.pdf' });
    const api = new SessionFilesAPI({ get: vi.fn(), getStream: vi.fn(), postForm });
    const stat = await api.uploadBytes(id, new Uint8Array([1]), 'research/report.pdf', { requestId: 'req-1' });
    expect(stat.path).toBe('research/report.pdf');
    const [path, fields, files] = postForm.mock.calls[0];
    expect(path).toBe(`/sessions/${id}/files`);
    expect(fields).toEqual({ path: 'research/report.pdf', request_id: 'req-1' });
    expect(files[0].field).toBe('file');
    (postForm as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ items: [statWire] });
    await expect(api.uploadBytes(id, new Uint8Array([1]), 'p')).rejects.toThrow(TypeError);
  });

  it('queues tomd and summarize through explicit requests only', async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ ...statWire, tomd_status: 'queued' })
      .mockResolvedValueOnce({ ...statWire, summary_status: 'queued' });
    const api = new SessionFilesAPI({ get: vi.fn(), getStream: vi.fn(), post });
    expect(await api.requestTomd(id, { fileId })).toMatchObject({ tomdStatus: 'queued' });
    expect(await api.requestSummarize(id, { fileId }, { revisionId: revisionId })).toMatchObject({ summaryStatus: 'queued' });
    expect(post.mock.calls[0]).toEqual([`/sessions/${id}/files/tomd`, { file_id: fileId }]);
    expect(post.mock.calls[1]).toEqual([`/sessions/${id}/files/summarize`, { file_id: fileId, revision_id: revisionId }]);
  });

  it('mints a share receipt only from the explicit share operation', async () => {
    const post = vi.fn().mockResolvedValueOnce({ url: 'https://files.hypercli.com/file-content/download/x/r.pdf?sig=abc', expires_at: '2026-12-29T00:00:00Z' });
    const api = new SessionFilesAPI({ get: vi.fn(), getStream: vi.fn(), post });
    const share = await api.share(id, { fileId }, { ttlSeconds: 3600 });
    expect(share.url).toContain('sig=');
    expect(share.expiresAt).toBe('2026-12-29T00:00:00Z');
    expect(post).toHaveBeenCalledExactlyOnceWith(`/sessions/${id}/files/share`, { file_id: fileId, ttl_seconds: 3600 });
    await expect(api.share(id, { fileId }, { ttlSeconds: 0 })).rejects.toThrow(TypeError);
    (post as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ url: 'javascript:alert(1)', expires_at: null });
    await expect(api.share(id, { fileId })).rejects.toThrow(TypeError);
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
