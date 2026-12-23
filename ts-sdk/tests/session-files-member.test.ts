import { afterEach, expect, it, vi } from 'vitest';
import { SessionFilesAPI } from '../src/session-files.js';

const session = '11111111-1111-4111-8111-111111111111';
const object = '22222222-2222-4222-8222-222222222222';
const url = `https://files.dev.hypercli.com/file-content/member/${object}/r%C3%A9%21%20%23.md?session_id=${session}`;
const pin = { fileId: 'file', revisionId: 'rev', filename: 'ré! #.md', sizeBytes: 2,
  sha256: '8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4' };
const row = { session_id: session, file_id: pin.fileId, revision_id: pin.revisionId, filename: pin.filename,
  size_bytes: pin.sizeBytes, sha256: pin.sha256, path: 'folder/note', member_url: url,
  uploaded_by: { user_id: 'u' }, summary_status: 'notrun', tomd_status: 'notrun' };
function setup(changes = {}, base = 'https://api.dev.hypercli.com/agents') {
  const get = vi.fn().mockResolvedValue({ ...row, ...changes });
  const fetch = vi.fn().mockResolvedValue(new Response('hi'));
  vi.stubGlobal('fetch', fetch);
  const api = new SessionFilesAPI({ base, credential: 'fixture', get, getStream: vi.fn() });
  return { api, get, fetch };
}
afterEach(() => { vi.unstubAllGlobals(); });

it('pins stat, preserves the exact encoded member URL and sends only the bound bearer', async () => {
  const { api, get, fetch } = setup();
  expect(await api.readMemberOriginal(session, pin)).toEqual(new Uint8Array([104, 105]));
  expect(get).toHaveBeenCalledExactlyOnceWith(`/sessions/${session}/files/stat`, { file_id: 'file', revision_id: 'rev' },
    expect.objectContaining({ redirect: 'error', cache: 'no-store', expectedStatus: 200 }));
  expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ redirect: 'error', credentials: 'omit',
    headers: { Authorization: 'Bearer fixture' }, cache: 'no-store', referrerPolicy: 'no-referrer' }));
});
it.each([undefined, url + '&x=1', url + '#', url.replace('dev.', ''), url.replace(object, 'x'),
  url.replace(session, object), url.replace('member', 'share'), url.replace('%21', '!'),
  url.replace('r%C3', 'x/../r%C3'), url.replace('https://', 'https://u@'), url.replace('.com/', '.com:443/'),
  url.replace('https:', 'http:'), url.replace('r%C3', '%2Fr%C3')])('rejects a foreign or noncanonical location: %s', async member_url => {
  const { api, fetch } = setup({ member_url });
  await expect(api.readMemberOriginal(session, pin)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it.each([{ session_id: object }, { revision_id: 'other' }, { file_id: 'other' }, { size_bytes: 3 },
  { sha256: '1'.repeat(64) }, { filename: 'other' }, { deleted_at: '2026-01-01T00:00:00Z' }])('rejects changed stat %o', async changes => {
  const { api, fetch } = setup(changes);
  await expect(api.readMemberOriginal(session, pin)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it('stops before delivery when the selection retires during stat or base is unknown', async () => {
  const { api, get, fetch } = setup();
  const controller = new AbortController();
  get.mockImplementationOnce(async () => { controller.abort(); return row; });
  await expect(api.readMemberOriginal(session, pin, { signal: controller.signal })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  const custom = setup({}, 'https://api.dev.hypercli.com.evil.test/agents');
  await expect(custom.api.readMemberOriginal(session, pin)).rejects.toThrow();
  expect(custom.get).not.toHaveBeenCalled();
});
it('rejects oversize pins without a stat, and never returns raw URL or credential errors', async () => {
  const { api, get, fetch } = setup();
  await expect(api.readMemberOriginal(session, { ...pin, sizeBytes: 100_000_001 })).rejects.toThrow();
  expect(get).not.toHaveBeenCalled();
  fetch.mockRejectedValueOnce(new Error(`${url} Bearer fixture`));
  await expect(api.readMemberOriginal(session, pin)).rejects.toThrow(/^Could not verify session file$/);
});
it('cancels the stream as soon as the pinned length is exceeded', async () => {
  const { api, fetch } = setup();
  const cancel = vi.fn();
  fetch.mockResolvedValueOnce(new Response(new globalThis.ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(3)); }, cancel,
  })));
  await expect(api.readMemberOriginal(session, pin)).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
});
it('does not disclose bytes after access expires during a production read', async () => {
  const { api, fetch } = setup({ member_url: url.replace('dev.', '') }, 'https://api.hypercli.com/agents');
  let current = true;
  fetch.mockImplementationOnce(async () => { current = false; return new Response('hi'); });
  await expect(api.readMemberOriginal(session, pin, { isCurrent: () => current })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledWith(url.replace('dev.', ''), expect.anything());
});
it.each([new Response('hi', { status: 206 }), new Response('hi', { status: 302 }),
  new Response('hi', { headers: { 'Content-Length': '3' } }), new Response('h'), new Response('hit'), new Response('ho')])(
  'rejects partial, oversized, redirected or corrupt bytes %#', async response => {
  const { api, fetch } = setup();
  fetch.mockResolvedValueOnce(response);
  await expect(api.readMemberOriginal(session, pin)).rejects.toThrow();
});
