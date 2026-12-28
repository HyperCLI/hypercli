/**
 * Tests for `hyper agents chat` (src/commands/agents.ts).
 *
 * Mock seam: CommandContext.client is an injectable lazy factory. Agent
 * records are PLAIN OBJECTS carrying a vi.fn() acpConnect — every chat
 * surface is ACP over the backend bridge, so no other connect surface
 * exists. The command gates on the runtime string, never instanceof, so no
 * SDK classes are constructed. stdout/stderr are captured via spies;
 * nothing here touches the network or a TTY.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APIError, CodingAgentAcpRequestError, type CodingAgentAcpDiagnostic, type Agent, type HyperCLI } from '@hypercli.com/sdk';
import * as agents from '../src/commands/agents.js';
import { CliError, UsageError, exitCodeFor } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';

const ID_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

// Sentinel: must never appear in full on stdout/stderr anywhere.
const OPENAI_KEY = 'sk-live-1234567890abcdef';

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
});

// ---------- fixtures ----------

/**
 * A plain-object agent record; the only chat surface is acpConnect (throws
 * by default — each test supplies its own).
 */
function chatAgentFixture(overrides: Record<string, unknown> = {}): Agent & { acpConnect: ReturnType<typeof vi.fn> } {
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
    meta: null,
    routes: {},
    launchConfig: null,
    publicUrl: 'https://alpha.hypercli.run',
    desktopUrl: null,
    shellUrl: null,
    acpConnect: vi.fn(async () => {
      throw new Error('acpConnect not configured');
    }),
    ...overrides,
  } as unknown as Agent & { acpConnect: ReturnType<typeof vi.fn> };
}

type MockDeployments = Record<string, ReturnType<typeof vi.fn>>;

function chatDeployments(roster: Agent[]): MockDeployments {
  const byId = (id: string): Agent => roster.find((a) => a.id === id) ?? roster[0];
  return {
    list: vi.fn(async () => roster),
    get: vi.fn(async (id: string) => byId(id)),
    waitRunning: vi.fn(async (id: string) => byId(id)),
    start: vi.fn(async (id: string) => byId(id)),
    storedLaunchConfig: vi.fn(async () => ({})),
    // Start performs no secrets ceremony; these spies must never fire in chat.
    secret: vi.fn(async () => {
      throw new APIError(404, 'not found');
    }),
    setSecret: vi.fn(async () => ({})),
  };
}

function fakeClient(deployments: MockDeployments): HyperCLI {
  return { deployments } as unknown as HyperCLI;
}

function makeCtx(client: HyperCLI, format: 'table' | 'json'): CommandContext {
  return {
    client: vi.fn(async () => client),
    output: createOutput(format),
    format,
  };
}

async function runErr(ctx: CommandContext, args: string[]): Promise<unknown> {
  return agents.run(ctx, args).then(
    () => null,
    (e: unknown) => e,
  );
}

// ---------- fake ACP chat surface (plain object) ----------

type AcpNotification = { sessionId?: string; update: Record<string, unknown> };
type AcpOptions = { sessionId?: string; signal?: AbortSignal; onUpdate?: (notification: AcpNotification) => void; onDiagnostic?: (event: CodingAgentAcpDiagnostic) => void };

function acpChunk(sessionId: string, text: string): AcpNotification {
  return {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  };
}

/** ACP client fake: prompt() drives the captured onUpdate with `chunks`. */
function fakeAcpClient(chunks: string[], sessionId = 'sess-acp-1') {
  let onUpdate: ((notification: AcpNotification) => void) | undefined;
  const client = {
    newSession: vi.fn(async () => ({ sessionId })),
    resumeSession: vi.fn(async (_sessionId: string) => ({})),
    prompt: vi.fn(async (id: string) => {
      for (const chunk of chunks) onUpdate?.(acpChunk(id, chunk));
      return { stopReason: 'end_turn' };
    }),
    close: vi.fn(),
  };
  const acpConnect = vi.fn(async (options: AcpOptions) => {
    onUpdate = options.onUpdate;
    // Match Agent.acpConnect: bound attachment settles before returning.
    if (options.sessionId) {
      try { await client.resumeSession(options.sessionId); }
      catch (error) { client.close(); throw error; }
    }
    return client;
  });
  return { acpConnect, client };
}

// ---------- family dispatch: every runtime rides ACP ----------

describe('hyper agents chat — family dispatch', () => {
  it('preserves a quoted prompt including whitespace and final LF', async () => {
    const { acpConnect, client } = fakeAcpClient(['ok']);
    const agent = chatAgentFixture({ runtime: 'opencode', acpConnect });
    const text = '  /goal Check 文  \n';
    await agents.run(makeCtx(fakeClient(chatDeployments([agent])), 'table'), ['chat', ID_A, text]);
    expect(client.prompt).toHaveBeenCalledExactlyOnceWith('sess-acp-1', text);
  });
  it.each(['openclaw', 'hermes-agent', 'openclaw_acp', 'hermes_acp', 'opencode', 'buzz-agent'])(
    '%s: ACP connect/newSession/prompt, fresh session by default',
    async (runtime) => {
      const { acpConnect, client } = fakeAcpClient(['Hello', ' world']);
      const agent = chatAgentFixture({ runtime, acpConnect });
      const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

      await agents.run(ctx, ['chat', ID_A, 'say', 'hi']);

      expect(acpConnect).toHaveBeenCalledTimes(1);
      // No session flag: a brand-new session every invocation.
      expect(client.newSession).toHaveBeenCalledTimes(1);
      expect(client.resumeSession).not.toHaveBeenCalled();
      expect(client.prompt).toHaveBeenCalledWith('sess-acp-1', 'say hi');
      expect(client.close).toHaveBeenCalled();
      expect(stdout()).toBe('Hello world\n');
      expect(stderr()).toContain('session opened sess-acp-1');
    },
  );
});

// ---------- sessions ----------

describe('hyper agents chat — setup', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hyper-chat-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const servers = [
    { name: 'stdio', command: '/tools/server', args: ['--read-only'], env: [{ name: 'KEY', value: 'value' }] },
    { type: 'http', name: 'http', url: 'https://example.test/mcp', headers: [{ name: 'X-Test', value: 'yes' }] },
    { type: 'sse', name: 'sse', url: 'https://example.test/sse', headers: [] },
  ];

  it.each([false, true])('passes cwd and every MCP transport to SDK construction (resume=%s)', async (resume) => {
    const file = join(dir, 'servers.json');
    writeFileSync(file, JSON.stringify(servers));
    const { acpConnect, client } = fakeAcpClient(['ok']);
    const ctx = makeCtx(fakeClient(chatDeployments([chatAgentFixture({ acpConnect })])), 'table');
    await agents.run(ctx, ['chat', ID_A, 'hi', '--cwd', '/remote/project', '--mcp-servers', file,
      ...(resume ? ['--session', 'existing'] : [])]);
    expect(acpConnect).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/remote/project', mcpServers: servers }));
    if (resume) {
      expect(acpConnect).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'existing' }));
      expect(client.resumeSession).toHaveBeenCalledWith('existing');
      expect(client.newSession).not.toHaveBeenCalled();
    } else {
      expect(client.newSession).toHaveBeenCalledOnce();
      expect(client.resumeSession).not.toHaveBeenCalled();
    }
  });

  it('preserves SDK defaults when setup flags are omitted', async () => {
    const { acpConnect } = fakeAcpClient(['ok']);
    const ctx = makeCtx(fakeClient(chatDeployments([chatAgentFixture({ acpConnect })])), 'table');
    await agents.run(ctx, ['chat', ID_A, 'hi']);
    expect(acpConnect.mock.calls[0][0]).not.toHaveProperty('cwd');
    expect(acpConnect.mock.calls[0][0]).not.toHaveProperty('mcpServers');
  });

  it('reads an explicit empty MCP array from stdin', async () => {
    const input = vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(async function* () {
      yield Buffer.from('[]');
    });
    try {
      const { acpConnect } = fakeAcpClient(['ok']);
      const ctx = makeCtx(fakeClient(chatDeployments([chatAgentFixture({ acpConnect })])), 'table');
      await agents.run(ctx, ['chat', ID_A, 'hi', '--mcp-servers', '-']);
      expect(acpConnect).toHaveBeenCalledWith(expect.objectContaining({ mcpServers: [] }));
    } finally { input.mockRestore(); }
  });

  it.each(['{invalid', '{}', 'null', '[null]', '[{"name":"bad","command":"server","args":[],"env":{}}]',
    '[{"type":"http","name":"bad","url":"https://example.test","headers":{}}]'])
  ('rejects malformed setup before creating a client: %s', async (text) => {
    const file = join(dir, 'invalid.json');
    writeFileSync(file, text);
    const d = chatDeployments([chatAgentFixture()]);
    const ctx = makeCtx(fakeClient(d), 'table');
    await expect(agents.run(ctx, ['chat', ID_A, 'hi', '--mcp-servers', file])).rejects.toBeInstanceOf(UsageError);
    expect(ctx.client).not.toHaveBeenCalled();
    expect(d.get).not.toHaveBeenCalled();
  });

  it('documents setup flags in help without creating a client', async () => {
    const ctx = makeCtx(fakeClient(chatDeployments([])), 'table');
    await agents.run(ctx, ['chat', '--help']);
    expect(stdout()).toContain('--cwd PATH');
    expect(stdout()).toContain('--mcp-servers FILE|-');
    expect(ctx.client).not.toHaveBeenCalled();
  });
});

describe('hyper agents chat — sessions', () => {
  it('streams fresh chunks only after confirming the ID and ignores late updates', async () => {
    let update!: NonNullable<AcpOptions['onUpdate']>;
    const agent = chatAgentFixture({
      acpConnect: async (options: AcpOptions) => {
        update = options.onUpdate!;
        return {
          newSession: async () => {
            update(acpChunk('S2', 'one'));
            update(acpChunk('S1', 'foreign'));
            update(acpChunk('S2', 'two'));
            expect(stdout()).toBe('');
            return { sessionId: 'S2' };
          },
          prompt: async () => {
            expect(stdout()).toBe('onetwo');
            update(acpChunk('S2', 'three'));
            return { stopReason: 'end_turn' };
          },
          close: () => update(acpChunk('S2', 'late')),
        };
      },
    });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');
    await agents.run(ctx, ['chat', ID_A, 'hi', '--stream']);
    update(acpChunk('S2', 'after return'));
    expect(stdout()).toBe('onetwothree\n');
  });

  it('--session resumes via resumeSession instead of newSession', async () => {
    const { acpConnect, client } = fakeAcpClient(['resumed']);
    const agent = chatAgentFixture({ runtime: 'opencode', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    await agents.run(ctx, ['chat', ID_A, 'hi', '--session', 'sess-old-9']);

    expect(client.resumeSession).toHaveBeenCalledExactlyOnceWith('sess-old-9');
    expect(client.newSession).not.toHaveBeenCalled();
    expect(client.prompt).toHaveBeenCalledWith('sess-old-9', 'hi');
    const order = (fn: ReturnType<typeof vi.fn>) => fn.mock.invocationCallOrder[0];
    expect(order(client.resumeSession)).toBeLessThan(order(client.prompt));
    expect(stdout()).toBe('resumed\n');
  });

  it('--session waits for the actual attachment result before prompting', async () => {
    const { acpConnect, client } = fakeAcpClient(['waited']);
    // Prompt only after the native attachment response.
    let release!: () => void;
    client.resumeSession.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    const agent = chatAgentFixture({ runtime: 'opencode', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    const running = agents.run(ctx, ['chat', ID_A, 'ping', '--session', 'sess-old-9']);

    await vi.waitFor(() => expect(client.resumeSession).toHaveBeenCalledWith('sess-old-9'));
    expect(client.prompt).not.toHaveBeenCalled();
    release();
    await running;

    expect(client.prompt).toHaveBeenCalledWith('sess-old-9', 'ping');
    expect(stdout()).toBe('waited\n');
  });

  it('--session refusal preserves identity without a replacement or prompt', async () => {
    const { acpConnect, client } = fakeAcpClient([]);
    client.resumeSession.mockRejectedValue(new Error('selected session refused'));
    const agent = chatAgentFixture({ acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');
    await expect(agents.run(ctx, ['chat', ID_A, 'hi', '--session', 'selected']))
      .rejects.toThrow('selected session refused');
    expect(acpConnect).toHaveBeenCalledTimes(1);
    expect(client.resumeSession).toHaveBeenCalledExactlyOnceWith('selected');
    expect(client.newSession).not.toHaveBeenCalled();
    expect(client.prompt).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('--session works identically on openclaw, but via the shared ACP surface', async () => {
    const { acpConnect, client } = fakeAcpClient(['resumed']);
    const agent = chatAgentFixture({ runtime: 'openclaw_acp', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'json');

    await agents.run(ctx, ['chat', ID_A, 'hi', '--session', 'sess-old-9', '--json']);

    expect(client.resumeSession).toHaveBeenCalledWith('sess-old-9');
    const payload = JSON.parse(stdout());
    expect(payload.session).toEqual({ id: 'sess-old-9', resumed: true });
  });

  it('-s is the short flag for --session', async () => {
    const { acpConnect, client } = fakeAcpClient(['resumed']);
    const agent = chatAgentFixture({ runtime: 'opencode', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    await agents.run(ctx, ['chat', ID_A, 'hi', '-s', 'sess-old-9']);

    expect(client.resumeSession).toHaveBeenCalledWith('sess-old-9');
    expect(client.newSession).not.toHaveBeenCalled();
    expect(stdout()).toBe('resumed\n');
  });

  it('--new no longer parses: usage error, exit 2', async () => {
    const agent = chatAgentFixture({ runtime: 'opencode' });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    const err = await runErr(ctx, ['chat', ID_A, 'hi', '--new']);

    expect(err).toBeInstanceOf(UsageError);
    expect(exitCodeFor(err)).toBe(2);
  });

  it('--json: fresh session reports session {id, resumed:false}', async () => {
    const { acpConnect } = fakeAcpClient(['hi']);
    const agent = chatAgentFixture({ runtime: 'opencode', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'json');

    await agents.run(ctx, ['chat', ID_A, 'hi', '--json']);

    const payload = JSON.parse(stdout());
    expect(payload.session).toEqual({ id: 'sess-acp-1', resumed: false });
    expect(payload.session.id).toBe(payload.session_id);
  });

  it('missing prompt is a usage error (exit 2)', async () => {
    const agent = chatAgentFixture({ runtime: 'opencode' });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    const err = await runErr(ctx, ['chat', ID_A]);

    expect(err).toBeInstanceOf(UsageError);
    expect(exitCodeFor(err)).toBe(2);
  });
});

// ---------- reply extraction + output ----------

describe('hyper agents chat — reply extraction', () => {
  it('--json emits exactly {reply, session_id, session, runtime, agent_id}', async () => {
    const { acpConnect } = fakeAcpClient(['Hello', ' world']);
    const agent = chatAgentFixture({ runtime: 'opencode', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'json');

    await agents.run(ctx, ['chat', ID_A, 'hi', '--json']);

    const payload = JSON.parse(stdout());
    expect(Object.keys(payload).sort()).toEqual(['agent_id', 'reply', 'runtime', 'session', 'session_id']);
    expect(payload).toEqual({
      reply: 'Hello world',
      session_id: 'sess-acp-1',
      session: { id: 'sess-acp-1', resumed: false },
      runtime: 'opencode',
      agent_id: ID_A,
    });
  });

  it('--stream prints deltas live and does not duplicate the final reply', async () => {
    const { acpConnect } = fakeAcpClient(['Hello', ' world']);
    const agent = chatAgentFixture({ runtime: 'opencode', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    await agents.run(ctx, ['chat', ID_A, 'hi', '--stream']);

    expect(stdout()).toBe('Hello world\n');
  });

  it('--json --stream keeps stdout a single JSON value (deltas ride stderr)', async () => {
    const { acpConnect } = fakeAcpClient(['Hello']);
    const agent = chatAgentFixture({ runtime: 'opencode', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'json');

    await agents.run(ctx, ['chat', ID_A, 'hi', '--json', '--stream']);

    const payload = JSON.parse(stdout());
    expect(payload.reply).toBe('Hello');
    expect(stderr()).toContain('Hello');
  });

  it('a prompt failure is a prompt-stage CliError', async () => {
    const { acpConnect } = fakeAcpClient(['Hello']);
    const agent = chatAgentFixture({
      runtime: 'openclaw_acp',
      acpConnect: vi.fn(async (options: AcpOptions) => ({
        newSession: vi.fn(async () => ({ sessionId: 's1' })),
        resumeSession: vi.fn(async () => ({})),
        prompt: vi.fn(async () => Promise.reject(new Error('model exploded'))),
        close: vi.fn(),
        onUpdate: options.onUpdate,
      })),
    });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    const err = await runErr(ctx, ['chat', ID_A, 'hi']);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('chat: prompt stage failed: model exploded');
    expect(exitCodeFor(err)).toBe(1);
  });

  it('no assistant reply (turn ended silently) is a prompt-stage CliError', async () => {
    const { acpConnect } = fakeAcpClient([]);
    const agent = chatAgentFixture({ runtime: 'opencode', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    const err = await runErr(ctx, ['chat', ID_A, 'hi']);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('chat: prompt stage failed:');
    expect((err as Error).message).toContain('without an assistant reply');
  });
});

// ---------- lifecycle: start + wait before connect ----------

describe('hyper agents chat — stage evidence', () => {
  it.each(['initialize', 'cwd', 'new', 'resume'] as const)('names a stalled %s operation and closes on the deadline without prompting', async (stage) => {
    const close = vi.fn();
    const prompt = vi.fn();
    const agent = chatAgentFixture({ acpConnect: vi.fn(async (options: AcpOptions) => {
      options.onDiagnostic?.({ stage: 'connect', phase: 'succeeded', operationId: 1, timestamp: Date.now(), elapsedMs: 1 });
      const stall = () => {
        options.onDiagnostic?.({ stage, phase: 'started', operationId: 2, timestamp: Date.now(), elapsedMs: 0 });
        return new Promise(() => {});
      };
      if (stage === 'initialize' || stage === 'resume') {
        options.signal?.addEventListener('abort', close, { once: true });
        return stall();
      }
      return { newSession: stall, resumeSession: stall, prompt, close };
    }) });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'json');
    const err = await runErr(ctx, ['chat', ID_A, OPENAI_KEY, '--timeout', '0.05', ...(stage === 'resume' ? ['--session', 'old'] : [])]);
    expect((err as Error).message).toContain(`chat: ${stage} stage failed: timed out`);
    expect((err as Error).message).toContain('"lastCompletedStage":"connect"');
    expect(stderr()).toContain('"phase":"timeout"');
    expect(stderr()).toContain('"timeoutMs":50');
    expect(stderr()).toContain('"deadlineAt":');
    expect(stderr()).not.toContain(OPENAI_KEY);
    expect(stdout()).toBe('');
    expect(prompt).not.toHaveBeenCalled();
    if (stage !== 'initialize') expect(close).toHaveBeenCalledOnce();
  });

  it('keeps a backend RPC rejection separate from a subsequent socket close', async () => {
    let diagnostic: AcpOptions['onDiagnostic'];
    const prompt = vi.fn();
    const agent = chatAgentFixture({ acpConnect: vi.fn(async (options: AcpOptions) => {
      diagnostic = options.onDiagnostic;
      return {
        newSession: async () => {
          diagnostic?.({ stage: 'cwd', phase: 'succeeded', operationId: 1, timestamp: Date.now(), elapsedMs: 2 });
          diagnostic?.({ stage: 'new', phase: 'failed', operationId: 2, timestamp: Date.now(), elapsedMs: 3,
            error: { name: 'CodingAgentAcpRequestError', code: -32003, cause: { name: 'RequestError', code: -32003 } } });
          throw new CodingAgentAcpRequestError('session/new', -32003, 'ACP initialize handshake exceeded 30s');
        }, prompt,
        close: () => diagnostic?.({ stage: 'transport', phase: 'closed', timestamp: Date.now(), code: 1005, reasonPresent: false }),
      };
    }) });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'json');
    const err = await runErr(ctx, ['chat', ID_A, OPENAI_KEY]);
    expect((err as Error).message).toContain('chat: new stage failed: ACP initialize handshake exceeded 30s');
    expect((err as Error).message).toContain('"code":-32003');
    expect((err as Error).message).toContain('"lastCompletedStage":"cwd"');
    expect(stderr()).toContain('"stage":"transport"');
    expect(stderr()).not.toContain(OPENAI_KEY);
    expect(stdout()).toBe('');
    expect(prompt).not.toHaveBeenCalled();
    expect(agent.state).toBe('RUNNING');
  });
});

describe('hyper agents chat — lifecycle', () => {
  it('non-RUNNING openclaw agent: start, wait, then connect — no secret ceremony', async () => {
    const { acpConnect } = fakeAcpClient(['Hello', ' world']);
    const agent = chatAgentFixture({ runtime: 'openclaw_acp', state: 'STOPPED', acpConnect });
    const d = chatDeployments([agent]);
    const ctx = makeCtx(fakeClient(d), 'table');

    await agents.run(ctx, ['chat', ID_A, 'hi']);

    // Same openclaw start dispatch as `agents start`; no gateway-token dance.
    expect(d.secret).not.toHaveBeenCalled();
    expect(d.setSecret).not.toHaveBeenCalled();
    expect(d.start).toHaveBeenCalledTimes(1);
    expect(d.storedLaunchConfig).not.toHaveBeenCalled();
    expect(d.start).toHaveBeenCalledWith(ID_A);
    expect(d.waitRunning).toHaveBeenCalledWith(ID_A, expect.any(Number), 5_000);
    expect(acpConnect).toHaveBeenCalledTimes(1);
    expect(d.start.mock.invocationCallOrder[0]).toBeLessThan(
      d.waitRunning.mock.invocationCallOrder[0],
    );
    expect(d.waitRunning.mock.invocationCallOrder[0]).toBeLessThan(
      acpConnect.mock.invocationCallOrder[0],
    );
    expect(stderr()).toContain('started agent');
    expect(stdout()).toBe('Hello world\n');
  });

  it('non-RUNNING hermes agent: same start dispatch, no secret ceremony', async () => {
    const { acpConnect } = fakeAcpClient(['hi']);
    const agent = chatAgentFixture({ runtime: 'hermes_acp', state: 'STOPPED', acpConnect });
    const d = chatDeployments([agent]);
    const ctx = makeCtx(fakeClient(d), 'table');

    await agents.run(ctx, ['chat', ID_A, 'hi']);

    expect(d.start).toHaveBeenCalledTimes(1);
    expect(d.secret).not.toHaveBeenCalled();
    expect(d.setSecret).not.toHaveBeenCalled();
    expect(d.waitRunning).toHaveBeenCalled();
    expect(acpConnect).toHaveBeenCalledTimes(1);
  });

  it('overall timeout aborts with a stage-named CliError', async () => {
    const agent = chatAgentFixture({
      runtime: 'openclaw_acp',
      acpConnect: vi.fn(() => new Promise(() => {})),
    });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    const err = await runErr(ctx, ['chat', ID_A, 'hi', '--timeout', '0.05']);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('chat: connect stage failed: timed out after 0.05s');
    expect(exitCodeFor(err)).toBe(1);
  });

  it('unsupported runtime names the runtime in a CliError', async () => {
    const agent = chatAgentFixture({ runtime: 'weird' });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    const err = await runErr(ctx, ['chat', ID_A, 'hi']);

    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain("chat is not supported on runtime 'weird'");
  });

  it('forwards verbatim --first-message to newSession and forbids combining with --session', async () => {
    const { acpConnect, client } = fakeAcpClient(['reply']);
    const agent = chatAgentFixture({ runtime: 'openclaw_acp', acpConnect });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');
    const verbatim = '  \tFirst message text\n  ';

    await agents.run(ctx, ['chat', ID_A, 'hi', '--first-message', verbatim]);
    expect(client.newSession).toHaveBeenCalledExactlyOnceWith({ firstMessage: verbatim });

    const err = await runErr(ctx, ['chat', ID_A, 'hi', '--session', 'existing', '--first-message', 'nope']);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toContain('--first-message cannot be combined with --session');
  });
});

// ---------- redaction on config (launch_config) get ----------
describe('hyper agents config redaction', () => {
  const configWithKey = () => ({ env: { OPENAI_API_KEY: OPENAI_KEY, plain: 'value' } });

  it('json output masks secret-shaped values', async () => {
    const agent = chatAgentFixture({ launchConfig: configWithKey() });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'json');

    await agents.run(ctx, ['config', 'get', ID_A, '--json']);

    const payload = JSON.parse(stdout());
    expect(payload.env.OPENAI_API_KEY).toBe('...cdef');
    expect(payload.env.plain).toBe('value');
    expect(stdout()).not.toContain(OPENAI_KEY);
  });

  it('table output masks secret-shaped values', async () => {
    const agent = chatAgentFixture({ launchConfig: configWithKey() });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'table');

    await agents.run(ctx, ['config', 'get', ID_A]);

    expect(stdout()).toContain('...cdef');
    expect(stdout()).toContain('value');
    expect(stdout()).not.toContain(OPENAI_KEY);
  });

  it('strips secrets and registry_auth entirely', async () => {
    const agent = chatAgentFixture({
      launchConfig: { image: 'img', secrets: { token: OPENAI_KEY }, registry_auth: { password: OPENAI_KEY } },
    });
    const ctx = makeCtx(fakeClient(chatDeployments([agent])), 'json');

    await agents.run(ctx, ['config', ID_A, '--json']);

    const payload = JSON.parse(stdout());
    expect(payload).toEqual({ image: 'img' });
    expect(stdout()).not.toContain(OPENAI_KEY);
  });
});
