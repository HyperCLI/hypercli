import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { deriveRunnersApiBase, RunnersAPI, RunnerDeleteIncomplete } from '../src/index.js';

const f = JSON.parse(readFileSync(new URL('../../rs-sdk/tests/fixtures/runner_registration.json', import.meta.url), 'utf8'));
const id = f.runner_id;
const privateId = f.private.runner_id;
const sentinel = 'T_FAKE.928+';
const row = { ...f.base, ...f.presence };
const root = 'https://agents.invalid/prefix/agents/runners';
const api = new RunnersAPI(sentinel, { agentsApiBase: 'https://agents.invalid/prefix/agents' });

function registry() {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  return {
    fetch,
    reply: (data: unknown, status = 200) => fetch.mockResolvedValueOnce(new Response(JSON.stringify(data), { status })),
    sent(method: string, url: string, body?: unknown) {
      expect(fetch).toHaveBeenCalledTimes(1);
      const [target, init] = fetch.mock.calls[0];
      expect(target).toBe(url);
      expect(init).toMatchObject({ method, redirect: 'error', headers: { Authorization: `Bearer ${sentinel}` } });
      expect(init.body && JSON.parse(init.body)).toEqual(body);
      fetch.mockClear();
    },
  };
}
afterEach(() => vi.unstubAllGlobals());

it('registers fresh or known public and private identities once', async () => {
  const mock = registry();
  expect(deriveRunnersApiBase(root)).toBe(root);
  for (const mode of [undefined, true]) for (const runnerId of [undefined, mode ? privateId : id]) {
    const response = mode ? { ...f.base, runner_id: privateId, tags: f.private.tags } : f.base;
    mock.reply(response);
    const result = await api.register({ ...f.request, runnerId, private: mode });
    expect(result.runnerId).toBe(response.runner_id);
    expect(result.tags).toEqual(response.tags);
    expect(result.private).toBeUndefined();
    expect(result.connected).toBeUndefined();
    mock.sent('POST', root, { ...f.request, ...(mode ? { private: true } : {}), ...(runnerId ? { runner_id: runnerId } : {}) });
  }
});

it('keeps inventory projections separate from base and private detail', async () => {
  const mock = registry();
  const privateRow = { ...row, ...f.private };
  mock.reply([{ ...row, tags: ['private'], kind: 'future' }, privateRow]);
  const rows = await api.list();
  expect(rows[0].kind).toBe('future');
  expect(rows[0].private).toBeUndefined();
  expect(rows[1]).toMatchObject({ private: true, enrolled: false, connected: true, ready: false });
  expect(rows[1].pairingEligible).toBeUndefined();
  expect(rows[1].runnerId).not.toBe(rows[0].runnerId);
  mock.sent('GET', root);
  mock.reply({ ...privateRow, pairing_eligible: true });
  expect((await api.get(privateId)).pairingEligible).toBe(true);
  mock.sent('GET', `${root}/${privateId}`);
  mock.reply([]);
  expect(await api.list()).toEqual([]);
});

it('preserves omitted fields, nulls and shallow avatar replacement', async () => {
  const mock = registry();
  for (const body of [{}, { ui: null }, { ui: {} }, { ui: { avatar: null } }, { ui: { avatar: { image: 'img' } } }]) {
    mock.reply(f.base);
    await api.update(id, body);
    mock.sent('PATCH', `${root}/${id}`, body);
  }
  mock.reply({ ...f.base, meta: f.patch });
  const meta = { ui: { displayName: null, description: 'Build box', avatar: { image: null, iconIndex: 0 } } };
  expect((await api.update(id, meta)).meta).toEqual(meta);
  mock.sent('PATCH', `${root}/${id}`, f.patch);
});

it('distinguishes blocked, partially committed and complete DELETE', async () => {
  const mock = registry();
  mock.reply(f.live, 409);
  await expect(api.delete(id)).rejects.toThrow(/live control socket/);
  mock.sent('DELETE', `${root}/${id}`);
  mock.reply(f.partial, 409);
  const error = await api.delete(id).catch(e => e);
  expect(error).toBeInstanceOf(RunnerDeleteIncomplete);
  expect(error.receipt.deletedAgents).toEqual(f.deleted.deleted_agents);
  expect(error.receipt.remainingAgents[1].reason).toBe('Agent delete did not complete');
  mock.sent('DELETE', `${root}/${id}`);
  mock.reply({ detail: { ...f.partial.detail, deleted_agents: [] } }, 409);
  await expect(api.delete(id)).rejects.toMatchObject({ statusCode: 409, receipt: { deletedAgents: [] } });
  mock.sent('DELETE', `${root}/${id}`);
  mock.reply({ detail: { ...f.partial.detail, remaining_agents: [] } }, 409);
  const malformed = await api.delete(id).catch(e => e);
  expect(malformed.statusCode).toBe(409);
  expect(malformed).not.toBeInstanceOf(RunnerDeleteIncomplete);
  mock.sent('DELETE', `${root}/${id}`);
  mock.reply(f.deleted);
  expect(await api.delete(id)).toEqual({ ok: true, runnerId: id, assignmentsRemoved: 2, deletedAgents: f.deleted.deleted_agents });
  mock.sent('DELETE', `${root}/${id}`);
});

it('never replays requests on redirects, refusals or transport errors', async () => {
  const mock = registry();
  for (const op of [() => api.register(f.request), () => api.update(id, {}), () => api.delete(id)]) {
    for (const status of [307, 308, 401, 403, 404, 409, 422, 429, 503]) {
      mock.reply({ detail: sentinel }, status);
      const err = await op().catch(e => e);
      expect(err.statusCode).toBe(status);
      expect(String(err)).not.toContain(sentinel);
      expect(mock.fetch).toHaveBeenCalledTimes(1);
      mock.fetch.mockClear();
    }
    mock.fetch.mockRejectedValueOnce(new TypeError('lost reply'));
    await expect(op()).rejects.toThrow('lost reply');
    expect(mock.fetch).toHaveBeenCalledTimes(1);
    mock.fetch.mockClear();
  }
});

it('rejects malformed or mismatched replies and unsafe identities', async () => {
  const mock = registry();
  for (const data of [{ runners: [] }, [f.base], [{ ...row, connected: 'false' }], [{ ...row, private: true }],
    [{ ...row, created_at: 'invalid' }], [{ ...row, pairing_eligible: false }], [{ ...row, meta: null }], [{ ...row, connection_scope: 'other' }]]) {
    mock.reply(data);
    await expect(api.list()).rejects.toThrow();
  }
  mock.reply({ ...row, ...f.private });
  await expect(api.get(privateId)).rejects.toThrow();
  mock.reply({ ...row, runner_id: row.owner_user_id });
  await expect(api.get(id)).rejects.toThrow();
  mock.reply(row);
  await expect(api.update(id, {})).rejects.toThrow();
  for (const op of [() => api.register({ ...f.request, runnerId: id }), () => api.update(id, {})]) {
    mock.reply({ ...f.base, runner_id: row.owner_user_id });
    await expect(op()).rejects.toThrow();
  }
  for (const change of [{ ok: 1 }, { assignments_removed: true }, { runner_id: row.owner_user_id }]) {
    mock.reply({ ...f.deleted, ...change });
    await expect(api.delete(id)).rejects.toThrow();
  }
  mock.fetch.mockClear();
  await expect(api.delete('../x')).rejects.toThrow();
  expect(mock.fetch).not.toHaveBeenCalled();
});

it('discards malformed JSON without retaining the decoder error', async () => {
  const mock = registry();
  mock.fetch.mockResolvedValueOnce(new Response(sentinel));
  const error = await api.list().catch(e => e);
  expect(error).toBeInstanceOf(Error);
  expect(error.cause).toBeUndefined();
  expect(inspect(error, { depth: null })).not.toContain(sentinel);
  expect(error.message).toBe('Invalid runner registry response');
});

it('redacts partial deletion diagnostics without losing progress', async () => {
  const mock = registry();
  const [first, second] = f.partial.detail.remaining_agents;
  mock.reply({ detail: { ...f.partial.detail, message: `kept ${sentinel}`,
    remaining_agents: [{ ...first, reason: `busy ${sentinel}/${sentinel}` }, second] } }, 409);
  const error = await api.delete(id).catch(e => e);
  expect(error).toBeInstanceOf(RunnerDeleteIncomplete);
  expect(error.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain(sentinel);
  expect(inspect(error, { depth: null })).not.toContain(sentinel);
  expect(error.receipt).toEqual({
    message: 'kept [REDACTED]', deletedAgents: f.partial.detail.deleted_agents,
    remainingAgents: [{ agentId: first.agent_id, reason: 'busy [REDACTED]/[REDACTED]' },
      { agentId: second.agent_id, reason: second.reason }],
  });
  mock.sent('DELETE', `${root}/${id}`);
});
