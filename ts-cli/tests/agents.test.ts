/**
 * Tests for `hyper agents` (src/commands/agents.ts).
 *
 * Mock seam: CommandContext.client is an injectable lazy factory. Tests pass a
 * fake HyperCLI whose .deployments is a MOCK Deployments record (every method
 * a vi.fn, `as unknown as Deployments` — the createMockDeploymentsApi helper),
 * so nothing here touches the network.
 */

import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APIError,
  type Agent,
  type AgentLaunchConfig,
  type Deployments,
  type HyperCLI,
  type Routine,
} from '@hypercli.com/sdk';
import * as agents from '../src/commands/agents.js';
import * as jobs from '../src/commands/jobs.js';
import * as routines from '../src/commands/routines.js';
import { parseUniversal } from '../src/core/argv.js';
import { CliError, UsageError, exitCodeFor } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';
import reactionFixture from '../../ts-sdk/tests/fixtures/session-reactions.json';

const ID_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const ID_A2 = 'aaaaaaaa-9999-4999-8999-999999999999';

// Dashboard selection follows Agents routing, including an explicit override.
const dashboardCases = [
  { apiBase: 'https://api.dev.hypercli.com', agentsBase: '', consoleBase: 'https://console.dev.hypercli.com' },
  { apiBase: 'https://api.hypercli.com', agentsBase: '', consoleBase: 'https://console.hypercli.com' },
  { apiBase: 'https://api.hypercli.com', agentsBase: 'https://api.dev.hypercli.com/agents', consoleBase: 'https://console.dev.hypercli.com' },
  { apiBase: 'https://api.dev.hypercli.com', agentsBase: 'https://api.hypercli.com/agents', consoleBase: 'https://console.hypercli.com' },
];

// Sentinels: must never appear in full on stdout/stderr anywhere.
const JWT = 'jwt-sentinel-must-not-print';
const SCOPED_KEY = 'hak-scoped-FULLSECRET-0000aaaa';

let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let stdoutChunks: string[];
let stderrChunks: string[];
let home: string;

const stdout = () => stdoutChunks.join('');
const stderr = () => stderrChunks.join('');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hyper-agents-test-'));
  vi.stubEnv('HYPER_HOME', home);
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
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('local action previews', () => {
  const groups = { agents, jobs, routines };
  const cases: [string, string[], string | null, Record<string, unknown>?][] = [
    ['jobs cancel', ['job'], 'job'],
    ['jobs cancel', ['job', '--yes'], 'job'],
    ['jobs extend', ['job', '--seconds', '7200'], 'job', { total_runtime_seconds: 7200 }],
    ['jobs token', ['job'], 'job'],
    ['jobs exec', ['job', '-t', '12', '--', 'canary', '--dry-run'], 'job', { argument_count: 2, timeout_seconds: 12 }],
    ['agents start', ['name'], 'name'],
    ['agents stop', ['name', '-y'], 'name'],
    ['agents delete', ['name', '--yes'], 'name'],
    ['agents archive', ['name'], 'name'],
    ['agents restore', ['name'], 'name'],
    ['agents set runtime', ['name', 'generic'], 'name', { runtime: 'generic', reset_launch_image_on_change: false }],
    ['agents set runtime', ['name', 'codex'], 'name', { runtime: 'codex', reset_launch_image_on_change: true }],
    ['agents reset runtime', ['name', '--yes'], 'name', { reset_env: false }],
    ['agents reset runtime', ['name', '--force'], 'name', { reset_env: true }],
    ['agents reset runtime', ['hyper_api_canary', '--force'], '[redacted]', { reset_env: true }],
    ['agents reset runtime', ['https://example.test/?token=canary'], '[redacted]', { reset_env: false }],
    ['agents set session-import', ['name', 'none'], 'name', { session_import: 'none' }],
    ['agents chat', ['name', 'canary', '--first-message', 'canary', '--mcp-servers', '/missing/canary'], 'name', { start_if_needed: true }],
    ['agents exec', ['name', '--', 'canary', '--json', '--dry-run'], 'name', { argument_count: 3, timeout_seconds: 30 }],
    ['agents exec', ['name', 'canary'], 'name', { argument_count: 1 }],
    ['agents login', ['name', '--from-host-creds'], 'name', { host_credentials: true }],
    ['agents login', ['name', '--flow', 'device-auth'], 'name'],
    ['agents login', ['name', '--flow', 'paste-back'], 'name'],
    ['agents shell', ['name', '--shell', 'canary'], 'name'],
    ['agents cp', ['/missing/canary', 'name:/canary'], 'name', { direction: 'up', may_overwrite: 'remote' }],
    ['agents cp', ['name:canary', '/missing/canary'], 'name', { direction: 'down', may_overwrite: 'local' }],
    ['agents activate', ['canary', '--extend-existing'], null, { extend_existing: true }],
    ['agents token', ['name', '--scope', 'canary'], 'name'],
    ['agents routes add', ['self', 'web', '--port', '8080', '--no-auth', '--prefix', 'canary'], 'self', { route: 'web', port: 8080, auth: false }],
    ['agents routes remove', ['name', 'web'], 'name', { route: 'web' }],
    ['agents inference set', ['self', 'coding', '--base-url', 'https://canary', '--key-stdin'], 'self', { slot: 'coding' }],
    ['agents inference set', ['name', 'decision', '--base-url', 'https://canary', '--key-file', '/missing/canary'], 'name', { slot: 'decision' }],
    ['agents inference remove', ['self', 'default'], 'self', { slot: 'default' }],
    ['agents routines create', ['--agent', 'name', '--prompt', 'canary', '--cron', '* * * * *'], 'name', { schedule: 'cron' }],
    ['agents routines delete', ['routine'], 'routine'],
    ['agents routines update', ['routine', '--disable', '--prompt', 'canary', '--session', 'null'], 'routine', { session: 'clear', enabled: false }],
    ['agents routines update', ['routine', '--cron', '', '--run-at', '2030-01-01T00:00:00Z'], 'routine', { cron: 'clear', run_at: 'replace' }],
    ['routines create', ['--run-at', '2030-01-01T00:00:00Z', '--prompt', 'canary', '--disabled'], null, { schedule: 'once', enabled: false }],
    ['routines run', ['routine', '--wait'], 'routine', { wait: true }],
    ['routines delete', ['routine', '-y'], 'routine'],
  ];

  const forbidden = vi.fn((): never => { throw new Error('unexpected client or stdin access'); });
  beforeEach(() => {
    forbidden.mockClear();
    vi.spyOn(agents.execStdin, 'collect').mockImplementation(forbidden);
    vi.spyOn(agents.inferenceKeyStdin, 'read').mockImplementation(forbidden);
  });
  afterEach(() => {
    vi.mocked(agents.execStdin.collect).mockRestore();
    vi.mocked(agents.inferenceKeyStdin.read).mockRestore();
  });

  async function invoke(line: string, args: string[]) {
    const [group, ...leaf] = line.split(' ');
    const argv = [...leaf, ...args];
    const { format } = parseUniversal(argv);
    await groups[group as keyof typeof groups].run({ client: forbidden, format, output: createOutput(format) }, argv);
  }

  it.each(cases)('%s previews safely in both formats', async (operation, args, target, details) => {
    for (const flags of [[], ['--json'], ['--output', 'json'], ['-o', 'json']]) {
      stdoutChunks.length = 0;
      await invoke(operation, ['--dry-run', ...flags, ...args]);
      expect(forbidden).not.toHaveBeenCalled();
      expect(stderr()).toBe('');
      expect(stdout()).not.toContain('canary');
      if (flags.length) {
        expect(JSON.parse(stdout())).toMatchObject({ dry_run: true, executed: false, operation, target, ...details });
      } else {
        expect(stdout()).toMatch(/^Dry run: would /);
        if (target) expect(stdout()).toContain(target);
      }
    }
  });

  it.each([
    'jobs cancel', 'jobs extend abc --seconds 0', 'jobs exec abc --timeout 301 -- tool',
    'agents delete a b', 'agents set runtime a invalid', 'agents cp a b',
    'agents exec a --', 'agents chat a prompt --permissions ask', 'agents login a --session 0',
    'agents login a --flow host-creds', 'agents login a --from-host-creds --flow env',
    'agents routes add self web --port 0', 'agents inference remove self invalid',
    'agents inference set self coding --base-url https://example.invalid --key-stdin --key-file missing',
    'agents routines update r --enable --disable', 'routines create --prompt text', 'routines run r --timeout 0',
    'agents routines update r --cron daily --run-at tomorrow',
    'jobs list', 'agents list', 'agents routes list self', 'routines get r',
  ])('rejects invalid or unsupported preview: %s', async line => {
    const parts = line.split(' ');
    parts.splice(parts.includes('--') ? parts.indexOf('--') : parts.length, 0, '--dry-run');
    await expect(invoke(parts.join(' '), [])).rejects.toBeInstanceOf(UsageError);
    expect(forbidden).not.toHaveBeenCalled();
    expect(stdout()).toBe('');
  });

  it.each([
    ['agents activate', ['first-canary', 'extra-canary', '--dry-run'], 'expected exactly one activation code'],
    ['agents activate', ['first-canary', 'extra-canary'], 'expected exactly one activation code'],
    ['agents login', ['name', '--flow', 'unknown-canary', '--dry-run'], 'unknown --flow; see hyper agents login --help'],
  ] as const)('%s rejects invalid input without echoing operands', async (operation, args, message) => {
    await expect(invoke(operation, [...args])).rejects.toThrow(new UsageError(message));
    expect(forbidden).not.toHaveBeenCalled();
    expect(stdout() + stderr()).toBe('');
  });

  it.each(['jobs exec', 'agents exec'])('%s keeps --dry-run after -- literal', async operation => {
    await expect(invoke(operation, ['name', '--', 'tool', '--dry-run'])).rejects.toThrow('unexpected client');
    expect(forbidden).toHaveBeenCalledOnce();
    expect(stdout()).toBe('');
  });

  it.each(['jobs exec', 'agents exec'])('%s validates UTF-8 byte length locally', async operation => {
    await expect(invoke(operation, ['name', '--dry-run', '--', 'é'.repeat(32769)])).rejects.toBeInstanceOf(UsageError);
    expect(forbidden).not.toHaveBeenCalled();
  });
});

// ---------- fixtures ----------

function agentFixture(overrides: Record<string, unknown> = {}): Agent {
  return {
    id: ID_A,
    userId: 'user-1',
    state: 'RUNNING',
    name: 'alpha',
    handle: null,
    displayName: 'alpha',
    avatarUrl: null,
    runtime: 'openclaw_acp',
    hostname: 'alpha.hypercli.run',
    cpu: 2,
    memory: 4,
    requestedSize: 'small',
    tags: [],
    launchEpoch: 3,
    agentSlotId: 'slot-1',
    clusterId: 'cluster-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-02-01T00:00:00Z'),
    startedAt: new Date('2026-01-02T00:00:00Z'),
    stoppedAt: null,
    archivedAt: null,
    jwtToken: JWT,
    meta: { plan_id: 'solo' },
    routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
    launchConfig: { env: { FOO: 'bar' }, image: 'img' },
    publicUrl: 'https://alpha.hypercli.run',
    desktopUrl: null,
    shellUrl: null,
    ...overrides,
  } as unknown as Agent;
}

function launchConfigFixture(): AgentLaunchConfig {
  return {
    image: 'img',
    env: { FOO: 'bar' },
    secrets: {},
    routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
    command: [],
    entrypoint: [],
    restart: false,
    sync_root: '/home/node',
    sync_exclude: [],
    sync_uid: 1000,
    sync_gid: 1000,
    registry_url: null,
    registry_auth: {},
    runtime_scopes: [],
  };
}

function routineFixture(overrides: Partial<Routine> = {}): Routine {
  return {
    id: 'routine-1',
    userId: 'user-1',
    agentId: ID_A,
    cron: '*/5 * * * *',
    prompt: 'say hi',
    enabled: true,
    name: 'greeter',
    runAt: null,
    sessionId: null,
    nextRunAt: '2026-09-10T00:05:00Z',
    createdAt: '2026-09-01T00:00:00Z',
    updatedAt: '2026-09-01T00:00:00Z',
    ...overrides,
  };
}

// ---------- mock seam ----------

/* eslint-disable @typescript-eslint/no-explicit-any */
type MockDeployments = Record<string, ReturnType<typeof vi.fn>>;

/**
 * MOCK DeploymentsAPI: every method the agents group can call, as a vi.fn,
 * then `as unknown as Deployments` at the ctx boundary.
 */
function createMockDeploymentsApi(
  roster: Agent[],
  overrides: Record<string, ReturnType<typeof vi.fn>> = {},
): MockDeployments {
  const byId = (id: string): Agent => roster.find((a) => a.id === id) ?? roster[0];
  const stateful = (id: string, state: string): Agent =>
    agentFixture({ ...Object.fromEntries(Object.entries(byId(id) as unknown as Record<string, unknown>)), state, id });
  const base: MockDeployments = {
    list: vi.fn(async () => roster),
    get: vi.fn(async (ref: string) => byId(ref)),
    waitRunning: vi.fn(async (id: string) => byId(id)),
    waitForState: vi.fn(async (id: string) => byId(id)),
    start: vi.fn(async (id: string) => stateful(id, 'STARTING')),
    storedLaunchConfig: vi.fn(async () => launchConfigFixture()),
    secret: vi.fn(async () => {
      throw new APIError(404, 'not found');
    }),
    setSecret: vi.fn(async () => ({})),
    stop: vi.fn(async (id: string) => stateful(id, 'STOPPING')),
    delete: vi.fn(async () => ({})),
    archive: vi.fn(async (id: string) => stateful(id, 'ARCHIVING')),
    restore: vi.fn(async (id: string) => stateful(id, 'RESTORING')),
    exec: vi.fn(async () => ({ exitCode: 0, stdout: 'hello\n', stderr: '' })),
    fileRead: vi.fn(async () => {
      throw new APIError(404, 'not found');
    }),
    cpTo: vi.fn(async () => ({})),
    cpFrom: vi.fn(async (_id: string, _remote: string, local: string) => local),
    subscribeLogs: vi.fn(async () => {}),
    shellConnect: vi.fn(async () => ({})),
    createScopedKey: vi.fn(async () => ({ id: 'key-1', agent_id: ID_A, key: SCOPED_KEY })),
    webSearch: vi.fn(async (query: string, options?: { count?: number }) => ({
      query: { q: query, count: options?.count ?? 5 },
      web: {
        results: [
          { title: 'HyperCLI', url: 'https://hypercli.com' },
          { title: 'HyperCLI Docs', url: 'https://docs.hypercli.com' },
        ],
      },
    })),
    getRoutes: vi.fn(async (id: string) => ({
      agentId: id,
      routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
      cors: null,
      routeStatuses: { openclaw: { dns_state: 'active' } },
    })),
    setRoute: vi.fn(async (id: string, name: string, route: unknown) => ({
      agentId: id,
      routes: { [name]: route },
      cors: null,
      routeStatuses: {},
    })),
    removeRoute: vi.fn(async (id: string) => ({ agentId: id, routes: {}, cors: null, routeStatuses: {} })),
    inferenceTargets: vi.fn(async (id: string) => ({
      agent_id: id,
      launch_epoch: 3,
      targets: [
        { name: 'coding', base_url: 'https://upstream.example', model: 'provider/m', has_key: true },
        { name: 'decision', base_url: 'https://decide.example', model: null, has_key: false },
      ],
    })),
    setInferenceTarget: vi.fn(async (id: string, slot: string, input: Record<string, unknown>) => ({
      agent_id: id,
      name: slot,
      present: true,
      key_present: input.key !== undefined && input.key !== null,
      launch_epoch: 3,
    })),
    removeInferenceTarget: vi.fn(async (id: string, slot: string) => ({
      agent_id: id,
      name: slot,
      present: false,
      key_present: false,
      launch_epoch: 3,
    })),
    create: vi.fn(async () => stateful('new-generic', 'STOPPED')),
    createAgent: vi.fn(async () => stateful('new-coding', 'STOPPED')),
    update: vi.fn(async (id: string) => byId(id)),
  };
  return { ...base, ...overrides };
}

interface FakeClientParts {
  deployments?: MockDeployments;
  routines?: Record<string, ReturnType<typeof vi.fn>>;
  agent?: Record<string, ReturnType<typeof vi.fn>>;
}

function fakeClient(parts: FakeClientParts = {}): HyperCLI {
  return {
    deployments: parts.deployments ?? createMockDeploymentsApi([agentFixture()]),
    routines: parts.routines ?? {
      list: vi.fn(async () => []),
      create: vi.fn(async () => routineFixture()),
      update: vi.fn(async () => routineFixture()),
      delete: vi.fn(async () => {}),
    },
    agent: parts.agent ?? {
      redeemGrantCode: vi.fn(async () => {
        throw new Error('redeemGrantCode not stubbed');
      }),
    },
  } as unknown as HyperCLI;
}

function makeCtx(
  client: HyperCLI,
  format: 'table' | 'json',
): { ctx: CommandContext; clientFactory: ReturnType<typeof vi.fn> } {
  const clientFactory = vi.fn(async () => client);
  return {
    ctx: { client: clientFactory, output: createOutput(format), format },
    clientFactory,
  };
}

function asDeployments(client: HyperCLI): MockDeployments {
  return client.deployments as unknown as MockDeployments;
}

const sessionId = '58387b0b-d4aa-43b3-875c-888750d43c57';

it('formats Unicode and custom reactions in the messages table without exposing receipts', async () => {
  const sessions = {
    getSession: vi.fn().mockResolvedValue({ participants: [] }),
    getMessages: vi.fn().mockResolvedValue({
      items: [{ ...reactionFixture.row, sessionId, meta: reactionFixture.event.meta }],
    }),
  };
  const { ctx } = makeCtx({ sessions } as unknown as HyperCLI, 'table');
  await agents.run(ctx, ['messages', sessionId]);
  expect(stdout()).toContain('👍: 2');
  expect(stdout()).toContain('Custom reaction teams:reaction:heart: ?');
  expect(stdout()).toContain('actors incomplete');
  expect(stdout()).not.toContain('private-native-receipt');
});

it('rejects removed --first-human flag on messages before constructing a client', async () => {
  vi.stubEnv('HYPER_SESSION_ID', sessionId);
  const { ctx, clientFactory } = makeCtx(fakeClient(), 'json');
  await expect(agents.run(ctx, ['messages', '--first-human'])).rejects.toThrow(UsageError);
  expect(clientFactory).not.toHaveBeenCalled();
});

it('reads the bound session by default and honors an explicit ID', async () => {
  const sessions = { getSession: vi.fn().mockResolvedValue({ participants: [] }), getMessages: vi.fn().mockResolvedValue({ items: [] }) };
  const { ctx } = makeCtx({ sessions } as unknown as HyperCLI, 'json');
  vi.stubEnv('HYPER_SESSION_ID', sessionId);
  await agents.run(ctx, ['messages']);
  await agents.run(ctx, ['messages', '--id', ID_A]);
  expect(sessions.getSession.mock.calls).toEqual([[sessionId], [ID_A]]);
  expect(sessions.getMessages.mock.calls.map(([id]) => id)).toEqual([sessionId, ID_A]);
});

it.each([[], ['bad'], ['--id', ''], [sessionId, '--id', ID_A], ['--id', sessionId, '--id', ID_A]])(
  'rejects invalid or conflicting session IDs before creating a client: %j', async (...args) => {
    vi.stubEnv('HYPER_SESSION_ID', 'invalid');
    const { ctx, clientFactory } = makeCtx(fakeClient(), 'json');
    await expect(agents.run(ctx, ['messages', ...args])).rejects.toBeInstanceOf(UsageError);
    expect(clientFactory).not.toHaveBeenCalled();
  },
);

it.each([
  { source: 'positional', args: [sessionId] },
  { source: 'uppercase flag', args: ['--id', sessionId.toUpperCase()] },
  { source: 'uppercase env', args: [] },
])('follows lowercase events for $source without refetching, preserving page and hiding receipts', async ({ args }) => {
  vi.stubEnv('HYPER_SESSION_ID', args.length ? ID_A : sessionId.toUpperCase());
  const event = { ...reactionFixture.event, session_id: sessionId };
  const getMessages = vi.fn().mockResolvedValue({ items: [{ ...reactionFixture.row, sessionId, messageId: 'message-1' }], hasMore: true, nextCursor: 'still-older' });
  const subscribe = vi.fn(async (handler, options) => {
    await options.onReady();
    await handler({ ...event, agent_id: 'foreign-agent' });
    await handler({ ...event, session_id: 'other-session' });
    await handler(event);
    await handler(event);
    const room = {type:'roomReaction',session_id:sessionId,message_id:'message-1',meta:{...event.meta,reactions:{},reactionUpdatedAt:'2026-10-17T13:00:00.000005Z'}};
    await handler({...room,session_id:'sibling'});
    await handler({...room,message_id:'foreign'});
    await handler(room);
    await options.onReady(); // An older reconnect read cannot roll back the operation.
  });
  const client = { sessions: { getSession: vi.fn().mockResolvedValue({ participants: [{ kind: 'agent', participantId: 'agent-1' }] }), getMessages }, deployments: { subscribe } } as unknown as HyperCLI;
  const { ctx } = makeCtx(client, 'json');
  await agents.run(ctx, ['messages', ...args, '--follow', '--cursor', 'older-page', '--limit', '25']);
  const snapshots = stdout().trim().split('\n').map(line => JSON.parse(line));
  expect(snapshots).toHaveLength(3);
  expect(snapshots[2].type).toBe("roomReaction");
  expect(snapshots[2].items[0].meta.reactions).toEqual({});
  expect(snapshots[1].type).toBe('addReaction');
  expect(snapshots[1].items[0].meta.reactions['unicode:👍'].count).toBe(2);
  expect(snapshots[1].items[0].meta.reactions['custom:teams:reaction:heart'].count).toBeNull();
  expect(snapshots[1].nextCursor).toBe('still-older');
  expect(stdout()).not.toContain('private-native-receipt');
  expect(getMessages).toHaveBeenCalledTimes(2); // initial + reconnect only
  expect(getMessages.mock.calls.every(call => call[0] === sessionId && call[1].cursor === 'older-page' && call[1].limit === 25)).toBe(true);
});

it('routes explicit Room history through the Room detail and page methods', async () => {
  const sessions = {
    getRoomSessionDetail: vi.fn().mockResolvedValue({ id: sessionId, participants: [] }),
    getRoomMessages: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const { ctx } = makeCtx({ sessions } as unknown as HyperCLI, 'json');
  await agents.run(ctx, ['messages', sessionId, '--room', '--cursor', 'older', '--limit', '7']);
  expect(sessions.getRoomSessionDetail).toHaveBeenCalledExactlyOnceWith(sessionId);
  expect(sessions.getRoomMessages).toHaveBeenCalledExactlyOnceWith(sessionId, { cursor: 'older', limit: 7 });
});

it.each(['initial', 'reconnect'])('keeps following after %s private history refusal', async phase => {
  const row = { ...reactionFixture.row, sessionId, messageId: 'message-1' };
  const valid = { items: [row] };
  // Legacy sessions can carry encrypted rows even without a private flag.
  const refused = { items: [row, { ...row, seq: 2, acp: { params: { update: { enc: JWT } } } }] };
  const getMessages = vi.fn();
  if (phase === 'reconnect') getMessages.mockResolvedValueOnce(valid);
  getMessages.mockResolvedValueOnce(refused).mockResolvedValueOnce(valid);
  const subscribe = vi.fn(async (handler, options) => {
    if (phase === 'reconnect') await options.onReady();
    const before = stdout();
    await options.onReady();
    expect(options.signal.aborted).toBe(false);
    expect(stderr()).toBe('error: Cannot read private session history\n');
    expect(stdout()).toBe(before);
    await handler({ ...reactionFixture.event, session_id: sessionId });
    expect(stdout()).toBe(before);
    await options.onReady();
    const recovered = stdout().slice(before.length);
    expect(JSON.parse(recovered).items[0].meta.reactions).toEqual({});
    if (phase === 'reconnect') expect(recovered).toBe(before);
    await handler({ ...reactionFixture.event, session_id: sessionId });
    expect(stdout()).toContain('"type":"addReaction"');
  });
  const sessions = { getSession: async () => ({ private: false, participants: [{ kind: 'agent', participantId: 'agent-1' }] }), getMessages };
  const { ctx } = makeCtx({ sessions, deployments: { subscribe } } as unknown as HyperCLI, 'json');
  await expect(agents.run(ctx, ['messages', sessionId, '--follow'])).resolves.toBe(0);
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(getMessages).toHaveBeenCalledTimes(phase === 'reconnect' ? 3 : 2);
});

it.each([new Error('read failed'), new CliError('ordinary CLI failure')])(
  'propagates unrelated follow read failures to the subscription: %s', async error => {
    const sessions = { getSession: async () => ({ participants: [] }), getMessages: vi.fn().mockRejectedValue(error) };
    const subscribe = vi.fn(async (_, options) => {
      await expect(options.onReady()).rejects.toBe(error);
      expect(options.signal.aborted).toBe(false);
    });
    const { ctx } = makeCtx({ sessions, deployments: { subscribe } } as unknown as HyperCLI, 'json');
    await expect(agents.run(ctx, ['messages', sessionId, '--follow'])).resolves.toBe(0);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(stdout() + stderr()).toBe('');
  },
);

async function runErr(ctx: CommandContext, args: string[]): Promise<unknown> {
  return agents.run(ctx, args).then(
    () => null,
    (e: unknown) => e,
  );
}

// ---------- ls ----------

describe('hyper agents ls', () => {
  it('prints the state/runtime/short-id table and total + per-state counts on stderr', async () => {
    const d = createMockDeploymentsApi([
      agentFixture({ id: ID_A, runtime: 'openclaw_acp', state: 'RUNNING' }),
      agentFixture({ id: ID_B, name: 'beta', displayName: 'beta', runtime: 'hermes_acp', state: 'STOPPED' }),
    ]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['ls']);

    const out = stdout();
    expect(out).toContain('ID');
    expect(out).toContain('NAME');
    expect(out).toContain('RUNTIME');
    expect(out).toContain('STATE');
    expect(out).toContain('alpha');
    expect(out).toContain('beta');
    expect(out).toContain(ID_A.slice(0, 12));
    expect(out).toContain('openclaw_acp');
    expect(out).toContain('hermes_acp');
    expect(out).toContain('RUNNING');
    expect(out).toContain('STOPPED');
    expect(stderr()).toContain('total 2');
    expect(stderr()).toContain('RUNNING 1');
    expect(stderr()).toContain('STOPPED 1');
    expect(out).not.toContain(JWT);
  });

  it('passes --state through to d.list', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['ls', '--state', 'RUNNING']);

    expect(d.list).toHaveBeenCalledWith({ state: 'RUNNING' });
  });

  it.each(dashboardCases)('--json emits redacted records with $consoleBase for product=$apiBase agents=$agentsBase', async ({ apiBase, agentsBase, consoleBase }) => {
    vi.stubEnv('HYPER_API_BASE', apiBase);
    vi.stubEnv('HYPER_AGENTS_API_BASE', agentsBase);
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');

    await agents.run(ctx, ['ls']);

    const payload = JSON.parse(stdout()) as Array<Record<string, unknown>>;
    expect(payload).toHaveLength(1);
    expect(payload[0].id).toBe(ID_A);
    expect(payload[0].dashboard).toBe(`${consoleBase}/agents/${ID_A}`);
    expect(stdout()).not.toContain(JWT);
  });
});

// ---------- status ----------

describe('hyper agents status', () => {
  it.each(dashboardCases)('shows $consoleBase, runtime, state, and plan for product=$apiBase agents=$agentsBase', async ({ apiBase, agentsBase, consoleBase }) => {
    vi.stubEnv('HYPER_API_BASE', apiBase);
    vi.stubEnv('HYPER_AGENTS_API_BASE', agentsBase);
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['status', ID_A]);

    const out = stdout();
    expect(out).toContain('dashboard');
    expect(out).toContain(`${consoleBase}/agents/${ID_A}`);
    expect(out).toContain('runtime');
    expect(out).toContain('openclaw_acp');
    expect(out).toContain('state');
    expect(out).toContain('RUNNING');
    expect(out).toContain('plan_id');
    expect(out).toContain('solo');
    expect(out).not.toContain(JWT);
  });

  it('resolves an unambiguous id prefix', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['status', 'aaaaa']);

    expect(d.get).toHaveBeenCalledWith(ID_A);
  });

  it('ambiguous prefix -> UsageError (exit 2) listing candidates', async () => {
    const d = createMockDeploymentsApi([
      agentFixture({ id: ID_A, displayName: 'one' }),
      agentFixture({ id: ID_A2, displayName: 'two' }),
    ]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['status', 'aa']);

    expect(err).toBeInstanceOf(UsageError);
    expect(exitCodeFor(err)).toBe(2);
    expect((err as Error).message).toContain('ambiguous agent reference');
    expect((err as Error).message).toContain(ID_A);
    expect((err as Error).message).toContain(ID_A2);
  });

  it('--verbose appends the redacted JSON record', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['status', ID_A, '--verbose']);

    const out = stdout();
    expect(out).toContain('"launch_epoch": 3');
    expect(out).not.toContain(JWT);
  });
});

// ---------- wait ----------

describe('hyper agents wait', () => {
  it('defaults to RUNNING via waitRunning with timeout/interval in ms', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['wait', ID_A]);

    expect(d.waitRunning).toHaveBeenCalledWith(ID_A, 300_000, 5_000);
    expect(stdout()).toContain(`${ID_A.slice(0, 12)} reached RUNNING`);
  });

  it('custom --state dispatches waitForState with failure states minus the target', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['wait', ID_A, '--state', 'ARCHIVED', '--timeout', '12', '--interval', '0.5']);

    expect(d.waitForState).toHaveBeenCalledWith(
      ID_A,
      ['ARCHIVED'],
      12_000,
      ['FAILED', 'DELETED', 'NO_NAMESPACE'],
      undefined,
      500,
    );
    expect(d.waitRunning).not.toHaveBeenCalled();
  });

  it('timeout is a CliError naming the state waited for and the current state', async () => {
    const d = createMockDeploymentsApi([agentFixture()], {
      waitRunning: vi.fn(async () => {
        throw new Error(`Timed out waiting for agent ${ID_A} to reach RUNNING (last=STOPPED)`);
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['wait', ID_A]);

    expect(err).toBeInstanceOf(CliError);
    expect(exitCodeFor(err)).toBe(1);
    expect((err as Error).message).toContain('RUNNING');
    expect((err as Error).message).toContain('STOPPED');
  });

  it('terminal failure state while waiting is a CliError', async () => {
    const d = createMockDeploymentsApi([agentFixture()], {
      waitForState: vi.fn(async () => {
        throw new Error('Agent entered FAILED while waiting for STOPPED');
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['wait', ID_A, '--state', 'STOPPED']);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('FAILED');
  });
});

describe('session import', () => {
  it('passes policy through create and update and rejects invalid values', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'generic', state: 'RUNNING' })]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    await agents.run(ctx, ['create', 'px', '--runtime', 'codex', '--session-import', 'hypercli']);
    expect(d.createAgent).toHaveBeenCalledWith('codex', expect.objectContaining({ sessionImport: 'hypercli' }));
    await agents.run(ctx, ['set', 'session-import', ID_A, 'none']);
    expect(d.update).toHaveBeenCalledWith(ID_A, { sessionImport: 'none' });
    expect(await runErr(ctx, ['set', 'session-import', ID_A, 'bad'])).toBeInstanceOf(UsageError);
    expect(await runErr(ctx, ['create', 'px', '--runtime', 'codex', '--session-import', 'bad'])).toBeInstanceOf(UsageError);
    expect(d.createAgent).toHaveBeenCalledTimes(1);
    expect(d.update).toHaveBeenCalledTimes(1);
  });
});

describe('hyper agents reset runtime', () => {
  it.each([false, true])('uses the stopped runtime and masks values (force=%s)', async (force) => {
    const agent = agentFixture({
      state: 'STOPPED', runtime: 'openclaw',
      launchConfig: { env: { KEY: JWT }, secrets: { HYPER_API_KEY: SCOPED_KEY } },
    });
    const d = createMockDeploymentsApi([agent], {
      resetRuntimeDefaults: vi.fn(async () => ({ agent, droppedLaunchKeys: [] })),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');
    await agents.run(ctx, ['reset', 'runtime', ID_A, '--yes', ...(force ? ['--force'] : [])]);
    expect(d.resetRuntimeDefaults).toHaveBeenCalledExactlyOnceWith(ID_A, {
      runtime: 'openclaw_acp', resetEnv: force,
    });
    expect(d.get).toHaveBeenCalledTimes(1);
    expect(d.storedLaunchConfig).not.toHaveBeenCalled();
    expect(JSON.parse(stdout())).toEqual({ id: ID_A, runtime: 'openclaw_acp', reset_env: force });
    expect(stdout() + stderr()).not.toContain(SCOPED_KEY);
    expect(stdout() + stderr()).not.toContain(JWT);
  });

  it('does not stop or reset a running agent even with --force', async () => {
    const d = createMockDeploymentsApi([agentFixture({ state: 'RUNNING' })], { resetRuntimeDefaults: vi.fn() });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    await expect(agents.run(ctx, ['reset', 'runtime', ID_A, '--force', '--yes'])).rejects.toThrow(/stopped/i);
    expect(d.stop).not.toHaveBeenCalled();
    expect(d.resetRuntimeDefaults).not.toHaveBeenCalled();
  });

  it('does not replay a rejected reset or print the response body', async () => {
    const d = createMockDeploymentsApi([agentFixture({ state: 'STOPPED', runtime: 'opencode' })], {
      resetRuntimeDefaults: vi.fn().mockRejectedValue(new APIError(422, SCOPED_KEY)),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');
    const error = await agents.run(ctx, ['reset', 'runtime', ID_A, '--yes']).catch(err => err);
    expect(error.message).toMatch(/422/);
    expect(error.message + stdout() + stderr()).not.toContain(SCOPED_KEY);
    expect(d.resetRuntimeDefaults).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('masks failed reference resolution (server error=%s)', async (serverError) => {
    const d = createMockDeploymentsApi([], { resetRuntimeDefaults: vi.fn() });
    if (serverError) d.list.mockRejectedValue(new APIError(422, JWT));
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');
    const error = await agents.run(ctx, ['reset', 'runtime', SCOPED_KEY, '--yes']).catch(err => err);
    expect(error).toBeInstanceOf(CliError);
    expect(error.message + stdout() + stderr()).not.toContain(SCOPED_KEY);
    expect(error.message + stdout() + stderr()).not.toContain(JWT);
    expect(d.resetRuntimeDefaults).not.toHaveBeenCalled();
  });

  it('rejects a receipt for a different runtime', async () => {
    const d = createMockDeploymentsApi([agentFixture({ state: 'STOPPED', runtime: 'opencode' })], {
      resetRuntimeDefaults: vi.fn(async () => ({ agent: agentFixture({ runtime: 'codex' }) })),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');
    await expect(agents.run(ctx, ['reset', 'runtime', ID_A, '--yes'])).rejects.toThrow(/not confirmed/);
    expect(stdout()).toBe('');
  });
});

// ---------- set runtime ----------

describe('hyper agents set runtime', () => {
  it('PATCHes the runtime label and reports the launch-image reset', async () => {
    const updated = agentFixture({
      runtime: 'openclaw_acp', state: 'STOPPED', launchConfig: { image: 'ghcr.io/hypercli/hypercli-openclaw:dev' },
    });
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'generic', state: 'STOPPED' })], {
      update: vi.fn(async () => updated),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['set', 'runtime', ID_A, 'openclaw']);

    expect(d.update).toHaveBeenCalledWith(ID_A, { runtime: 'openclaw_acp' });
    expect(stdout()).toContain('launch image reset to the openclaw_acp default');
  });

  it.each([
    ['unchanged runtime', 'codex', { image: 'example.test/team/custom:pin' }],
    ['process executor', 'opencode', { executor: 'process', image: null }],
    ['missing launch details', 'opencode', null],
  ] as const)('omits the reset note for %s', async (_case, runtime, launchConfig) => {
    const current = agentFixture({ state: 'STOPPED', runtime, launchConfig });
    const updated = agentFixture({ state: 'STOPPED', runtime: 'codex', launchConfig });
    const d = createMockDeploymentsApi([current], { update: vi.fn(async () => updated) });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['set', 'runtime', ID_A, 'codex']);

    expect(d.update).toHaveBeenCalledExactlyOnceWith(ID_A, { runtime: 'codex' });
    expect(stdout()).toContain('runtime=codex');
    expect(stdout()).not.toContain('launch image reset');
  });

  it.each(['openclaw_acp', 'hermes_acp'])('accepts the *_acp runtime name %s as a set target', async (runtime) => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'generic', state: 'STOPPED' })]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['set', 'runtime', ID_A, runtime]);

    expect(d.update).toHaveBeenCalledWith(ID_A, { runtime });
  });

  it('--reset-image is rejected: the flag was removed (the backend auto-resets)', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'generic', state: 'STOPPED' })]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['set', 'runtime', ID_A, 'openclaw', '--reset-image']);

    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain('--reset-image');
    expect(d.update).not.toHaveBeenCalled();
  });

  it('omits the reset note for generic (no platform default image)', async () => {
    const updated = agentFixture({ runtime: 'generic', state: 'STOPPED', launchConfig: { image: 'img' } });
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'openclaw_acp', state: 'STOPPED' })], {
      update: vi.fn(async () => updated),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['set', 'runtime', ID_A, 'generic']);

    expect(stdout()).not.toContain('launch image reset');
  });

  it('refuses a running agent client-side without calling update', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'generic', state: 'RUNNING' })]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['set', 'runtime', ID_A, 'openclaw_acp']);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('cannot change the runtime of a running agent');
    expect((err as Error).message).toContain(`hyper agents stop ${ID_A.slice(0, 12)}`);
    expect((err as Error).message).toContain(`hyper agents set runtime ${ID_A.slice(0, 12)} openclaw_acp`);
    expect((err as Error).message).not.toContain('--reset-image');
    expect((err as Error).message).toContain(`hyper agents start ${ID_A.slice(0, 12)}`);
    expect(d.update).not.toHaveBeenCalled();
  });

  it('a 409 running-agent failure re-throws the stop/set/start sequence', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'generic', state: 'STOPPED' })], {
      update: vi.fn(async () => {
        throw new APIError(409, 'Cannot change the runtime of a running agent. Stop it first.');
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['set', 'runtime', ID_A, 'openclaw_acp']);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('409');
    expect((err as Error).message).toContain(`hyper agents stop ${ID_A.slice(0, 12)}`);
    expect((err as Error).message).toContain(`hyper agents set runtime ${ID_A.slice(0, 12)} openclaw_acp`);
    expect((err as Error).message).not.toContain('--reset-image');
    expect((err as Error).message).toContain(`hyper agents start ${ID_A.slice(0, 12)}`);
  });

  it('rejects an unknown runtime before touching the API', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['set', 'runtime', ID_A, 'not-a-runtime']);

    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain('not-a-runtime');
    expect(d.update).not.toHaveBeenCalled();
  });

  it('rejects missing positionals', async () => {
    const { ctx } = makeCtx(fakeClient(), 'table');

    const err = await runErr(ctx, ['set', 'runtime', ID_A]);

    expect(err).toBeInstanceOf(UsageError);
  });

  it('rejects unknown set fields', async () => {
    const { ctx } = makeCtx(fakeClient(), 'table');

    const err = await runErr(ctx, ['set', 'size', ID_A, 'large']);

    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain('size');
  });
});

// ---------- create ----------

describe('hyper agents create', () => {
  it('passes --cwd verbatim on Runner create and rejects it for hosted create', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    await agents.run(ctx, ['create', 'cx', '--runtime', 'codex', '--runner-id', ID_A,
      '--executor', 'process', '--cwd', '/remote/project with spaces']);
    expect(d.createAgent).toHaveBeenCalledWith('codex', expect.objectContaining({
      cwd: '/remote/project with spaces', runner: { runnerId: ID_A }, executor: 'process',
    }));
    expect(await runErr(ctx, ['create', 'hosted', '--runtime', 'codex', '--cwd', '/remote'])).toBeInstanceOf(UsageError);
  });

  it('requires explicit agent custody for private Docker creation', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    const args = ['create', 'px', '--runtime', 'codex', '--runner-id', ID_A, '--executor', 'docker'];
    await agents.run(ctx, [...args, '--private', '--kind', 'agent']);
    expect(d.createAgent).toHaveBeenCalledWith('codex', expect.objectContaining({ private: true, kind: 'agent' }));
    expect(await runErr(ctx, [...args, '--private'])).toBeInstanceOf(UsageError);
    expect(await runErr(ctx, [...args, '--kind', 'agent'])).toBeInstanceOf(UsageError);
    expect(d.createAgent).toHaveBeenCalledTimes(1);
  });

  it('--private rides the creation-only marker and omission sends none', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    await agents.run(ctx, ['create', 'px', '--runtime', 'codex', '--private']);
    expect(d.createAgent).toHaveBeenCalledWith('codex', expect.objectContaining({ private: true }));
    await agents.run(ctx, ['create', 'qx', '--runtime', 'codex']);
    const second = (d.createAgent as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(second.private).toBeUndefined();
  });
  it('--dry-run prints the resolved payload JSON and performs zero SDK calls', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const client = fakeClient({ deployments: d });
    const { ctx, clientFactory } = makeCtx(client, 'json');

    await agents.run(ctx, [
      'create', 'demo', '--runtime', 'openclaw', '--dry-run', '--param', 'FOO=bar',
    ]);

    const payload = JSON.parse(stdout()) as Record<string, any>;
    expect(payload.runtime).toBe('openclaw');
    expect(payload.method).toBe('createAgent');
    expect(payload.options).toMatchObject({ name: 'demo', dryRun: true, env: { FOO: 'bar' } });
    expect(clientFactory).not.toHaveBeenCalled();
    for (const fn of Object.values(d)) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('unknown runtime -> UsageError listing the 8 runtimes', async () => {
    const { ctx } = makeCtx(fakeClient(), 'table');

    const err = await runErr(ctx, ['create', 'demo', '--runtime', 'nope']);

    expect(err).toBeInstanceOf(UsageError);
    expect(exitCodeFor(err)).toBe(2);
    for (const runtime of ['openclaw', 'hermes', 'goose', 'opencode', 'codex', 'claude-code', 'kimi-code', 'pi', 'buzz']) {
      expect((err as Error).message).toContain(runtime);
    }
  });

  it('dispatches per runtime through createAgent: hermes -> hermes_acp, buzz -> buzz-agent', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['create', 'h1', '--runtime', 'hermes', '--model', 'm-x']);
    expect(d.createAgent).toHaveBeenCalledWith(
      'hermes_acp',
      expect.objectContaining({ name: 'h1', dryRun: false, config: { model: 'm-x' } }),
    );

    await agents.run(ctx, ['create', 'b1', '--runtime', 'buzz']);
    expect(d.createAgent).toHaveBeenCalledWith(
      'buzz-agent',
      expect.objectContaining({ name: 'b1', dryRun: false }),
    );
  });

  it('dispatches the coding runtimes through the single createAgent entry', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['create', 'cx', '--runtime', 'codex']);
    expect(d.createAgent).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({ name: 'cx', dryRun: false }),
    );

    await agents.run(ctx, ['create', 'cc', '--runtime', 'claude-code']);
    expect(d.createAgent).toHaveBeenCalledWith(
      'claude-code',
      expect.objectContaining({ name: 'cc', dryRun: false }),
    );

    await agents.run(ctx, ['create', 'kc', '--runtime', 'kimi-code']);
    expect(d.createAgent).toHaveBeenCalledWith(
      'kimi-code',
      expect.objectContaining({ name: 'kc', dryRun: false }),
    );
  });

  it('--model on openclaw is a usage error (no silent drop of the config bag)', async () => {
    const { ctx } = makeCtx(fakeClient(), 'table');

    const err = await runErr(ctx, ['create', 'demo', '--runtime', 'openclaw', '--model', 'm']);

    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain('--model');
  });

  it('--runtime generic dispatches createAgent with the launch-contract flags', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, [
      'create', 'g1', '--runtime', 'generic', '--size', 'small',
      '--image', 'python:3.12-alpine',
      '--sh', 'exec sleep 3600',
      '--secret', 'EXAMPLE_SECRET=abc',
      '--sync-root', '/state',
      '--sync-exclude', 'cache/**',
      '--registry-url', 'registry.example/org',
      '--registry-username', 'u1', '--registry-password', 'p1',
      '--no-restart',
    ]);

    expect(d.createAgent).toHaveBeenCalledWith(
      'generic',
      expect.objectContaining({
        name: 'g1',
        size: 'small',
        image: 'python:3.12-alpine',
        command: ['sh', '-c', 'exec sleep 3600'],
        secrets: { EXAMPLE_SECRET: 'abc' },
        syncRoot: '/state',
        syncExclude: ['cache/**'],
        registryUrl: 'registry.example/org',
        registryAuth: { username: 'u1', password: 'p1' },
        restart: false,
        dryRun: false,
      }),
    );
    expect(d.create).not.toHaveBeenCalled();
    expect(d.createAgent).toHaveBeenCalledTimes(1);
  });

  it('the command argv after -- passes through verbatim (no shell join)', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, [
      'create', 'g2', '--runtime', 'generic',
      '--', 'sh', '-c', 'echo hi && exec sleep 9',
    ]);

    expect(d.createAgent).toHaveBeenCalledWith(
      'generic',
      expect.objectContaining({ command: ['sh', '-c', 'echo hi && exec sleep 9'] }),
    );
  });

  it('launch flags pass through to openclaw create unchanged', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, [
      'create', 'oc1', '--runtime', 'openclaw',
      '--image', 'registry.example/org/hypercli-openclaw:sha',
      '--secret', 'EXAMPLE_SECRET=deadbeef',
      '--env', 'HOME=/home/node',
      '--sync-include', '.openclaw/workspace',
    ]);

    expect(d.createAgent).toHaveBeenCalledWith(
      'openclaw_acp',
      expect.objectContaining({
        name: 'oc1',
        image: 'registry.example/org/hypercli-openclaw:sha',
        secrets: { EXAMPLE_SECRET: 'deadbeef' },
        env: { HOME: '/home/node' },
        syncInclude: ['.openclaw/workspace'],
        dryRun: false,
      }),
    );
    expect(d.create).not.toHaveBeenCalled();
  });

  it('--restart set reaffirms the policy; conflicts with --no-restart', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['create', 'g3', '--runtime', 'generic', '--restart']);
    expect(d.createAgent).toHaveBeenCalledWith('generic', expect.objectContaining({ restart: true }));

    const err = await runErr(ctx, ['create', 'g4', '--runtime', 'generic', '--restart', '--no-restart']);
    expect(err).toBeInstanceOf(UsageError);
  });

  it('mutually exclusive launch flags fail before touching the API', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const cases: string[][] = [
      ['--sh', 'sleep 1', '--', 'sh', '-c', 'sleep 1'],
      ['--sync-include', 'a', '--sync-exclude', 'b/**'],
      ['--registry-username', 'u-only'],
      ['--registry-password', 'p-only'],
    ];
    for (const extra of cases) {
      const err = await runErr(ctx, ['create', 'gx', '--runtime', 'generic', ...extra]);
      expect(err).toBeInstanceOf(UsageError);
      expect(exitCodeFor(err)).toBe(2);
    }
    expect(d.createAgent).not.toHaveBeenCalled();
  });

  it('a command argv on coding runtimes is refused client-side', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['create', 'cx', '--runtime', 'codex', '--', 'sh', '-c', 'sleep 1']);

    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain('owns its boot command');
    expect(d.createAgent).not.toHaveBeenCalled();
  });

  it('--dry-run masks secret values and the registry password', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');

    await agents.run(ctx, [
      'create', 'g5', '--runtime', 'generic', '--dry-run',
      '--secret', 'TOKEN=supersecret',
      '--registry-username', 'u', '--registry-password', 'passphrase',
    ]);

    const out = stdout();
    const payload = JSON.parse(out) as Record<string, any>;
    expect(payload.method).toBe('createAgent');
    expect(payload.options.secrets).toEqual({ TOKEN: '****' });
    expect(payload.options.registryAuth).toEqual({ username: 'u', password: '****' });
    expect(out).not.toContain('supersecret');
    expect(out).not.toContain('passphrase');
    expect(d.create).not.toHaveBeenCalled();
  });
});

// ---------- start — runtime dispatch ----------

describe('hyper agents start', () => {
  it.each(['openclaw', 'hermes-agent', 'goose'])('%s: bodyless start, no secret ceremony', async (runtime) => {
    const d = createMockDeploymentsApi([agentFixture({ runtime })]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['start', ID_A]);

    expect(d.secret).not.toHaveBeenCalled();
    expect(d.setSecret).not.toHaveBeenCalled();
    expect(d.start).toHaveBeenCalledWith(ID_A);
    expect(d.storedLaunchConfig).not.toHaveBeenCalled();
  });

  it('a structured AGENT_SLOT_EXHAUSTED 429 prints the actionable message, never the inventory dump', async () => {
    const message = 'All 3 large agent slots are in use. Stop or archive an agent, or pick a different tier.';
    const body = JSON.stringify({
      detail: message,
      error: {
        code: 'AGENT_SLOT_EXHAUSTED',
        message,
        tier: 'large',
        requested: { tier: 'large', free: 0, total: 3, used: 3 },
        inventory: [
          { tier: 'large', free: 0, total: 3, used: 3 },
          { tier: 'medium', free: 0, total: 0, used: 0 },
        ],
      },
    });
    const d = createMockDeploymentsApi([agentFixture({ state: 'STOPPED' })], {
      start: vi.fn(async () => {
        throw new APIError(429, 'wrapped detail', 'POST', 'https://api.hypercli.com/agents/deployments/x/start', body);
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['start', ID_A]);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('HTTP 429');
    expect((err as Error).message).toContain(message);
    expect((err as Error).message).not.toContain('wrapped detail');
    expect((err as Error).message).not.toContain('entitlement');
    expect((err as Error).message).not.toContain('inventory');
  });

  it('a legacy sentence-dump 429 without a structured body still renders its detail', async () => {
    const d = createMockDeploymentsApi([agentFixture({ state: 'STOPPED' })], {
      start: vi.fn(async () => {
        throw new APIError(429, 'No available large entitlement slots', 'POST', undefined, '{not json');
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['start', ID_A]);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('HTTP 429: No available large entitlement slots');
  });
});

// ---------- stop / delete ----------

describe('hyper agents stop/delete', () => {
  it('stop --yes proceeds and reports the transitional state', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['stop', ID_A, '--yes']);

    expect(d.stop).toHaveBeenCalledWith(ID_A);
    expect(stdout()).toContain('stopping');
    expect(stdout()).toContain('STOPPING');
  });

  it('delete --yes prints the deleted id', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['delete', ID_A, '--yes']);

    expect(d.delete).toHaveBeenCalledWith(ID_A);
    expect(stdout()).toContain(`deleted ${ID_A.slice(0, 12)}`);
  });

  it('delete --json + --yes emits { deleted: <full id> }', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');

    await agents.run(ctx, ['delete', ID_A, '--yes', '--json']);

    const payload = JSON.parse(stdout()) as Record<string, unknown>;
    expect(payload.deleted).toBe(ID_A);
    expect(d.delete).toHaveBeenCalledWith(ID_A);
  });
});

// ---------- exec ----------

describe('hyper agents exec', () => {
  // Deterministic default: the suite runs with a non-TTY stdin; stub the
  // collector to TTY behavior (no stdin attachment) unless a test overrides it.
  const ttyNoStdin = async () => undefined;
  beforeEach(() => {
    agents.execStdin.collect = ttyNoStdin;
  });
  afterEach(() => {
    agents.execStdin.collect = ttyNoStdin;
  });

  it('forwards the argv after --, prints stdout/stderr, propagates the exit code', async () => {
    const d = createMockDeploymentsApi([agentFixture()], {
      exec: vi.fn(async () => ({ exitCode: 3, stdout: 'hi there\n', stderr: 'uh oh\n' })),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const code = await agents.run(ctx, ['exec', ID_A, '--', 'echo', 'hi', '-n']);

    expect(code).toBe(3);
    expect(d.exec).toHaveBeenCalledWith(ID_A, ['echo', 'hi', '-n'], { timeout: 30 });
    expect(stdout()).toContain('hi there');
    expect(stderr()).toContain('uh oh');
  });

  it('forwards piped stdin bytes into the pod', async () => {
    const d = createMockDeploymentsApi([agentFixture()], {
      exec: vi.fn(async () => ({ exitCode: 0, stdout: '5\n', stderr: '' })),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    agents.execStdin.collect = async () => new TextEncoder().encode('hello');

    const code = await agents.run(ctx, ['exec', ID_A, '--', 'sh', '-c', 'cat | wc -c']);

    expect(code).toBe(0);
    const [, argv, options] = d.exec.mock.calls[0];
    expect(argv).toEqual(['sh', '-c', 'cat | wc -c']);
    expect(options.timeout).toBe(30);
    expect(options.stdin).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(options.stdin as Uint8Array).toString('utf8')).toBe('hello');
    expect(stdout()).toContain('5');
  });

  it('no command -> UsageError', async () => {
    const { ctx } = makeCtx(fakeClient(), 'table');

    const err = await runErr(ctx, ['exec', ID_A]);

    expect(err).toBeInstanceOf(UsageError);
    expect(exitCodeFor(err)).toBe(2);
  });
});

// ---------- cp ----------

describe('hyper agents cp', () => {
  it('rejects both-remote (and both-local) as UsageError', async () => {
    const { ctx } = makeCtx(fakeClient(), 'table');

    const bothRemote = await runErr(ctx, ['cp', 'aa:/x', 'bb:/y']);
    expect(bothRemote).toBeInstanceOf(UsageError);
    expect(exitCodeFor(bothRemote)).toBe(2);

    const bothLocal = await runErr(ctx, ['cp', './a', './b']);
    expect(bothLocal).toBeInstanceOf(UsageError);
  });

  it('upload: resolves the remote side and cpTo\'s the agent a sync-root-relative path', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['cp', 'local.txt', 'aa:remote.txt']);

    expect(d.cpTo).toHaveBeenCalledWith(ID_A, 'local.txt', 'remote.txt');
    expect(stdout()).toContain('copied local.txt');
  });

  it('download: cpFrom writes the returned path', async () => {
    const d = createMockDeploymentsApi([agentFixture()], {
      cpFrom: vi.fn(async () => 'out.txt'),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['cp', 'aa:remote.txt', 'out.txt']);

    expect(d.cpFrom).toHaveBeenCalledWith(ID_A, 'remote.txt', 'out.txt');
    expect(stdout()).toContain('copied');
    expect(stdout()).toContain('out.txt');
  });

  it('treats Windows drive-letter paths as local', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['cp', 'C:\\temp\\f.txt', 'aa:remote/f.txt']);

    expect(d.cpTo).toHaveBeenCalledWith(ID_A, 'C:\\temp\\f.txt', 'remote/f.txt');
  });

  it('upload to a pod-side absolute path rides exec: mkdir, chunked base64, chmod', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-cp-'));
    const local = join(tmp, 'credentials.json');
    const body = Buffer.from('{"token":"abc123"}\n');
    writeFileSync(local, body);
    chmodSync(local, 0o640);
    const execCalls: string[][] = [];
    const d = createMockDeploymentsApi([agentFixture()], {
      exec: vi.fn(async (_id: string, argv: string[]) => {
        execCalls.push(argv);
        return { exitCode: 0, stdout: '', stderr: '' };
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    try {
      // Windows chmod controls writability only, so the file may report a different mode.
      const expectedMode = process.platform === 'win32' ? (statSync(local).mode & 0o777).toString(8) : '640';
      await agents.run(ctx, ['cp', local, `aa:/home/node/.claude/.credentials.json`]);

      expect(d.cpTo).not.toHaveBeenCalled();
      expect(execCalls[0]).toEqual(['mkdir', '-p', '/home/node/.claude']);
      const writer = execCalls[1];
      expect(writer[0]).toBe('sh');
      expect(writer[1]).toBe('-c');
      expect(writer[2]).toContain(`printf %s '${body.toString('base64')}'`);
      expect(writer[2]).toContain(`base64 -d > '/home/node/.claude/.credentials.json'`);
      expect(execCalls[2]).toEqual(['chmod', expectedMode, '/home/node/.claude/.credentials.json']);
      expect(stdout()).toContain('copied');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('upload to ~ requires an explicit remote path without guessing home', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-cp-'));
    const local = join(tmp, 'f.txt');
    writeFileSync(local, 'hi');
    const execCalls: string[][] = [];
    const d = createMockDeploymentsApi([agentFixture()], {
      exec: vi.fn(async (_id: string, argv: string[]) => {
        execCalls.push(argv);
        return { exitCode: 0, stdout: '', stderr: '' };
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    try {
      const error = await runErr(ctx, ['cp', local, 'aa:~/.claude/x.json']);

      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toContain('absolute remote path');
      expect(d.cpTo).not.toHaveBeenCalled();
      expect(execCalls).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a failed exec upload is a CliError naming the exit code and stderr', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-cp-'));
    const local = join(tmp, 'f.txt');
    writeFileSync(local, 'hi');
    const d = createMockDeploymentsApi([agentFixture()], {
      exec: vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'mkdir: cannot create directory' })),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    try {
      const err = await runErr(ctx, ['cp', local, 'aa:/abs/f.txt']);

      expect(err).toBeInstanceOf(CliError);
      expect((err as Error).message).toContain('exit 1');
      expect((err as Error).message).toContain('mkdir: cannot create directory');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('download of a pod-side absolute path rides exec base64 and round-trips bytes', async () => {
    const payload = Buffer.from([0, 1, 2, 250, 251, 252, 65, 66, 10]);
    const d = createMockDeploymentsApi([agentFixture()], {
      exec: vi.fn(async (_id: string, argv: string[]) => {
        expect(argv).toEqual(['sh', '-c', `base64 < '/home/node/.claude/.credentials.json'`]);
        return { exitCode: 0, stdout: `${payload.toString('base64')}\n`, stderr: '' };
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-cp-'));
    const dest = join(tmp, 'out', 'credentials.json');
    try {
      await agents.run(ctx, ['cp', 'aa:/home/node/.claude/.credentials.json', dest]);

      expect(d.cpFrom).not.toHaveBeenCalled();
      expect(readFileSync(dest)).toEqual(payload);
      expect(stdout()).toContain('copied');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a failed exec download is a CliError and writes no local file', async () => {
    const d = createMockDeploymentsApi([agentFixture()], {
      exec: vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'base64: /abs/x: No such file or directory' })),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-cp-'));
    const dest = join(tmp, 'x');
    try {
      const err = await runErr(ctx, ['cp', 'aa:/abs/x', dest]);

      expect(err).toBeInstanceOf(CliError);
      expect((err as Error).message).toContain('No such file or directory');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('PROCESS absolute downloads use Files and preserve relative local # filenames', async () => {
    const payload = Buffer.from('%PDF-1.7\nuser report\n');
    const fileReadBytes = vi.fn(async () => payload);
    const d = createMockDeploymentsApi([agentFixture({ launchConfig: { executor: 'process' } })], { fileReadBytes });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    const tmp = mkdtempSync('.hyper-cp-');
    const dest = join(tmp, 'out', 'report#1.pdf');
    try {
      await agents.run(ctx, ['cp', 'aa:/home/user/dev/report.pdf', dest]);
      expect(fileReadBytes).toHaveBeenCalledWith(ID_A, '/home/user/dev/report.pdf');
      expect(d.exec).not.toHaveBeenCalled();
      expect(d.cpFrom).not.toHaveBeenCalled();
      expect(readFileSync(dest)).toEqual(payload);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not fall back to exec when PROCESS Files refuses a read', async () => {
    const fileReadBytes = vi.fn(async () => { throw new APIError(403, 'read denied'); });
    const d = createMockDeploymentsApi([agentFixture({ launchConfig: { executor: 'process' } })], { fileReadBytes });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-cp-'));
    const dest = join(tmp, 'report.pdf');
    try {
      const error = await runErr(ctx, ['cp', 'aa:/home/user/report.pdf', dest]);
      expect(error).toBeInstanceOf(Error);
      expect(d.exec).not.toHaveBeenCalled();
      expect(() => readFileSync(dest)).toThrow();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(['~', '~/report.pdf', '~other/report.pdf'])('rejects unresolved remote home %s before transfer', async (path) => {
    const d = createMockDeploymentsApi([agentFixture({ launchConfig: { executor: 'process' } })]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');
    expect(await runErr(ctx, ['cp', `aa:${path}`, 'unused.pdf'])).toBeInstanceOf(UsageError);
    expect(d.exec).not.toHaveBeenCalled();
    expect(d.cpFrom).not.toHaveBeenCalled();
  });
});

// ---------- logs ----------

describe('hyper agents logs', () => {
  it('one-shot: subscribeLogs with follow:false, prints collected lines', async () => {
    const d = createMockDeploymentsApi([agentFixture()], {
      subscribeLogs: vi.fn(async (_id: string, handler: (line: string) => void) => {
        handler('line one');
        handler('line two');
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const code = await agents.run(ctx, ['logs', ID_A]);

    expect(code).toBe(0);
    expect(d.subscribeLogs).toHaveBeenCalledWith(
      ID_A,
      expect.any(Function),
      expect.objectContaining({ follow: false, tailLines: 100 }),
    );
    expect(stdout()).toContain('line one');
    expect(stdout()).toContain('line two');
  });

  it('-f: subscribeLogs with follow:true, a signal, and streamed lines', async () => {
    let seenSignal: AbortSignal | undefined;
    const d = createMockDeploymentsApi([agentFixture()], {
      subscribeLogs: vi.fn(async (_id: string, handler: (line: string) => void, options: { signal?: AbortSignal }) => {
        seenSignal = options.signal;
        handler('live line');
      }),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const code = await agents.run(ctx, ['logs', ID_A, '-f', '-n', '5']);

    expect(code).toBe(0);
    expect(d.subscribeLogs).toHaveBeenCalledWith(
      ID_A,
      expect.any(Function),
      expect.objectContaining({ follow: true, tailLines: 5 }),
    );
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(stdout()).toContain('live line');
  });
});

// ---------- activate ----------

describe('hyper agents activate', () => {
  const redemption = {
    grant: {
      id: 'grant-1',
      userId: 'user-1',
      entitlementId: 'ent-1',
      type: 'code',
      planId: 'solo',
      duration: 2_592_000,
      code: 'PROMO-123',
      tags: ['promo'],
      meta: null,
      appliedAt: new Date('2026-09-01T00:00:00Z'),
      createdAt: new Date('2026-09-01T00:00:00Z'),
      updatedAt: null,
    },
    entitlement: {
      id: 'ent-1',
      userId: 'user-1',
      subscriptionId: null,
      planId: 'solo',
      planName: 'Solo',
      provider: 'activation_code',
      status: 'ACTIVE',
      startsAt: new Date('2026-09-01T00:00:00Z'),
      expiresAt: new Date('2026-10-01T00:00:00Z'),
      updatedAt: null,
      tpmLimit: 1000,
      rpmLimit: 60,
      tpdLimit: 10000,
      agentTier: null,
      features: {},
      tags: ['promo'],
      meta: null,
      slotGrants: null,
      activeAgentCount: 0,
      activeAgentIds: [],
      agentSlots: [],
    },
  };

  it('redeems the grant code and prints the entitlement summary', async () => {
    const redeem = vi.fn(async () => redemption);
    const { ctx } = makeCtx(fakeClient({ agent: { redeemGrantCode: redeem } }), 'table');

    await agents.run(ctx, ['activate', 'PROMO-123']);

    expect(redeem).toHaveBeenCalledWith('PROMO-123', { extendExisting: false });
    const out = stdout();
    expect(out).toContain('Code activated');
    expect(out).toContain('PROMO-123');
    expect(out).toContain('Solo');
    expect(out).toContain('solo');
    expect(out).toContain('2026-10-01');
  });
});

// ---------- routines ----------

describe('hyper agents routines', () => {
  it('list prints name, schedule summary, enabled, id', async () => {
    const routines = {
      list: vi.fn(async () => [routineFixture(), routineFixture({ id: 'routine-2', cron: null, runAt: '2026-12-01T00:00:00Z', enabled: false })]),
    };
    const { ctx } = makeCtx(fakeClient({ routines }), 'table');

    await agents.run(ctx, ['routines', 'list']);

    const out = stdout();
    expect(out).toContain('NAME');
    expect(out).toContain('SCHEDULE');
    expect(out).toContain('ENABLED');
    expect(out).toContain('greeter');
    expect(out).toContain('cron: */5 * * * *');
    expect(out).toContain('once: 2026-12-01T00:00:00Z');
    expect(out).toContain('routine-1');
    expect(out).toContain('routine-2');
  });

  it('create requires --prompt and exactly one of --cron/--run-at', async () => {
    const { ctx } = makeCtx(fakeClient(), 'table');

    expect(await runErr(ctx, ['routines', 'create', '--cron', '* * * * *'])).toBeInstanceOf(UsageError);
    expect(
      await runErr(ctx, [
        'routines', 'create', '--cron', '* * * * *', '--run-at', '2026-12-01T00:00:00Z', '--prompt', 'x',
      ]),
    ).toBeInstanceOf(UsageError);
    expect(
      await runErr(ctx, ['routines', 'create', '--prompt', 'x']),
    ).toBeInstanceOf(UsageError);
  });

  it('create maps flags to the SDK body (agentId omitted unless --agent)', async () => {
    const create = vi.fn(async () => routineFixture());
    const { ctx } = makeCtx(fakeClient({ routines: { list: vi.fn(), create, update: vi.fn(), delete: vi.fn() } }), 'table');

    await agents.run(ctx, [
      'routines', 'create', '--cron', '0 9 * * *', '--prompt', 'standup', '--name', 'daily',
    ]);

    expect(create).toHaveBeenCalledWith({
      prompt: 'standup',
      cron: '0 9 * * *',
      name: 'daily',
      enabled: true,
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('agentId');
    expect(stdout()).toContain('created');
  });

  it('create --session binds the routine to an existing session', async () => {
    const create = vi.fn(async () => routineFixture({ sessionId: 'session-abc' }));
    const { ctx } = makeCtx(fakeClient({ routines: { list: vi.fn(), create, update: vi.fn(), delete: vi.fn() } }), 'table');

    await agents.run(ctx, [
      'routines', 'create', '--cron', '0 9 * * *', '--prompt', 'standup', '--session', 'session-abc',
    ]);

    expect(create).toHaveBeenCalledWith({
      prompt: 'standup',
      cron: '0 9 * * *',
      sessionId: 'session-abc',
      enabled: true,
    });
  });

  it('create without --session omits sessionId from the body', async () => {
    const create = vi.fn(async () => routineFixture());
    const { ctx } = makeCtx(fakeClient({ routines: { list: vi.fn(), create, update: vi.fn(), delete: vi.fn() } }), 'table');

    await agents.run(ctx, ['routines', 'create', '--cron', '0 9 * * *', '--prompt', 'standup']);

    expect(create.mock.calls[0][0]).not.toHaveProperty('sessionId');
  });

  it('hidden update --session binds; --session "" and --session null clear', async () => {
    const update = vi.fn(async () => routineFixture({ sessionId: 'session-abc' }));
    const { ctx } = makeCtx(fakeClient({ routines: { list: vi.fn(), create: vi.fn(), update, delete: vi.fn() } }), 'table');

    await agents.run(ctx, ['routines', 'update', 'routine-1', '--session', 'session-abc']);
    expect(update).toHaveBeenCalledWith('routine-1', { sessionId: 'session-abc' });

    await agents.run(ctx, ['routines', 'update', 'routine-1', '--session', '']);
    expect(update).toHaveBeenCalledWith('routine-1', { sessionId: '' });

    await agents.run(ctx, ['routines', 'update', 'routine-1', '--session', 'null']);
    expect(update).toHaveBeenCalledWith('routine-1', { sessionId: '' });
  });

  it('delete --yes removes the routine and prints the id', async () => {
    const del = vi.fn(async () => {});
    const { ctx } = makeCtx(fakeClient({ routines: { list: vi.fn(), create: vi.fn(), update: vi.fn(), delete: del } }), 'table');

    await agents.run(ctx, ['routines', 'delete', 'routine-1', '--yes']);

    expect(del).toHaveBeenCalledWith('routine-1');
    expect(stdout()).toContain('deleted routine-1');
  });

  it('hidden update maps --enable/--disable and rejects empty updates', async () => {
    const update = vi.fn(async () => routineFixture({ enabled: false }));
    const { ctx } = makeCtx(fakeClient({ routines: { list: vi.fn(), create: vi.fn(), update, delete: vi.fn() } }), 'table');

    await agents.run(ctx, ['routines', 'update', 'routine-1', '--disable']);
    expect(update).toHaveBeenCalledWith('routine-1', { enabled: false });

    expect(await runErr(ctx, ['routines', 'update', 'routine-1'])).toBeInstanceOf(UsageError);
  });
});

// ---------- token (hidden) ----------

describe('hyper agents token', () => {
  it('table mode prints the key exactly once and warns it is not stored', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['token', ID_A]);

    expect(d.createScopedKey).toHaveBeenCalledWith(ID_A, undefined);
    const occurrences = stdout().split(SCOPED_KEY).length - 1;
    expect(occurrences).toBe(1);
    expect(stderr()).toContain('not stored');
  });

  it('--scope values are joined into the key name', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['token', ID_A, '--scope', 'files', '--scope', 'exec']);

    expect(d.createScopedKey).toHaveBeenCalledWith(ID_A, 'files,exec');
  });

  it('--json carries the key in the record bag', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');

    await agents.run(ctx, ['token', ID_A]);

    const payload = JSON.parse(stdout()) as Record<string, unknown>;
    expect(payload.key).toBe(SCOPED_KEY);
    expect(payload.agent_id).toBe(ID_A);
  });
});

// ---------- config (hidden): launch_config dump ----------

describe('hyper agents config', () => {
  it('prints the launch config regardless of runtime', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'hermes_acp' })]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['config', 'get', ID_A]);

    expect(JSON.parse(stdout())).toEqual({ env: { FOO: 'bar' }, image: 'img' });
  });

  it('works without the get verb', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'opencode' })]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');

    await agents.run(ctx, ['config', ID_A, '--json']);

    expect(JSON.parse(stdout())).toEqual({ env: { FOO: 'bar' }, image: 'img' });
  });

  it('config set is rejected with a pointer to the real mutators', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['config', 'set', ID_A, '--param', 'a.b=2']);

    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain('launch config');
  });

});

// ---------- models (hidden): openclaw.json provider catalog, openclaw family ----------

function openclawJsonFixture(): string {
  return JSON.stringify({
    models: {
      providers: {
        hypercli: {
          baseUrl: 'https://api.hypercli.com/v1',
          apiKey: 'sk-should-never-print',
          models: [
            { id: 'default-anthropic', name: 'Default Anthropic', contextWindow: 200000, reasoning: true },
            { id: 'kimi-k3-anthropic' },
          ],
        },
        broken: { baseUrl: 'https://example.com', models: [{ name: 'no id' }] },
      },
    },
  });
}

describe('hyper agents models', () => {
  it('lists the provider catalog from openclaw.json, never the apiKey', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'openclaw_acp' })], {
      fileRead: vi.fn(async () => openclawJsonFixture()),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['models', ID_A]);

    expect(d.fileRead).toHaveBeenCalledWith(ID_A, '.openclaw/openclaw.json');
    const out = stdout();
    expect(out).toContain('PROVIDER');
    expect(out).toContain('hypercli');
    expect(out).toContain('default-anthropic');
    expect(out).toContain('kimi-k3-anthropic');
    expect(out).not.toContain('sk-should-never-print');
  });

  it('--json emits the curated catalog bag (no provider secrets)', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'openclaw_acp' })], {
      fileRead: vi.fn(async () => openclawJsonFixture()),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');

    await agents.run(ctx, ['models', ID_A, '--json']);

    expect(JSON.parse(stdout())).toEqual({
      agent_id: ID_A,
      providers: {
        hypercli: [
          { id: 'default-anthropic', name: 'Default Anthropic', context_window: 200000, reasoning: true },
          { id: 'kimi-k3-anthropic', name: null, context_window: null, reasoning: null },
        ],
        broken: [],
      },
    });
    expect(stdout()).not.toContain('sk-should-never-print');
  });

  it('the legacy openclaw spelling folds to the family gate', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'openclaw' })], {
      fileRead: vi.fn(async () => openclawJsonFixture()),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['models', ID_A]);

    expect(stdout()).toContain('default-anthropic');
  });

  it('a non-openclaw runtime is a CliError naming the runtime, before any file read', async () => {
    const d = createMockDeploymentsApi([agentFixture({ runtime: 'opencode' })], {
      fileRead: vi.fn(async () => openclawJsonFixture()),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['models', ID_A]);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('openclaw-only');
    expect((err as Error).message).toContain('opencode');
    expect(d.fileRead).not.toHaveBeenCalled();
  });

  it('missing agent id is a UsageError; unknown id is a CliError', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const missing = await runErr(ctx, ['models']);
    expect(missing).toBeInstanceOf(UsageError);
    expect((missing as Error).message).toContain('missing agent id');
    expect(exitCodeFor(missing)).toBe(2);

    const unknown = await runErr(ctx, ['models', 'no-such-agent']);
    expect(unknown).toBeInstanceOf(CliError);
    expect((unknown as Error).message).toContain("no agent matches 'no-such-agent'");
    expect(exitCodeFor(unknown)).toBe(1);
  });

  it('a missing openclaw.json is a CliError naming the path', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['models', ID_A]);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('.openclaw/openclaw.json');
    expect((err as Error).message).toContain('HTTP 404');
  });

  it('an openclaw.json without providers prints the empty-catalog note', async () => {
    const d = createMockDeploymentsApi([agentFixture()], {
      fileRead: vi.fn(async () => JSON.stringify({ agents: {} })),
    });
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['models', ID_A]);

    expect(stdout()).toContain('No models configured');
  });
});

// ---------- routes (hidden) ----------

describe('hyper agents routes', () => {
  it('list prints the route table with dns status', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['routes', 'list', ID_A]);

    const out = stdout();
    expect(out).toContain('NAME');
    expect(out).toContain('PORT');
    expect(out).toContain('openclaw');
    expect(out).toContain('18789');
    expect(out).toContain('active');
  });

  it('add validates --port and forwards the route config', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    expect(await runErr(ctx, ['routes', 'add', ID_A, 'web'])).toBeInstanceOf(UsageError);
    expect(await runErr(ctx, ['routes', 'add', ID_A, 'web', '--port', 'abc'])).toBeInstanceOf(UsageError);

    await agents.run(ctx, ['routes', 'add', ID_A, 'web', '--port', '8080', '--prefix', 'web', '--no-auth']);
    expect(d.setRoute).toHaveBeenCalledWith(ID_A, 'web', { port: 8080, prefix: 'web', auth: false });
  });

  it('treats the self selector as a routes alias without listing agents', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['routes', 'add', 'self', 'web', '--port', '3000', '--no-auth']);

    expect(d.list).not.toHaveBeenCalled();
    expect(d.setRoute).toHaveBeenCalledWith('self', 'web', { port: 3000, auth: false });
  });
});

// ---------- inference targets ----------


describe('hyper agents inference', () => {
  it('list prints the slot table with key presence only', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['inference', 'list', ID_A]);

    const out = stdout();
    expect(out).toContain('SLOT');
    expect(out).toContain('coding');
    expect(out).toContain('https://upstream.example');
    expect(out).toContain('provider/m');
    expect(out).toContain('stored');
    expect(out).toContain('decision');
    expect(out).toContain('(lane default)');
  });

  it('set forwards slot, base URL and model without any key', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['inference', 'set', ID_A, 'coding', '--base-url', 'https://upstream.example', '--model', 'openrouter/auto']);

    expect(d.setInferenceTarget).toHaveBeenCalledWith(ID_A, 'coding', {
      base_url: 'https://upstream.example',
      model: 'openrouter/auto',
    });
  });

  it('set requires --base-url and complete positionals', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    expect(await runErr(ctx, ['inference', 'set', ID_A, 'coding'])).toBeInstanceOf(UsageError);
    expect(await runErr(ctx, ['inference', 'set', ID_A, 'coding', '--model', 'm'])).toBeInstanceOf(UsageError);
    expect(d.setInferenceTarget).not.toHaveBeenCalled();
  });

  it('set never accepts key material on argv', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    const err = await runErr(ctx, ['inference', 'set', ID_A, 'coding', '--base-url', 'https://u', '--key-env', 'MY_KEY']);
    expect(err).toBeInstanceOf(UsageError);
    expect(String(err)).toContain('never argv');
    const err2 = await runErr(ctx, ['inference', 'set', ID_A, 'coding', '--base-url', 'https://u', '--key', 'sk-argv-secret']);
    expect(err2).toBeInstanceOf(UsageError);
    expect(d.setInferenceTarget).not.toHaveBeenCalled();
  });

  it('set reads the key from stdin or a key file, trimming whitespace', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'json');
    const original = agents.inferenceKeyStdin.read;
    agents.inferenceKeyStdin.read = async () => 'stdin-key\n';
    try {
      await agents.run(ctx, ['inference', 'set', ID_A, 'default', '--base-url', 'https://u', '--key-stdin']);
    } finally {
      agents.inferenceKeyStdin.read = original;
    }
    expect(d.setInferenceTarget).toHaveBeenCalledWith(ID_A, 'default', {
      base_url: 'https://u',
      key: 'stdin-key',
    });

    const keyPath = join(tmpdir(), `hypercli-inference-key-${Date.now()}`);
    writeFileSync(keyPath, 'file-key\n', { mode: 0o600 });
    try {
      await agents.run(ctx, ['inference', 'set', ID_A, 'decision', '--base-url', 'https://u', '--key-file', keyPath]);
      expect(d.setInferenceTarget).toHaveBeenLastCalledWith(ID_A, 'decision', {
        base_url: 'https://u',
        key: 'file-key',
      });
    } finally {
      unlinkSync(keyPath);
    }
  });

  it('remove forwards the slot and prints the receipt', async () => {
    const d = createMockDeploymentsApi([agentFixture()]);
    const { ctx } = makeCtx(fakeClient({ deployments: d }), 'table');

    await agents.run(ctx, ['inference', 'remove', ID_A, 'coding']);

    expect(d.removeInferenceTarget).toHaveBeenCalledWith(ID_A, 'coding');
    const out = stdout();
    expect(out).toContain('coding');
    expect(out).not.toContain('key');
  });
});

// ---------- help / dispatch ----------

describe('hyper agents group surface', () => {
  it('--help lists the core commands and omits the hidden ones', async () => {
    const { ctx, clientFactory } = makeCtx(fakeClient(), 'table');

    await agents.run(ctx, ['--help']);

    const out = stdout();
    expect(out).toContain('hyper agents ls');
    expect(out).toContain('hyper agents create');
    expect(out).toContain('hyper agents routines list');
    expect(out).not.toContain('archive');
    expect(out).not.toContain('token');
    expect(out).not.toContain('config set');
    expect(out).not.toContain('restore');
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it('unknown subcommand -> UsageError (exit 2)', async () => {
    const { ctx } = makeCtx(fakeClient(), 'table');

    const err = await runErr(ctx, ['frobnicate']);

    expect(err).toBeInstanceOf(UsageError);
    expect(exitCodeFor(err)).toBe(2);
  });

  it('bare group prints help', async () => {
    const { ctx } = makeCtx(fakeClient(), 'table');

    await agents.run(ctx, []);

    expect(stdout()).toContain('hyper agents ls');
  });
});
