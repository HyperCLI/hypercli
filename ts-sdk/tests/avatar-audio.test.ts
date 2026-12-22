import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { HyperCLI, type AgentAvatarAudio } from '../src/index.js';

const base = 'https://gateway.invalid/prefix/agents';
const path = '/deployments/a/avatar-audio';
const audio = new Uint8Array([9, 0, 255, 8]).subarray(1, 3);
const empty: AgentAvatarAudio = { id: 'a', avatar_audio_url: null, s3_key: null };
const uploaded = { id: 'a', avatar_audio_url: 'https://cdn.invalid/private', s3_key: 'private-key' };
function deployments(agentsApiBaseUrl = base) {
  return new HyperCLI({ apiUrl: 'https://product.invalid', apiKey: 'other', agentApiKey: 'owner-secret', agentsApiBaseUrl }).deployments;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('uses owner gateway metadata and raw bytes, with opaque traces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'audio-'));
  try {
    const trace = join(dir, 'http.jsonl');
    vi.stubEnv('HYPER_HTTP_TRACE_FILE', trace);
    const read = { ...uploaded, s3_key: null };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(read))
      .mockResolvedValueOnce(Response.json(uploaded))
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json({ detail: 'private-error' }, { status: 413 }))
      .mockResolvedValueOnce(Response.json({ id: 'a' }))
      .mockResolvedValueOnce(Response.json({ ...uploaded, id: 'private-other' }))
      .mockResolvedValueOnce(Response.json({ ...empty, s3_key: 42 }));
    vi.stubGlobal('fetch', fetch);
    const api = deployments();
    expect(await api.getAvatarAudio('a')).toEqual(read);
    expect(await api.uploadAvatarAudio('a', audio, 'audio/webm')).toEqual(uploaded);
    expect(await api.deleteAvatarAudio('a')).toEqual(empty);
    await expect(api.uploadAvatarAudio('a', audio, 'audio/webm')).rejects.toMatchObject({ statusCode: 413 });
    await expect(api.getAvatarAudio('a')).rejects.toThrow();
    await expect(api.uploadAvatarAudio('a', audio, 'audio/webm')).rejects.toThrow();
    await expect(api.deleteAvatarAudio('a')).rejects.toThrow();
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'POST', 'DELETE', 'POST', 'GET', 'POST', 'DELETE']);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe(base + path);
      expect(init).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer owner-secret' } });
      if (init.method === 'POST') expect(init.headers['Content-Type']).toBe('audio/webm');
      expect([...new Uint8Array(await new Response(init.body).arrayBuffer())]).toEqual(init.method === 'POST' ? [0, 255] : []);
    }
    const lines = readFileSync(trace, 'utf8');
    expect(lines.trim().split('\n').map(line => JSON.parse(line).outcome)).toEqual([
      'success', 'success', 'success', 'http_error', 'decode_error', 'decode_error', 'decode_error',
    ]);
    expect(lines).toContain('<opaque non-JSON body>');
    expect(lines).not.toMatch(/owner-secret|private/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not resubmit either write on Node HTTP 421', async () => {
  const hits: unknown[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    hits.push([req.method, req.url, [...Buffer.concat(chunks)]]);
    res.writeHead(421).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const api = deployments(`http://127.0.0.1:${(server.address() as AddressInfo).port}/agents`);
    await expect(api.uploadAvatarAudio('a', audio, 'audio/wav')).rejects.toMatchObject({ statusCode: 421 });
    await expect(api.deleteAvatarAudio('a')).rejects.toMatchObject({ statusCode: 421 });
    expect(hits).toEqual([['POST', '/agents' + path, [0, 255]], ['DELETE', '/agents' + path, []]]);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
});

it('never retries uncertain writes', async () => {
  const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
  vi.stubGlobal('fetch', fetch);
  const api = deployments();
  await expect(api.uploadAvatarAudio('a', audio, 'audio/wav')).rejects.toThrow();
  await expect(api.deleteAvatarAudio('a')).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(2);
});
