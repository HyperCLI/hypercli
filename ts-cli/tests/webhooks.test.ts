/**
 * Wire-pinned tests for `hyper webhooks` (src/commands/webhooks.ts).
 *
 * Every wire request and response shape is loaded from the shared fixtures
 * pinned against the real backend routes:
 *   - rs-sdk/tests/fixtures/webhooks-registration.json (17 cases, driven through real HyperCLI.webhooks)
 *   - rs-sdk/tests/fixtures/webhooks-results.json      (11 cases through the standalone SDK lookup)
 *
 * No hand-invented wire mocks: `list`, `register`, and `revoke` run against a
 * real `HyperCLI` instance whose `globalThis.fetch` is stubbed from the shared
 * registration fixture; `results` stubs `globalThis.fetch` from the shared
 * results fixture and verifies `ctx.client()` is never constructed.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HyperCLI, type Agent } from '@hypercli.com/sdk';
import * as webhooks from '../src/commands/webhooks.js';
import { CliError, UsageError, exitCodeFor } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';

interface FixtureRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
}

interface RegistrationCase {
  request: FixtureRequest;
  response: {
    status: number;
    body: Record<string, unknown>;
  };
}

interface RegistrationFixture {
  baseUrl: string;
  agentId: string;
  missingAgentId: string;
  missingWebhookId: string;
  cases: Record<string, RegistrationCase>;
}

interface ResultsCase {
  request: FixtureRequest;
  response: {
    status: number;
    headers: Record<string, string>;
    absentHeaders: string[];
    body: Record<string, unknown>;
  };
}

interface ResultsFixture {
  baseUrl: string;
  agentId: string;
  webhookId: string;
  otherWebhookId: string;
  revokedWebhookId: string;
  teamsWebhookId: string;
  unknownWebhookId: string;
  webhookSecret: string;
  otherWebhookSecret: string;
  queuedRequestId: string;
  settledCompletedRequestId: string;
  settledFailedRequestId: string;
  unknownRequestId: string;
  cases: Record<string, ResultsCase>;
}

const here = dirname(fileURLToPath(import.meta.url));
const regFixture: RegistrationFixture = JSON.parse(
  readFileSync(resolve(here, '../../rs-sdk/tests/fixtures/webhooks-registration.json'), 'utf8'),
);
const resFixture: ResultsFixture = JSON.parse(
  readFileSync(resolve(here, '../../rs-sdk/tests/fixtures/webhooks-results.json'), 'utf8'),
);

const API_KEY = 'hyper_api_test_cli_webhooks_key';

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function stubJsonFetch(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
    }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function makeRealClientCtx(
  format: 'table' | 'json' = 'table',
): { ctx: CommandContext; client: HyperCLI; clientFactory: ReturnType<typeof vi.fn> } {
  const client = new HyperCLI({
    apiKey: API_KEY,
    apiUrl: regFixture.baseUrl,
  });
  const clientFactory = vi.fn(async () => client);
  return {
    ctx: { client: clientFactory, output: createOutput(format), format },
    client,
    clientFactory,
  };
}

function throwingClientCtx(format: 'table' | 'json' = 'table'): CommandContext {
  return {
    client: () => {
      throw new Error('command must not construct the SDK client');
    },
    output: createOutput(format),
    format,
  };
}

async function runErr(ctx: CommandContext, args: string[]): Promise<unknown> {
  return webhooks.run(ctx, args).then(
    () => null,
    (e: unknown) => e,
  );
}

async function withStdinTTY<T>(value: boolean | undefined, fn: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  try {
    return await fn();
  } finally {
    if (descriptor) {
      Object.defineProperty(process.stdin, 'isTTY', descriptor);
    } else {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }
}

function expectHeader(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

function expectedDetailText(detail: unknown): string {
  return typeof detail === 'string' ? detail : JSON.stringify(detail);
}

// ---------- fixture inventories ----------

describe('shared webhook fixture inventories', () => {
  it('loads all 20 registration cases and all 11 results cases', () => {
    expect(Object.keys(regFixture.cases).sort()).toEqual([
      'createChatTelegram',
      'createTriggerFresh',
      'createTriggerIdempotentReplay',
      'createTriggerWithIdempotencyKey',
      'createTriggerWithSessionId',
      'error400ChatProviderUnavailable',
      'error400ChatSessionIdForbidden',
      'error400IdempotencyKeyInvalid',
      'error400ProviderInvalid',
      'error401MissingAuth',
      'error403OwnerAccessRequired',
      'error403ServiceCredentialForbidden',
      'error404AgentNotFound',
      'error404WebhookNotFound',
      'error409IdempotencyKeyConflict',
      'error409LabelSessionIdConflict',
      'error409ProviderConflict',
      'error422ExtraFieldForbidden',
      'listWebhooks',
      'revokeWebhook',
    ]);
    expect(Object.keys(resFixture.cases).sort()).toEqual([
      'error401MissingSecret',
      'error401WrongSecret',
      'error404ForeignRequestPair',
      'error404MalformedRequestId',
      'error404RefusedChatWebhook',
      'error404RevokedWebhook',
      'error404UnknownRequest',
      'error404UnknownWebhook',
      'queuedUnsettled',
      'settledCompleted',
      'settledFailed',
    ]);
  });
});

// ---------- list (wired through real WebhooksAPI + registration fixture) ----------

describe('hyper webhooks list', () => {
  it('prints metadata table from the listWebhooks fixture without exposing any secret', async () => {
    const c = regFixture.cases.listWebhooks;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const { ctx } = makeRealClientCtx('table');

    await webhooks.run(ctx, ['list', '--agent', regFixture.agentId]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${regFixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(expectHeader(init, 'authorization')).toBe(`Bearer ${API_KEY}`);

    const out = stdout();
    expect(out).toContain('ID');
    expect(out).toContain('KIND');
    expect(out).toContain('PROVIDER');
    expect(out).toContain('LABEL');
    expect(out).toContain('SESSION');
    expect(out).toContain('STATE');
    expect(out).toContain('CREATED');
    expect(out).toContain('4605cffe-8222-4c84-aec7-0d968a87d66e');
    expect(out).toContain('github');
    expect(out).toContain('ci-hook');
    expect(out).toContain('11111111-2222-4333-8444-555555555555');
    expect(out).toContain('active');
    expect(out).toContain('2026-12-12T00:00:00+00:00');
    expect(out).toContain('6941e475-592b-4ab3-938d-8dec02912ea7');
    expect(out).toContain('telegram');
    expect(out).toContain('ops-bot');
    expect(out).toContain('revoked');
    expect(stderr()).toContain('total 2');
  });

  it('--json emits the exact fixture items array on one stdout line and progress on stderr', async () => {
    const c = regFixture.cases.listWebhooks;
    stubJsonFetch(c.response.status, c.response.body);
    const { ctx } = makeRealClientCtx('json');

    await webhooks.run(ctx, ['list', '--agent', regFixture.agentId, '--json']);

    const lines = stdout().split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Array<Record<string, unknown>>;
    expect(parsed).toEqual([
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
    for (const item of parsed) {
      expect(item).not.toHaveProperty('secret');
    }
    expect(stderr()).toContain('total 2');
    expect(stdout()).not.toContain('total 2');
  });

  it('handles an empty items list cleanly', async () => {
    stubJsonFetch(200, { items: [] });
    const { ctx } = makeRealClientCtx('table');

    await webhooks.run(ctx, ['list', '--agent', regFixture.agentId]);

    expect(stdout()).toContain('No webhooks found.');
    expect(stderr()).toContain('total 0');
  });

  it('resolves an unambiguous --agent prefix before calling webhooks.list', async () => {
    const c = regFixture.cases.listWebhooks;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const { ctx, client } = makeRealClientCtx('json');
    const listSpy = vi.spyOn(client.deployments, 'list').mockResolvedValue([
      { id: regFixture.agentId, name: 'alpha', state: 'RUNNING', runtime: 'opencode' } as unknown as Agent,
    ]);

    await webhooks.run(ctx, ['list', '--agent', 'alpha', '--json']);

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${regFixture.baseUrl}${c.request.path}`);
  });

  it('requires --agent and rejects extra positionals without constructing the SDK client', async () => {
    const missing = await runErr(throwingClientCtx(), ['list']);
    expect(missing).toBeInstanceOf(UsageError);
    expect(String((missing as Error).message)).toContain('--agent');

    const extra = await runErr(throwingClientCtx(), ['list', 'extra', '--agent', regFixture.agentId]);
    expect(extra).toBeInstanceOf(UsageError);
  });
});

// ---------- register (wired through real WebhooksAPI + registration fixture) ----------

describe('hyper webhooks register', () => {
  it('createTriggerFresh: prints server-minted secret once, warns on stderr, never logs to console', async () => {
    const c = regFixture.cases.createTriggerFresh;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const consoleSpies = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
    ];
    const { ctx } = makeRealClientCtx('table');

    await webhooks.run(ctx, ['register', '--agent', regFixture.agentId]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${regFixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(expectHeader(init, 'authorization')).toBe(`Bearer ${API_KEY}`);
    expect(expectHeader(init, 'idempotency-key')).toBeNull();
    expect(JSON.parse(String(init?.body))).toEqual(c.request.body);

    const out = stdout();
    expect(out).toContain('3c8f1a2b-7e4d-4c9a-9b1e-5a6f7c8d9e0f');
    expect(out).toContain('https://api.hypercli.com/agents/webhooks/3c8f1a2b-7e4d-4c9a-9b1e-5a6f7c8d9e0f');
    const secret = 'whsec_fixture_display_once_trigger_fresh_01';
    expect(out.split(secret).length - 1).toBe(1);
    expect(stderr()).toContain('store it now — not retrievable later');
    expect(stderr()).not.toContain(secret);
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('createTriggerWithIdempotencyKey: sends Idempotency-Key header (not in body) and emits JSON receipt', async () => {
    const c = regFixture.cases.createTriggerWithIdempotencyKey;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const { ctx } = makeRealClientCtx('json');

    await webhooks.run(ctx, [
      'register',
      '--agent',
      regFixture.agentId,
      '--kind',
      'trigger',
      '--provider',
      'github',
      '--label',
      'ci-hook',
      '--idempotency-key',
      'idem-trigger-ci-1',
      '--json',
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${regFixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(expectHeader(init, 'idempotency-key')).toBe('idem-trigger-ci-1');
    const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(sent).toEqual(c.request.body);
    expect('idempotencyKey' in sent).toBe(false);
    expect('secret' in sent).toBe(false);

    const lines = stdout().split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed).toEqual({
      id: '4605cffe-8222-4c84-aec7-0d968a87d66e',
      url: 'https://api.hypercli.com/agents/webhooks/4605cffe-8222-4c84-aec7-0d968a87d66e',
      secret: 'whsec_fixture_display_once_trigger_idem_02',
      state: 'active',
      kind: 'trigger',
      provider: 'github',
      label: 'ci-hook',
      sessionId: null,
    });
    expect(stderr()).toContain('store it now — not retrievable later');
    expect(stderr()).not.toContain('whsec_fixture_display_once_trigger_idem_02');
  });

  it('createTriggerWithSessionId: forwards --session as sessionId and prints destination row', async () => {
    const c = regFixture.cases.createTriggerWithSessionId;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const { ctx } = makeRealClientCtx('table');

    await webhooks.run(ctx, [
      'register',
      '--agent',
      regFixture.agentId,
      '--label',
      'nightly-bound',
      '--session',
      '11111111-2222-4333-8444-555555555555',
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${regFixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(JSON.parse(String(init?.body))).toEqual(c.request.body);
    expect(stdout()).toContain('session');
    expect(stdout()).toContain('11111111-2222-4333-8444-555555555555');
  });

  it('createTriggerIdempotentReplay: omits secret in stdout and JSON and notes replay on stderr', async () => {
    const c = regFixture.cases.createTriggerIdempotentReplay;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const { ctx } = makeRealClientCtx('json');

    await webhooks.run(ctx, [
      'register',
      '--agent',
      regFixture.agentId,
      '--provider',
      'github',
      '--label',
      'ci-hook',
      '--idempotency-key',
      'idem-trigger-ci-1',
      '--json',
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${regFixture.baseUrl}${c.request.path}`);
    expect(expectHeader(init, 'idempotency-key')).toBe('idem-trigger-ci-1');
    expect(JSON.parse(String(init?.body))).toEqual(c.request.body);

    const parsed = JSON.parse(stdout().trim()) as Record<string, unknown>;
    expect('secret' in parsed).toBe(false);
    expect(parsed).toEqual({
      id: '4605cffe-8222-4c84-aec7-0d968a87d66e',
      url: 'https://api.hypercli.com/agents/webhooks/4605cffe-8222-4c84-aec7-0d968a87d66e',
      state: 'active',
      kind: 'trigger',
      provider: 'github',
      label: 'ci-hook',
      sessionId: null,
    });
    expect(stderr()).toContain('idempotent replay');
    expect(stderr()).not.toContain('store it now');
  });

  it('createChatTelegram: registers day-one telegram chat webhook with string kind "chat"', async () => {
    const c = regFixture.cases.createChatTelegram;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const { ctx } = makeRealClientCtx('table');

    await webhooks.run(ctx, [
      'register',
      '--agent',
      regFixture.agentId,
      '--kind',
      'chat',
      '--provider',
      'telegram',
      '--label',
      'ops-bot',
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${regFixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(JSON.parse(String(init?.body))).toEqual(c.request.body);

    const out = stdout();
    expect(out).toContain('6941e475-592b-4ab3-938d-8dec02912ea7');
    expect(out).toContain('chat');
    expect(out).toContain('telegram');
    expect(out).toContain('ops-bot');
    expect(out).toContain('whsec_fixture_display_once_chat_telegram_03');
    expect(stderr()).toContain('store it now — not retrievable later');
  });

  it('validates register flags locally before constructing the SDK client', async () => {
    expect(await runErr(throwingClientCtx(), ['register'])).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['register', 'extra', '--agent', regFixture.agentId]),
    ).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['register', '--agent', regFixture.agentId, '--kind', 'bogus']),
    ).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['register', '--agent', regFixture.agentId, '--kind', 'chat']),
    ).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['register', '--agent', regFixture.agentId, '--provider', '   ']),
    ).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['register', '--agent', regFixture.agentId, '--label', '']),
    ).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['register', '--agent', regFixture.agentId, '--idempotency-key', '']),
    ).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['register', '--agent', regFixture.agentId, '--session', '   ']),
    ).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), [
        'register',
        '--agent',
        regFixture.agentId,
        '--kind',
        'chat',
        '--provider',
        'telegram',
        '--session',
        '11111111-2222-4333-8444-555555555555',
      ]),
    ).toBeInstanceOf(UsageError);
    // Caller-supplied secrets are forbidden; --secret is not a register flag.
    expect(
      await runErr(throwingClientCtx(), ['register', '--agent', regFixture.agentId, '--secret', 'caller']),
    ).toBeInstanceOf(UsageError);
  });
});

// ---------- revoke (wired through real WebhooksAPI + registration fixture) ----------

describe('hyper webhooks revoke', () => {
  it('revokeWebhook: deletes via deployment route with --yes and prints typed receipt', async () => {
    const c = regFixture.cases.revokeWebhook;
    const webhookId = c.request.path.split('/').pop() as string;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const { ctx } = makeRealClientCtx('table');

    await webhooks.run(ctx, ['revoke', webhookId, '--agent', regFixture.agentId, '--yes']);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${regFixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(expectHeader(init, 'authorization')).toBe(`Bearer ${API_KEY}`);

    const out = stdout();
    expect(out).toContain('4605cffe-8222-4c84-aec7-0d968a87d66e');
    expect(out).toContain('revoked');
    expect(out).toContain('trigger');
    expect(out).toContain('github');
    expect(out).toContain('ci-hook');
    expect(out).toContain('11111111-2222-4333-8444-555555555555');
  });

  it('--json bypasses confirmation and emits the exact WebhookRevokeReceipt', async () => {
    await withStdinTTY(false, async () => {
      const c = regFixture.cases.revokeWebhook;
      const webhookId = c.request.path.split('/').pop() as string;
      const fetchMock = stubJsonFetch(c.response.status, c.response.body);
      const { ctx } = makeRealClientCtx('json');

      await webhooks.run(ctx, ['revoke', webhookId, '--agent', regFixture.agentId, '--json']);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(stdout().trim()) as Record<string, unknown>;
      expect(parsed).toEqual({
        id: '4605cffe-8222-4c84-aec7-0d968a87d66e',
        state: 'revoked',
        kind: 'trigger',
        provider: 'github',
        label: 'ci-hook',
        sessionId: '11111111-2222-4333-8444-555555555555',
      });
    });
  });

  it('refuses non-TTY without --yes or --json before constructing the SDK client', async () => {
    await withStdinTTY(false, async () => {
      const err = await runErr(throwingClientCtx(), [
        'revoke',
        '4605cffe-8222-4c84-aec7-0d968a87d66e',
        '--agent',
        regFixture.agentId,
      ]);
      expect(err).toBeInstanceOf(CliError);
      expect(exitCodeFor(err as Error)).toBe(1);
      expect(String((err as Error).message)).toContain('pass --yes (or --json)');
    });
  });

  it('requires <webhook-id> and --agent without constructing the SDK client', async () => {
    expect(await runErr(throwingClientCtx(), ['revoke'])).toBeInstanceOf(UsageError);
    expect(await runErr(throwingClientCtx(), ['revoke', 'wh-1'])).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['revoke', 'a', 'b', '--agent', regFixture.agentId]),
    ).toBeInstanceOf(UsageError);
  });
});

// ---------- registration error contract (all 11 error cases from fixture) ----------

describe('hyper webhooks registration error contract (shared fixture)', () => {
  const errorMatrix: Array<{
    name: string;
    argv: (c: RegistrationCase) => string[];
    expectedAction: string;
  }> = [
    {
      name: 'error400ChatProviderUnavailable',
      argv: () => ['register', '--agent', regFixture.agentId, '--kind', 'chat', '--provider', 'teams'],
      expectedAction: 'register webhook failed',
    },
    {
      name: 'error400ProviderInvalid',
      argv: (c) => [
        'register',
        '--agent',
        regFixture.agentId,
        '--kind',
        'trigger',
        '--provider',
        String(c.request.body?.provider),
      ],
      expectedAction: 'register webhook failed',
    },
    {
      name: 'error400IdempotencyKeyInvalid',
      argv: (c) => [
        'register',
        '--agent',
        regFixture.agentId,
        '--idempotency-key',
        c.request.headers['Idempotency-Key'],
      ],
      expectedAction: 'register webhook failed',
    },
    {
      name: 'error401MissingAuth',
      argv: () => ['list', '--agent', regFixture.agentId],
      expectedAction: 'list webhooks failed',
    },
    {
      name: 'error403OwnerAccessRequired',
      argv: () => ['register', '--agent', regFixture.agentId],
      expectedAction: 'register webhook failed',
    },
    {
      name: 'error403ServiceCredentialForbidden',
      argv: () => ['register', '--agent', regFixture.agentId],
      expectedAction: 'register webhook failed',
    },
    {
      name: 'error404AgentNotFound',
      argv: () => ['list', '--agent', regFixture.missingAgentId],
      expectedAction: 'list webhooks failed',
    },
    {
      name: 'error404WebhookNotFound',
      argv: () => ['revoke', regFixture.missingWebhookId, '--agent', regFixture.agentId, '--yes'],
      expectedAction: 'revoke webhook failed',
    },
    {
      name: 'error409IdempotencyKeyConflict',
      argv: (c) => [
        'register',
        '--agent',
        regFixture.agentId,
        '--provider',
        String(c.request.body?.provider),
        '--label',
        String(c.request.body?.label),
        '--idempotency-key',
        c.request.headers['Idempotency-Key'],
      ],
      expectedAction: 'register webhook failed',
    },
    {
      name: 'error409LabelSessionIdConflict',
      argv: (c) => [
        'register',
        '--agent',
        regFixture.agentId,
        '--label',
        String(c.request.body?.label),
        '--session',
        String(c.request.body?.sessionId),
      ],
      expectedAction: 'register webhook failed',
    },
    {
      name: 'error409ProviderConflict',
      argv: () => ['register', '--agent', regFixture.agentId, '--kind', 'chat', '--provider', 'telegram'],
      expectedAction: 'register webhook failed',
    },
    {
      name: 'error422ExtraFieldForbidden',
      argv: () => ['register', '--agent', regFixture.agentId],
      expectedAction: 'register webhook failed',
    },
  ];

  it.each(errorMatrix)('surfaces $name as CliError with exact HTTP status and detail', async ({
    name,
    argv,
    expectedAction,
  }) => {
    const c = regFixture.cases[name];
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const { ctx } = makeRealClientCtx('table');

    const err = await runErr(ctx, argv(c));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${regFixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(err).toBeInstanceOf(CliError);
    expect(c.response.body).toHaveProperty('detail');
    const message = String((err as Error).message);
    expect(message).toContain(`${expectedAction}: HTTP ${c.response.status}:`);
    expect(message).toContain(expectedDetailText(c.response.body.detail));
  });
});

// ---------- results (standalone SDK lookup + shared results fixture) ----------

describe('hyper webhooks results (shared fixture)', () => {
  beforeEach(() => {
    vi.stubEnv('HYPER_AGENTS_API_BASE', resFixture.baseUrl);
  });

  it('queuedUnsettled: dials secret-auth GET, reports queued + Retry-After, never constructs SDK client or leaks secret', async () => {
    const c = resFixture.cases.queuedUnsettled;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body, c.response.headers);

    await webhooks.run(throwingClientCtx('table'), [
      'results',
      resFixture.webhookId,
      resFixture.queuedRequestId,
      '--secret',
      resFixture.webhookSecret,
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${resFixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(expectHeader(init, 'authorization')).toBe(c.request.headers.Authorization);

    const out = stdout();
    expect(out).toContain(resFixture.queuedRequestId);
    expect(out).toContain('queued');
    expect(out).toContain('retry_after');
    expect(out).toContain('1s');
    expect(stderr()).toContain('queued — retry after 1s');
    expect(out + stderr()).not.toContain(resFixture.webhookSecret);
  });

  it('queuedUnsettled --json: emits exact wire body on stdout and Retry-After advisory on stderr', async () => {
    const c = resFixture.cases.queuedUnsettled;
    stubJsonFetch(c.response.status, c.response.body, c.response.headers);

    await webhooks.run(throwingClientCtx('json'), [
      'results',
      resFixture.webhookId,
      resFixture.queuedRequestId,
      '--secret',
      resFixture.webhookSecret,
      '--json',
    ]);

    const lines = stdout().split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed).toEqual({
      requestId: resFixture.queuedRequestId,
      state: 'queued',
    });
    expect(stderr()).toContain('queued — retry after 1s');
    expect(stdout() + stderr()).not.toContain(resFixture.webhookSecret);
  });

  it('settledCompleted: renders flat terminal receipt in table and --json without retry_after', async () => {
    const c = resFixture.cases.settledCompleted;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body, c.response.headers);

    await webhooks.run(throwingClientCtx('table'), [
      'results',
      resFixture.webhookId,
      resFixture.settledCompletedRequestId,
      '--secret',
      resFixture.webhookSecret,
    ]);

    expect(fetchMock.mock.calls[0][0]).toBe(`${resFixture.baseUrl}${c.request.path}`);
    const out = stdout();
    expect(out).toContain(resFixture.settledCompletedRequestId);
    expect(out).toContain('completed');
    expect(out).toContain('2026-12-12T00:05:00+00:00');
    expect(out).toContain('end_turn');
    expect(out).toContain('512');
    expect(out).toContain('Deploy completed on staging.');
    expect(out).not.toContain('retry_after');
    expect(stderr()).toBe('');

    stdoutChunks = [];
    await webhooks.run(throwingClientCtx('json'), [
      'results',
      resFixture.webhookId,
      resFixture.settledCompletedRequestId,
      '--secret',
      resFixture.webhookSecret,
      '--json',
    ]);
    const parsed = JSON.parse(stdout().trim()) as Record<string, unknown>;
    expect(parsed).toEqual({
      requestId: resFixture.settledCompletedRequestId,
      state: 'completed',
      settledAt: '2026-12-12T00:05:00+00:00',
      usage: 512,
      stopReason: 'end_turn',
      message: 'Deploy completed on staging.',
    });
  });

  it('settledFailed: renders error-bearing terminal receipt with null usage', async () => {
    const c = resFixture.cases.settledFailed;
    stubJsonFetch(c.response.status, c.response.body, c.response.headers);

    await webhooks.run(throwingClientCtx('table'), [
      'results',
      resFixture.webhookId,
      resFixture.settledFailedRequestId,
      '--secret',
      resFixture.webhookSecret,
    ]);

    const out = stdout();
    expect(out).toContain('failed');
    expect(out).toContain('2026-12-12T00:06:00+00:00');
    expect(out).toContain('turn_failed: Runtime turn aborted before completion');
    expect(out).not.toContain('retry_after');

    stdoutChunks = [];
    await webhooks.run(throwingClientCtx('json'), [
      'results',
      resFixture.webhookId,
      resFixture.settledFailedRequestId,
      '--secret',
      resFixture.webhookSecret,
      '--json',
    ]);
    const parsed = JSON.parse(stdout().trim()) as Record<string, unknown>;
    expect(parsed).toEqual({
      requestId: resFixture.settledFailedRequestId,
      state: 'failed',
      settledAt: '2026-12-12T00:06:00+00:00',
      usage: null,
      error: {
        code: 'turn_failed',
        message: 'Runtime turn aborted before completion',
      },
    });
  });

  it('reads secret from stdin with --secret-stdin', async () => {
    const c = resFixture.cases.queuedUnsettled;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body, c.response.headers);
    const original = webhooks.secretStdin.read;
    webhooks.secretStdin.read = async () => `${resFixture.webhookSecret}\n`;
    try {
      await webhooks.run(throwingClientCtx('json'), [
        'results',
        resFixture.webhookId,
        resFixture.queuedRequestId,
        '--secret-stdin',
        '--json',
      ]);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`${resFixture.baseUrl}${c.request.path}`);
      expect(expectHeader(init, 'authorization')).toBe(c.request.headers.Authorization);
    } finally {
      webhooks.secretStdin.read = original;
    }
  });

  const resultsErrorMatrix: Array<{
    name: string;
    webhookId: string;
    requestId: string;
    secret: string;
    expectedDetail: string;
  }> = [
    {
      name: 'error401WrongSecret',
      webhookId: resFixture.webhookId,
      requestId: resFixture.queuedRequestId,
      secret: 'wrong-secret-probe',
      expectedDetail: 'Webhook secret verification failed',
    },
    {
      name: 'error401MissingSecret',
      webhookId: resFixture.webhookId,
      requestId: resFixture.queuedRequestId,
      secret: resFixture.webhookSecret,
      expectedDetail: 'Webhook secret verification failed',
    },
    {
      name: 'error404UnknownWebhook',
      webhookId: resFixture.unknownWebhookId,
      requestId: resFixture.queuedRequestId,
      secret: resFixture.webhookSecret,
      expectedDetail: 'Webhook endpoint not found',
    },
    {
      name: 'error404RevokedWebhook',
      webhookId: resFixture.revokedWebhookId,
      requestId: resFixture.queuedRequestId,
      secret: resFixture.webhookSecret,
      expectedDetail: 'Webhook endpoint not found',
    },
    {
      name: 'error404RefusedChatWebhook',
      webhookId: resFixture.teamsWebhookId,
      requestId: resFixture.queuedRequestId,
      secret: resFixture.webhookSecret,
      expectedDetail: 'Webhook endpoint not found',
    },
    {
      name: 'error404ForeignRequestPair',
      webhookId: resFixture.otherWebhookId,
      requestId: resFixture.queuedRequestId,
      secret: resFixture.otherWebhookSecret,
      expectedDetail: 'Webhook request not found',
    },
    {
      name: 'error404UnknownRequest',
      webhookId: resFixture.webhookId,
      requestId: resFixture.unknownRequestId,
      secret: resFixture.webhookSecret,
      expectedDetail: 'Webhook request not found',
    },
    {
      name: 'error404MalformedRequestId',
      webhookId: resFixture.webhookId,
      requestId: 'not-a-uuid',
      secret: resFixture.webhookSecret,
      expectedDetail: 'Webhook request not found',
    },
  ];

  it.each(resultsErrorMatrix)('surfaces $name with exact status and non-disclosing detail without leaking secret', async ({
    name,
    webhookId,
    requestId,
    secret,
    expectedDetail,
  }) => {
    const c = resFixture.cases[name];
    const fetchMock = stubJsonFetch(c.response.status, c.response.body, c.response.headers);

    const err = await runErr(throwingClientCtx('table'), [
      'results',
      webhookId,
      requestId,
      '--secret',
      secret,
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${resFixture.baseUrl}${c.request.path}`);
    expect(init?.method).toBe(c.request.method);
    expect(err).toBeInstanceOf(CliError);
    const message = String((err as Error).message);
    expect(message).toContain(`HTTP ${c.response.status}`);
    expect(message).toContain(expectedDetail);
    expect(message).not.toContain(secret);
    expect(stdout() + stderr()).not.toContain(secret);
  });

  it('percent-encodes webhook and request ids in the GET URL', async () => {
    vi.stubEnv('HYPER_AGENTS_API_BASE', 'https://api.unit.test/agents/');
    const fetchMock = stubJsonFetch(200, { requestId: 'req/2 ?', state: 'queued' }, { 'Retry-After': '1' });

    await webhooks.run(throwingClientCtx('table'), ['results', 'wh/1 #', 'req/2 ?', '--secret', 'whsec-1']);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.unit.test/agents/webhooks/wh%2F1%20%23/results/req%2F2%20%3F',
    );
  });

  it('validates results args and secret sources locally without dialing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1'])).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1', '--secret', 'a', '--secret-stdin']),
    ).toBeInstanceOf(UsageError);
    expect(await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1', '--secret', ''])).toBeInstanceOf(
      UsageError,
    );
    expect(await runErr(throwingClientCtx(), ['results', 'wh-1', '--secret', 's'])).toBeInstanceOf(UsageError);
    expect(await runErr(throwingClientCtx(), ['results', '--secret', 's'])).toBeInstanceOf(UsageError);
    expect(
      await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1', 'extra', '--secret', 's']),
    ).toBeInstanceOf(UsageError);

    await withStdinTTY(true, async () => {
      const err = await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1', '--secret-stdin']);
      expect(err).toBeInstanceOf(UsageError);
      expect(String((err as Error).message)).toContain('--secret-stdin');
    });

    const original = webhooks.secretStdin.read;
    webhooks.secretStdin.read = async () => '  \n';
    try {
      const err = await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1', '--secret-stdin']);
      expect(err).toBeInstanceOf(UsageError);
      expect(String((err as Error).message)).toContain('empty');
    } finally {
      webhooks.secretStdin.read = original;
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports busy 503 with Retry-After and scrubs secret from fallback errors', async () => {
    stubJsonFetch(503, { detail: 'busy' }, { 'Retry-After': '7' });
    const busyErr = await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1', '--secret', 'whsec-1']);
    expect(busyErr).toBeInstanceOf(CliError);
    expect(String((busyErr as Error).message)).toContain('retry after 7s');

    stubJsonFetch(500, { detail: 'rejected token whsec-1 (echo whsec-1)' });
    const scrubErr = await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1', '--secret', 'whsec-1']);
    expect(scrubErr).toBeInstanceOf(CliError);
    expect(String((scrubErr as Error).message)).not.toContain('whsec-1');
    expect(String((scrubErr as Error).message)).toContain('[redacted]');
  });

  it('renders cancelled as a terminal JSON receipt without a retry hint', async () => {
    const body = { requestId: 'r', state: 'cancelled', settledAt: '2026-12-01T00:00:00Z', usage: null };
    const mock = stubJsonFetch(200, body, { 'Retry-After': '8' });
    await webhooks.run(throwingClientCtx('json'), ['results', 'w', 'r', '--secret', resFixture.webhookSecret]);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout())).toEqual(body);
    expect(stderr()).not.toContain('retry');
  });

  it.each([
    { requestId: 'other', state: 'queued' },
    { requestId: 'r', state: 'accepted' },
    { requestId: 'r', state: 'failed' },
    { requestId: 'r', state: 'cancelled', settledAt: '2026-12-01T00:00:00Z', usage: null,
      error: { code: 'cancel', message: resFixture.webhookSecret } },
  ])('rejects mismatched, malformed or credential-bearing receipts %#', async (body) => {
    stubJsonFetch(200, body);
    const err = await runErr(throwingClientCtx('json'), ['results', 'w', 'r', '--secret', resFixture.webhookSecret]);
    expect(err).toBeInstanceOf(CliError);
    expect(stdout()).toBe('');
    expect((String(err) + stderr()).includes(resFixture.webhookSecret)).toBe(false);
  });

  it('rejects malformed 200 results payloads missing required wire fields', async () => {
    stubJsonFetch(200, { id: 'wrong-key', state: 'queued' });
    const missingReqId = await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1', '--secret', 'whsec-1']);
    expect(missingReqId).toBeInstanceOf(CliError);
    expect(String((missingReqId as Error).message)).toContain('requestId');

    stubJsonFetch(200, { requestId: 'req-1', status: 'wrong-key' });
    const missingState = await runErr(throwingClientCtx(), ['results', 'wh-1', 'req-1', '--secret', 'whsec-1']);
    expect(missingState).toBeInstanceOf(CliError);
    expect(String((missingState as Error).message)).toContain('state');
  });
});

// ---------- help & dispatch ----------

describe('hyper webhooks --help and dispatch', () => {
  it('prints usage offline for bare group, --help, and every subcommand --help', async () => {
    await webhooks.run(throwingClientCtx(), []);
    expect(stdout()).toContain('hyper webhooks list --agent NAME|ID [--json]');
    expect(stdout()).toContain('hyper webhooks register --agent NAME|ID');
    expect(stdout()).toContain('hyper webhooks revoke <webhook-id> --agent NAME|ID [--yes] [--json]');
    expect(stdout()).toContain('hyper webhooks results <webhook-id> <request-id>');

    for (const argv of [['--help'], ['list', '--help'], ['register', '--help'], ['revoke', '--help'], ['results', '--help']]) {
      stdoutChunks = [];
      await webhooks.run(throwingClientCtx(), argv);
      expect(stdout()).toContain('hyper webhooks');
    }
  });

  it('unknown subcommand is a UsageError with a suggestion', async () => {
    const err = await runErr(throwingClientCtx(), ['revok']);
    expect(err).toBeInstanceOf(UsageError);
    expect(String((err as Error).message)).toContain("did you mean 'revoke'");
  });

  it('dispatch strips only the subcommand token when flags precede it', async () => {
    const c = regFixture.cases.listWebhooks;
    const fetchMock = stubJsonFetch(c.response.status, c.response.body);
    const { ctx } = makeRealClientCtx('json');

    await webhooks.run(ctx, ['-o', 'json', 'list', '--agent', regFixture.agentId]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(stdout().trim()) as Array<Record<string, unknown>>;
    expect(parsed[0].id).toBe('4605cffe-8222-4c84-aec7-0d968a87d66e');
  });
});
