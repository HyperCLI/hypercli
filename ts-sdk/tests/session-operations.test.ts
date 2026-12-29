import { afterEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HTTPClient } from '../src/http.js';
import { SessionsAPI } from '../src/sessions.js';
import f from '../../rs-sdk/tests/fixtures/session-operations.json';

const { session: s, agent: a, room: r } = f;
const base = 'https://gateway.invalid/agents';
function httpAdapter(url: string) {
  const http = new HTTPClient(url, 'fixture');
  return new SessionsAPI({
    get: http.get.bind(http), post: http.post.bind(http),
    delete: http.delete.bind(http), postAccepted: http.postAccepted.bind(http),
  });
}
const api = httpAdapter(base);
afterEach(() => vi.unstubAllGlobals());

it('maps the authenticated session and parent contracts', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  async function check(method: string, path: string, data: unknown, run: () => Promise<unknown>) {
    fetch.mockResolvedValueOnce(new Response(JSON.stringify(data), { status: data === undefined ? 202 : 200 }));
    expect(await run()).toStrictEqual(data);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(base + path, expect.objectContaining({
      method, redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer fixture' }),
    }));
    if (path.includes('/capabilities')) expect(fetch.mock.calls[0][1].cache).toBe('no-store');
    expect(await new Response(fetch.mock.calls[0][1].body).text()).toBe('');
    fetch.mockClear();
  }
  await check('POST', `/sessions/${s}/messages/7/resubmit?agent_id=${a}`, f.queued, () => api.resubmitSessionMessage(s, 7, a));
  await check('POST', `/sessions/${s}/messages/7/resubmit`, { ...f.queued, message_id: 'm' }, () => api.resubmitSessionMessage(s, 7));
  await check('POST', `/sessions/${s}/import`, undefined, () => api.requestSessionImport(s));
  for (const events of [[], f.events]) await check('GET', `/sessions/${s}/room/events`, events, () => api.getRoomEvents(s));
  for (const c of f.capabilities) await check('GET', `/sessions/${s}/capabilities?agent_id=${a}`, c, () => api.getSessionPromptCapabilities(s, a));
  await check('DELETE', `/rooms/${r}`, f.deleted, () => api.deleteRoom(r));
  for (const receipt of f.sessionDeleted) {
    await check('DELETE', `/sessions/${s}`, receipt, () => api.deleteSession(s));
    for (const patch of [{ id: r }, { room_id: s }, { status: 'live' }, { extra: 1 }]) {
      fetch.mockResolvedValueOnce(Response.json({ ...receipt, ...patch }));
      await expect(api.deleteSession(s)).rejects.toThrow();
    }
    fetch.mockClear();
  }
});

it.each(f.invalidDeletedAt)('rejects deletion timestamp %s', async (deleted_at) => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...f.sessionDeleted[0], deleted_at }));
  vi.stubGlobal('fetch', fetch);
  await expect(api.deleteSession(s)).rejects.toThrow('Invalid session deletion receipt');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rejects malformed or mismatched successes and retains status and detail', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const [status, body] of f.invalidImport) {
    fetch.mockResolvedValueOnce(new Response(body ? String(body) : null, { status: Number(status) }));
    await expect(api.requestSessionImport(s)).rejects.toThrow();
  }
  for (const status of f.errors) {
    fetch.mockResolvedValueOnce(Response.json({ detail: f.detail }, { status }));
    await expect(api.resubmitSessionMessage(s, 7)).rejects.toMatchObject({ statusCode: status, detail: JSON.stringify(f.detail) });
  }
  fetch.mockResolvedValueOnce(Response.json(f.queued, { status: 202 }));
  await expect(api.resubmitSessionMessage(s, 7)).rejects.toThrow();
  for (const patch of [{ seq: 8 }, { session_id: a }, { state: 'accepted' }, { message_id: 1 }]) {
    fetch.mockResolvedValueOnce(Response.json({ ...f.queued, ...patch }));
    await expect(api.resubmitSessionMessage(s, 7)).rejects.toThrow();
  }
  for (const patch of [{ agent_id: r }, { status: 'pending' }, { prompt_capabilities: [] }]) {
    fetch.mockResolvedValueOnce(Response.json({ ...f.capabilities[0], ...patch }));
    await expect(api.getSessionPromptCapabilities(s, a)).rejects.toThrow();
  }
  fetch.mockResolvedValueOnce(Response.json([{ ...f.events[0], seq: false }]));
  await expect(api.getRoomEvents(s)).rejects.toThrow();
  for (const patch of [{ id: s }, { status: 'live' }, { token_limit: '25' }]) {
    fetch.mockResolvedValueOnce(Response.json({ ...f.deleted, ...patch }));
    await expect(api.deleteRoom(r)).rejects.toThrow();
  }
});

it('rejects positional records and externally tagged discriminators', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const body of f.invalidResubmit) {
    fetch.mockResolvedValueOnce(Response.json(body));
    await expect(api.resubmitSessionMessage(s, 7)).rejects.toThrow();
  }
  for (const body of f.invalidCapabilities) {
    fetch.mockResolvedValueOnce(Response.json(body));
    await expect(api.getSessionPromptCapabilities(s, a)).rejects.toThrow();
  }
  for (const body of f.invalidEvents) {
    fetch.mockResolvedValueOnce(Response.json(body));
    await expect(api.getRoomEvents(s)).rejects.toThrow();
  }
});

it('only sends positive safe resubmit sequences', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const seq of f.invalidSeq) await expect(api.resubmitSessionMessage(s, seq)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  const receipt = { ...f.queued, seq: f.maxSeq };
  fetch.mockResolvedValueOnce(Response.json(receipt));
  expect(await api.resubmitSessionMessage(s, f.maxSeq)).toEqual(receipt);
  expect(fetch.mock.calls[0][0]).toBe(`${base}/sessions/${s}/messages/${f.maxSeq}/resubmit`);
});

it('never replays bodyless writes on Node 421, redirect or disconnect', async () => {
  let hits = 0;
  let status = 421;
  const server = createServer((req, res) => {
    hits++;
    req.resume();
    if (!status) return req.socket.destroy();
    res.writeHead(status, { Location: '/other' });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const client = httpAdapter(`http://127.0.0.1:${(server.address() as AddressInfo).port}/agents`);
    for (status of [421, 307, 308, 0]) {
      for (const run of [() => client.requestSessionImport(s), () => client.resubmitSessionMessage(s, 7), () => client.deleteRoom(r)]) {
        hits = 0;
        if (status === 421) await expect(run()).rejects.toMatchObject({ statusCode: 421 });
        else await expect(run()).rejects.toThrow();
        expect(hits).toBe(1);
      }
    }
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
});
