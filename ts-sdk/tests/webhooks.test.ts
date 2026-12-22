import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APIError,
  HyperCLI,
  WebhooksAPI,
  deriveWebhooksApiBase,
  getWebhookResult,
  WebhookResultError,
  type Webhook,
  type WebhookKind,
  type WebhookRegistration,
  type WebhookRevokeReceipt,
} from '../src/index.js';

interface FixtureRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
}

interface FixtureCase {
  request: FixtureRequest;
  response: {
    status: number;
    body: Record<string, unknown>;
  };
}

interface WebhooksFixture {
  baseUrl: string;
  agentId: string;
  missingAgentId: string;
  missingWebhookId: string;
  cases: Record<string, FixtureCase>;
}

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, '../../rs-sdk/tests/fixtures/webhooks-registration.json');
const fixture: WebhooksFixture = JSON.parse(readFileSync(fixturePath, 'utf8'));

const API_KEY = 'hyper_api_test_webhooks_key';

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function requestHeaders(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

function requestBody(c: FixtureCase): Record<string, unknown> {
  if (!c.request.body) {
    throw new Error(`Expected fixture request body for ${c.request.method} ${c.request.path}`);
  }
  return c.request.body;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('standalone webhook results', () => {
  const fixture = JSON.parse(readFileSync(resolve(here, '../../rs-sdk/tests/fixtures/webhooks-results.json'), 'utf8'));
  const secret = fixture.webhookSecret;
  const lookup = () => getWebhookResult('w', 'r', secret, fixture.baseUrl);
  const cancelled = { requestId: 'r', state: 'cancelled', settledAt: '2026-12-01T00:00:00Z', usage: null };

  it('replays the eleven receiver cases with only a webhook credential', async () => {
    expect(Object.keys(fixture.cases)).toHaveLength(11);
    for (const { request, response } of Object.values(fixture.cases) as FixtureCase[]) {
      const mock = vi.fn(async (_url: string, _init: RequestInit) => Response.json(response.body, response));
      vi.stubGlobal('fetch', mock);
      const [, , , webhook, , id] = request.path.split('/');
      const auth = request.headers.Authorization;
      const call = getWebhookResult(webhook, id, auth?.slice(7) ?? '', fixture.baseUrl);
      if (!auth) {
        await expect(call).rejects.toBeInstanceOf(WebhookResultError);
        expect(mock).not.toHaveBeenCalled();
        continue;
      }
      if (response.status === 200) {
        const { result, retryAfterSeconds } = await call;
        expect(result).toEqual(response.body);
        expect(retryAfterSeconds).toBe(result.state === 'queued' ? 1 : undefined);
      } else {
        await expect(call).rejects.toMatchObject({ status: response.status, message: response.body.detail });
      }
      expect(mock).toHaveBeenCalledTimes(1);
      const [url, init] = mock.mock.calls[0];
      expect(url).toBe(fixture.baseUrl + request.path);
      expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'manual' });
      expect(new Headers(init.headers).get('authorization') === auth).toBe(true);
      expect([...new Headers(init.headers).keys()].sort()).toEqual(['accept', 'authorization']);
    }
  });

  const uuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  it.each([`{${uuid}}`, `urn:uuid:${uuid}`])('matches canonical receipts for %s', async id => {
    for (const body of [{ requestId: uuid, state: 'queued' }, { ...cancelled, requestId: uuid }]) {
      vi.stubGlobal('fetch', async () => Response.json(body));
      expect((await getWebhookResult('w', id, secret, fixture.baseUrl)).result).toEqual(body);
    }
    vi.stubGlobal('fetch', async () => Response.json({ requestId: uuid.replace(/^a/, 'b'), state: 'queued' }));
    await expect(getWebhookResult('w', id, secret, fixture.baseUrl)).rejects.toThrow('invalid response requestId');
  });

  it('validates cancellation, correlation, shape and private fields', async () => {
    vi.stubGlobal('fetch', async () => Response.json(cancelled));
    expect((await lookup()).result).toEqual(cancelled);
    for (const body of [
      { ...cancelled, requestId: 'other' }, { ...cancelled, state: 'accepted' },
      { ...cancelled, state: 'queued' }, { ...cancelled, usage: -1 },
      { ...cancelled, usage: undefined }, { ...cancelled, message: secret },
      { ...cancelled, error: { code: 'err', message: secret } },
    ]) {
      vi.stubGlobal('fetch', async () => Response.json(body));
      await expect(lookup()).rejects.toBeInstanceOf(WebhookResultError);
    }
  });

  it('never retries or exposes status text, headers, diagnostics or transport failures', async () => {
    for (const status of [302, 429, 503, 500, 201]) {
      const mock = vi.fn(async () => Response.json({ detail: secret }, {
        status, statusText: secret, headers: { Location: '/elsewhere', 'Retry-After': status === 429 ? '7' : secret },
      }));
      vi.stubGlobal('fetch', mock);
      const error = await lookup().catch(e => e);
      expect(error).toBeInstanceOf(WebhookResultError);
      expect(error.status).toBe(status);
      expect(error.retryAfterSeconds).toBe(status === 429 ? 7 : undefined);
      expect(String(error).includes(secret)).toBe(false);
      expect(mock).toHaveBeenCalledTimes(1);
    }
    vi.stubGlobal('fetch', async () => { throw new Error(secret); });
    await expect(lookup()).rejects.toThrow(/^receiver request failed$/);
  });
});

describe('WebhooksAPI wire contract', () => {
  it('derives agents-prefixed base URLs and wires client.webhooks', () => {
    expect(deriveWebhooksApiBase('https://api.hypercli.com')).toBe('https://api.hypercli.com/agents');
    expect(deriveWebhooksApiBase('https://api.hypercli.com/agents')).toBe('https://api.hypercli.com/agents');
    expect(deriveWebhooksApiBase('https://api.hypercli.com/agents/')).toBe('https://api.hypercli.com/agents');
    expect(deriveWebhooksApiBase('https://api.hypercli.com/api')).toBe('https://api.hypercli.com/agents');
    expect(deriveWebhooksApiBase('https://api.agents.dev.hypercli.com')).toBe('https://api.agents.dev.hypercli.com/agents');
    expect(deriveWebhooksApiBase('http://127.0.0.1:8080/prefix')).toBe('http://127.0.0.1:8080/prefix/agents');

    expect(() => new WebhooksAPI('')).toThrow('API key required for webhooks');

    const client = new HyperCLI({
      apiKey: API_KEY,
      apiUrl: fixture.baseUrl,
    });
    expect(client.webhooks).toBeInstanceOf(WebhooksAPI);
  });

  it('creates a fresh unlabeled trigger webhook, returning the display-once secret without logging it', async () => {
    const c = fixture.cases.createTriggerFresh;
    const reqBody = requestBody(c);
    const fetchMock = stubFetch(c.response.status, c.response.body);
    const consoleSpies = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
    ];

    const client = new HyperCLI({ apiKey: API_KEY, apiUrl: fixture.baseUrl });
    const created: WebhookRegistration = await client.webhooks.create(fixture.agentId, {
      kind: reqBody.kind as WebhookKind,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${fixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    const headers = requestHeaders(init);
    expect(headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Idempotency-Key']).toBeUndefined();
    const sentBody = JSON.parse(String(init?.body));
    expect(sentBody).toEqual(reqBody);
    expect('secret' in sentBody).toBe(false);

    expect(created).toEqual({
      id: '3c8f1a2b-7e4d-4c9a-9b1e-5a6f7c8d9e0f',
      url: 'https://api.hypercli.com/agents/webhooks/3c8f1a2b-7e4d-4c9a-9b1e-5a6f7c8d9e0f',
      secret: 'whsec_fixture_display_once_trigger_fresh_01',
      state: 'active',
      kind: 'trigger',
      provider: null,
      label: null,
      sessionId: null,
    });

    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('creates a trigger webhook bound to a destination sessionId', async () => {
    const c = fixture.cases.createTriggerWithSessionId;
    const reqBody = requestBody(c);
    const fetchMock = stubFetch(c.response.status, c.response.body);

    const api = new WebhooksAPI(API_KEY, { apiBase: fixture.baseUrl });
    const created = await api.create(fixture.agentId, {
      kind: reqBody.kind as WebhookKind,
      label: reqBody.label as string,
      sessionId: reqBody.sessionId as string,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${fixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(JSON.parse(String(init?.body))).toEqual(reqBody);
    expect(created).toEqual({
      id: '5716d00f-9333-4d95-bfd8-1e079b98e77f',
      url: 'https://api.hypercli.com/agents/webhooks/5716d00f-9333-4d95-bfd8-1e079b98e77f',
      secret: 'whsec_fixture_display_once_trigger_session_04',
      state: 'active',
      kind: 'trigger',
      provider: null,
      label: 'nightly-bound',
      sessionId: '11111111-2222-4333-8444-555555555555',
    });
  });

  it('creates a trigger webhook with Idempotency-Key and strips any smuggled secret from the body', async () => {
    const c = fixture.cases.createTriggerWithIdempotencyKey;
    const reqBody = requestBody(c);
    const fetchMock = stubFetch(c.response.status, c.response.body);

    const api = new WebhooksAPI(API_KEY, { apiBase: fixture.baseUrl });
    const created = await api.create(fixture.agentId, {
      kind: reqBody.kind as WebhookKind,
      provider: reqBody.provider as string,
      label: reqBody.label as string,
      idempotencyKey: c.request.headers['Idempotency-Key'],
      // Even if a JS caller smuggles secret at runtime, it must never reach the wire.
      ...({ secret: 'caller-must-not-be-sent' } as Record<string, unknown>),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${fixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    const headers = requestHeaders(init);
    expect(headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Idempotency-Key']).toBe('idem-trigger-ci-1');
    const sentBody = JSON.parse(String(init?.body));
    expect(sentBody).toEqual(reqBody);
    expect('secret' in sentBody).toBe(false);
    expect('idempotencyKey' in sentBody).toBe(false);

    expect(created).toEqual({
      id: '4605cffe-8222-4c84-aec7-0d968a87d66e',
      url: 'https://api.hypercli.com/agents/webhooks/4605cffe-8222-4c84-aec7-0d968a87d66e',
      secret: 'whsec_fixture_display_once_trigger_idem_02',
      state: 'active',
      kind: 'trigger',
      provider: 'github',
      label: 'ci-hook',
      sessionId: null,
    });
  });

  it('handles idempotent replay with Idempotency-Key where secret is absent', async () => {
    const c = fixture.cases.createTriggerIdempotentReplay;
    const reqBody = requestBody(c);
    const fetchMock = stubFetch(c.response.status, c.response.body);

    const api = new WebhooksAPI(API_KEY, { agentsApiBase: `${fixture.baseUrl}/agents` });
    const replayed = await api.create(fixture.agentId, {
      kind: reqBody.kind as WebhookKind,
      provider: reqBody.provider as string,
      label: reqBody.label as string,
      idempotencyKey: c.request.headers['Idempotency-Key'],
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${fixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(requestHeaders(init)['Idempotency-Key']).toBe('idem-trigger-ci-1');
    expect(JSON.parse(String(init?.body))).toEqual(reqBody);

    expect('secret' in replayed).toBe(false);
    expect(replayed.secret).toBeUndefined();
    expect(replayed).toEqual({
      id: '4605cffe-8222-4c84-aec7-0d968a87d66e',
      url: 'https://api.hypercli.com/agents/webhooks/4605cffe-8222-4c84-aec7-0d968a87d66e',
      state: 'active',
      kind: 'trigger',
      provider: 'github',
      label: 'ci-hook',
      sessionId: null,
    });
  });

  it('creates a chat webhook with string kind "chat" (never an object) and day-one provider "telegram"', async () => {
    const c = fixture.cases.createChatTelegram;
    const reqBody = requestBody(c);
    const fetchMock = stubFetch(c.response.status, c.response.body);

    const api = new WebhooksAPI(API_KEY, { apiBase: fixture.baseUrl });
    const created = await api.create(fixture.agentId, {
      kind: reqBody.kind as WebhookKind,
      provider: reqBody.provider as string,
      label: reqBody.label as string,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${fixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    const sentBody = JSON.parse(String(init?.body));
    expect(typeof sentBody.kind).toBe('string');
    expect(sentBody).toEqual(reqBody);

    expect(created).toEqual({
      id: '6941e475-592b-4ab3-938d-8dec02912ea7',
      url: 'https://api.hypercli.com/agents/webhooks/6941e475-592b-4ab3-938d-8dec02912ea7',
      secret: 'whsec_fixture_display_once_chat_telegram_03',
      state: 'active',
      kind: 'chat',
      provider: 'telegram',
      label: 'ops-bot',
      sessionId: null,
    });
  });

  it('lists webhooks by unwrapping {"items": [...]} with camelCase createdAt/updatedAt', async () => {
    const c = fixture.cases.listWebhooks;
    const fetchMock = stubFetch(c.response.status, c.response.body);

    const api = new WebhooksAPI(API_KEY, { apiBase: fixture.baseUrl });
    const items: Webhook[] = await api.list(fixture.agentId);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${fixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(requestHeaders(init).Authorization).toBe(`Bearer ${API_KEY}`);
    expect(init?.body).toBeUndefined();

    expect(items).toEqual([
      {
        id: '4605cffe-8222-4c84-aec7-0d968a87d66e',
        kind: 'trigger',
        provider: 'github',
        label: 'ci-hook',
        sessionId: '11111111-2222-4333-8444-555555555555',
        state: 'active',
        createdAt: '2026-12-12T00:00:00+00:00',
        updatedAt: '2026-12-12T00:00:00+00:00',
      },
      {
        id: '6941e475-592b-4ab3-938d-8dec02912ea7',
        kind: 'chat',
        provider: 'telegram',
        label: 'ops-bot',
        sessionId: null,
        state: 'revoked',
        createdAt: '2026-12-12T00:01:00+00:00',
        updatedAt: '2026-12-12T00:02:00+00:00',
      },
    ]);
  });

  it('rejects a bare array list payload instead of pretending it succeeded', async () => {
    stubFetch(200, []);
    const api = new WebhooksAPI(API_KEY, { apiBase: fixture.baseUrl });
    await expect(api.list(fixture.agentId)).rejects.toThrow('Webhooks list response must be a JSON object.');
  });

  it('revokes a webhook and returns the typed 200 receipt', async () => {
    const c = fixture.cases.revokeWebhook;
    const fetchMock = stubFetch(c.response.status, c.response.body);

    const api = new WebhooksAPI(API_KEY, { apiBase: fixture.baseUrl });
    const webhookId = c.request.path.split('/').pop() ?? '';
    const receipt: WebhookRevokeReceipt = await api.revoke(fixture.agentId, webhookId);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${fixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(requestHeaders(init).Authorization).toBe(`Bearer ${API_KEY}`);
    expect(init?.body).toBeUndefined();

    expect(receipt).toEqual({
      id: '4605cffe-8222-4c84-aec7-0d968a87d66e',
      state: 'revoked',
      kind: 'trigger',
      provider: 'github',
      label: 'ci-hook',
      sessionId: '11111111-2222-4333-8444-555555555555',
    });
  });

  it('percent-encodes agentId and webhookId path segments', async () => {
    const c = fixture.cases.revokeWebhook;
    const fetchMock = stubFetch(c.response.status, c.response.body);
    const api = new WebhooksAPI(API_KEY, { apiBase: fixture.baseUrl });

    await api.revoke('agent/with space', 'wh#1/2');

    expect(fetchMock.mock.calls[0][0]).toBe(
      `${fixture.baseUrl}/agents/deployments/agent%2Fwith%20space/webhooks/wh%231%2F2`,
    );
  });

  it('does not retry uncertain POST create or DELETE revoke transport errors', async () => {
    const transportError = Object.assign(new Error('connection reset'), { cause: { code: 'ECONNRESET' } });
    const fetchMock = vi.fn().mockRejectedValue(transportError);
    vi.stubGlobal('fetch', fetchMock);

    const api = new WebhooksAPI(API_KEY, { apiBase: fixture.baseUrl });
    await expect(api.create(fixture.agentId, { kind: 'trigger' })).rejects.toBe(transportError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    await expect(api.revoke(fixture.agentId, fixture.missingWebhookId)).rejects.toBe(transportError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const errorCases: Array<{
    name: string;
    invoke: (api: WebhooksAPI, c: FixtureCase) => Promise<unknown>;
  }> = [
    {
      name: 'error400ChatProviderUnavailable',
      invoke: (api, c) => {
        const body = requestBody(c);
        return api.create(fixture.agentId, {
          kind: body.kind as WebhookKind,
          provider: body.provider as string,
        });
      },
    },
    {
      name: 'error400ChatSessionIdForbidden',
      invoke: (api, c) => {
        const body = requestBody(c);
        return api.create(fixture.agentId, {
          kind: body.kind as WebhookKind,
          provider: body.provider as string,
          sessionId: body.sessionId as string,
        });
      },
    },
    {
      name: 'error400ProviderInvalid',
      invoke: (api, c) => {
        const body = requestBody(c);
        return api.create(fixture.agentId, {
          kind: body.kind as WebhookKind,
          provider: body.provider as string,
        });
      },
    },
    {
      name: 'error400IdempotencyKeyInvalid',
      invoke: (api, c) => {
        const body = requestBody(c);
        return api.create(fixture.agentId, {
          kind: body.kind as WebhookKind,
          idempotencyKey: c.request.headers['Idempotency-Key'],
        });
      },
    },
    {
      name: 'error401MissingAuth',
      invoke: (api) => api.list(fixture.agentId),
    },
    {
      name: 'error403OwnerAccessRequired',
      invoke: (api, c) => api.create(fixture.agentId, { kind: requestBody(c).kind as WebhookKind }),
    },
    {
      name: 'error403ServiceCredentialForbidden',
      invoke: (api, c) => api.create(fixture.agentId, { kind: requestBody(c).kind as WebhookKind }),
    },
    {
      name: 'error404AgentNotFound',
      invoke: (api) => api.list(fixture.missingAgentId),
    },
    {
      name: 'error404WebhookNotFound',
      invoke: (api) => api.revoke(fixture.agentId, fixture.missingWebhookId),
    },
    {
      name: 'error409IdempotencyKeyConflict',
      invoke: (api, c) => {
        const body = requestBody(c);
        return api.create(fixture.agentId, {
          kind: body.kind as WebhookKind,
          provider: body.provider as string,
          label: body.label as string,
          idempotencyKey: c.request.headers['Idempotency-Key'],
        });
      },
    },
    {
      name: 'error409LabelSessionIdConflict',
      invoke: (api, c) => {
        const body = requestBody(c);
        return api.create(fixture.agentId, {
          kind: body.kind as WebhookKind,
          label: body.label as string,
          sessionId: body.sessionId as string,
        });
      },
    },
    {
      name: 'error409ProviderConflict',
      invoke: (api, c) => {
        const body = requestBody(c);
        return api.create(fixture.agentId, {
          kind: body.kind as WebhookKind,
          provider: body.provider as string,
        });
      },
    },
    {
      name: 'error422ExtraFieldForbidden',
      invoke: (api) => api.create(fixture.agentId, { kind: 'trigger' }),
    },
  ];

  it.each(errorCases)('surfaces $name as APIError with exact status and detail', async ({ name, invoke }) => {
    const c = fixture.cases[name];
    const fetchMock = stubFetch(c.response.status, c.response.body);
    const api = new WebhooksAPI(API_KEY, { apiBase: fixture.baseUrl });

    const err = await invoke(api, c).catch((e: unknown) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${fixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(err).toBeInstanceOf(APIError);
    const apiError = err as APIError;
    expect(apiError.statusCode).toBe(c.response.status);
    const expectedDetail = typeof c.response.body.detail === 'string'
      ? c.response.body.detail
      : JSON.stringify(c.response.body.detail);
    expect(apiError.detail).toBe(expectedDetail);
  });
});
