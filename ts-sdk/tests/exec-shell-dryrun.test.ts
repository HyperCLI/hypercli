import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGENT_EXEC_STDIN_MAX_BYTES,
  AGENT_FILE_MAX_BYTES,
  AGENT_FILE_WRITE_MAX_BYTES,
  AGENT_FILE_OPERATION_TIMEOUT_MS,
  AGENT_FILE_TRANSFER_CHUNK_BYTES,
  Agent,
  DEFAULT_OPENCLAW_IMAGE,
  DEFAULT_AGENT_RUNTIME_SCOPES,
  Deployments,
  buildAgentConfig,
  buildOpenClawCronEnv,
  buildOpenClawDesktopRoute,
  buildOpenClawTrustedProxiesEnv,
} from '../src/agents.js';
import { APIError } from '../src/errors.js';
import { HTTPClient } from '../src/http.js';

class MockWebSocket {
  public readonly url: string;
  public binaryType = 'blob';
  public onopen: (() => void) | null = null;
  public onerror: (() => void) | null = null;
  public onclose: ((event: { reason?: string }) => void) | null = null;
  public close = vi.fn();

  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => this.onopen?.());
  }
}

function operationToken(agentId: string, purpose: 'metrics' | 'exec') {
  return {
    agent_id: agentId,
    token: `jwt-${purpose}`,
    expires_at: '2026-08-15T00:05:00Z',
    ws_url: `wss://socket.example.test/product/ws/${purpose}/${agentId}`,
  };
}

function desktopRoute() {
  return { port: 3000, auth: true, prefix: 'desktop' };
}

function shellToken(shell: string, tokenValue = 'jwt-shell') {
  return {
    agent_id: 'agent-1',
    token: tokenValue,
    expires_at: '2026-08-15T00:05:00Z',
    ws_url: 'wss://socket.example.test/product/ws/shell/agent-1',
    shell,
  };
}

function stubOneShotWebSocket(
  frames: unknown[],
  closeCode = 1000,
  closeReason = '',
) {
  const sockets: OneShotWebSocket[] = [];
  class OneShotWebSocket {
    public readonly sent: string[] = [];
    public onopen: (() => void) | null = null;
    public onmessage: ((event: { data: unknown }) => void) | null = null;
    public onerror: (() => void) | null = null;
    public onclose: ((event: { code: number; reason: string }) => void) | null = null;
    public close = vi.fn();

    constructor(public readonly url: string) {
      sockets.push(this);
      queueMicrotask(() => {
        this.onopen?.();
        for (const data of frames) this.onmessage?.({ data });
        this.onclose?.({ code: closeCode, reason: closeReason });
      });
    }

    send(frame: string) {
      this.sent.push(frame);
    }
  }
  vi.stubGlobal('WebSocket', OneShotWebSocket as any);
  return sockets;
}

describe('HyperClaw agents SDK', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('WebSocket', MockWebSocket as any);
    vi.stubGlobal('crypto', {
      getRandomValues: (values: Uint8Array) => {
        values.fill(0xab);
        return values;
      },
      randomUUID: () => 'uuid-123',
    } as any);
  });

  it('buildAgentConfig passes opaque environment and secrets unchanged', () => {
    const { config } = buildAgentConfig(
      { foo: 'bar' },
      {
        env: { FOO: 'bar' },
        secrets: { APP_TOKEN: 'opaque' },
        command: ['echo', 'hello'],
        entrypoint: ['/bin/sh', '-c'],
        routes: { openclaw: { port: 18789, auth: false } },
        image: 'ghcr.io/hypercli/hypercli-openclaw:test',
        syncUid: 2000,
        syncGid: 2001,
      },
    );

    expect(config.config).toEqual({ foo: 'bar' });
    expect(config.env).toEqual({
      FOO: 'bar',
    });
    expect(config.secrets).toEqual({ APP_TOKEN: 'opaque' });
    expect(config.command).toEqual(['echo', 'hello']);
    expect(config.entrypoint).toEqual(['/bin/sh', '-c']);
    expect(config.routes).toEqual({ openclaw: { port: 18789, auth: false } });
    expect(config.image).toBe('ghcr.io/hypercli/hypercli-openclaw:test');
    expect(config.sync_uid).toBe(2000);
    expect(config.sync_gid).toBe(2001);
  });

  it.each([
    ['syncUid', -1],
    ['syncUid', 1.5],
    ['syncUid', Number.NaN],
    ['syncUid', 4_294_967_295],
    ['syncGid', -1],
    ['syncGid', 1.5],
    ['syncGid', Number.NaN],
    ['syncGid', 4_294_967_295],
  ] as const)('buildAgentConfig rejects invalid %s ownership', (field, value) => {
    expect(() => buildAgentConfig({}, { [field]: value })).toThrow(
      /must be an integer between 0 and 4294967294/,
    );
  });

  it('buildAgentConfig rejects nested launch fields in config', () => {
    expect(() => buildAgentConfig(
      { env: { FOO: 'bar' } },
      {},
    )).toThrow(/Launch settings must be top-level fields/);
  });

  it('buildAgentConfig does not interpret application config', () => {
    const { config } = buildAgentConfig(
      {
        agents: {
          defaults: {
            model: 'openai/gpt-5.4',
            heartbeat: {
              target: 'last',
            },
          },
        },
      },
      {},
    );

    expect(config.config).toEqual({
      agents: {
        defaults: {
          model: 'openai/gpt-5.4',
          heartbeat: {
            target: 'last',
          },
        },
      },
    });
  });

  it('buildOpenClawDesktopRoute returns the desktop leg route', () => {
    expect(buildOpenClawDesktopRoute()).toEqual({
      desktop: { port: 3000, auth: true, prefix: 'desktop' },
    });
    expect(buildOpenClawDesktopRoute({ desktopPort: 3999, desktopAuth: false, desktopPrefix: 'ui' })).toEqual({
      desktop: { port: 3999, auth: false, prefix: 'ui' },
    });
  });

  it('buildOpenClawTrustedProxiesEnv returns the trusted-proxy replacement env', () => {
    expect(buildOpenClawTrustedProxiesEnv(['10.0.0.0/8', ' 127.0.0.1 '])).toEqual({
      OPENCLAW_TRUSTED_PROXIES: '10.0.0.0/8,127.0.0.1',
    });
  });

  it('openclaw_acp launch defaults routes when omitted', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
      hostname: 'agent.dev.hypercli.com',
      routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.createAgent('openclaw_acp', { name: 'test-agent', dryRun: true });

    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      image: DEFAULT_OPENCLAW_IMAGE,
      sync_root: '/home/node',
      sync_exclude: expect.arrayContaining([
        'shared/**',
        '.openclaw/npm/**/node_modules/**',
      ]),
      env: expect.objectContaining({
        HYPER_WORKSPACES_DIR: '/home/node/shared',
        OPENCLAW_CRON_ENABLED: '1',
        OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN: '*',
      }),
      routes: {},
    }), { retries: 1 });
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_WORKSPACES_BOOT_SYNC');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_WORKSPACES_SYNC_READY_ONLY');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_API_BASE');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('OPENCLAW_TRUSTED_PROXIES');
    // Model env defaults are image-owned; the SDK never injects
    // HYPER_MODELS / HYPER_EMBEDDING_MODELS at create time.
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_MODELS');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_EMBEDDING_MODELS');
  });

  it('openclaw_acp launch passes caller routes through untouched', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.createAgent('openclaw_acp', { name: 'test-agent', routes: {}, dryRun: true });

    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      image: DEFAULT_OPENCLAW_IMAGE,
      sync_root: '/home/node',
      sync_exclude: expect.arrayContaining([
        'shared/**',
        '.openclaw/npm/**/node_modules/**',
      ]),
      env: expect.objectContaining({
        HYPER_WORKSPACES_DIR: '/home/node/shared',
        OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN: '*',
      }),
      routes: {},
    }), { retries: 1 });
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_WORKSPACES_BOOT_SYNC');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_WORKSPACES_SYNC_READY_ONLY');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('OPENCLAW_TRUSTED_PROXIES');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_MODELS');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_EMBEDDING_MODELS');
  });

  it('openclaw launch accepts explicit desktop env and routes', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
      launch_config: {
        image: DEFAULT_OPENCLAW_IMAGE,
        env: { HYPER_DESKTOP_ENABLED: '1' },
        routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
      },
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    const agent = await deployments.createAgent('openclaw_acp', {
      name: 'test-agent', dryRun: true,
      env: { HYPER_DESKTOP_ENABLED: '1' },
      openClawRoutes: { includeDesktop: true },
    });

    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      runtime: 'openclaw_acp',
      image: DEFAULT_OPENCLAW_IMAGE,
      sync_root: '/home/node',
      sync_exclude: expect.arrayContaining([
        'shared/**',
        '.openclaw/npm/**/node_modules/**',
      ]),
      runtime_scopes: DEFAULT_AGENT_RUNTIME_SCOPES,
      env: expect.objectContaining({
        HYPER_WORKSPACES_DIR: '/home/node/shared',
        OPENCLAW_CRON_ENABLED: '1',
        HYPER_DESKTOP_ENABLED: '1',
      }),
      routes: {
        desktop: desktopRoute(),
      },
    }), { retries: 1 });
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('OPENCLAW_TRUSTED_PROXIES');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_MODELS');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_EMBEDDING_MODELS');
    expect(agent).toBeInstanceOf(Agent);
  });

  it('openclaw_acp launch passes caller model env through without injection', async () => {
    // HYPER_MODELS / HYPER_EMBEDDING_MODELS defaults are image-owned
    // (CI/Pulumi build args); caller env is the only per-launch override.
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.createAgent('openclaw_acp', {
      name: 'test-agent', dryRun: true,
      env: { HYPER_MODELS: 'custom-model' },
    });

    expect(post.mock.calls[0]?.[1].env).toMatchObject({ HYPER_MODELS: 'custom-model' });
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_EMBEDDING_MODELS');
  });

  it('openclaw_acp launch accepts memory index launch options', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
      launch_config: {
        env: {},
        routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
      },
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.createAgent('openclaw_acp', {
      name: 'test-agent',
      dryRun: true,
      memoryIndex: {
        onSessionStart: true,
        onSearch: true,
        watch: true,
        watchDebounceMs: 60000,
        intervalMinutes: 120,
      },
    });

    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      env: expect.objectContaining({
        OPENCLAW_MEMORY_SEARCH_SYNC_ON_SESSION_START: '1',
        OPENCLAW_MEMORY_SEARCH_SYNC_ON_SEARCH: '1',
        OPENCLAW_MEMORY_SEARCH_SYNC_WATCH: '1',
        OPENCLAW_MEMORY_SEARCH_SYNC_WATCH_DEBOUNCE_MS: '60000',
        OPENCLAW_MEMORY_SEARCH_SYNC_INTERVAL_MINUTES: '120',
      }),
    }), { retries: 1 });
  });

  it('openclaw_acp launch accepts cron launch options', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    expect(buildOpenClawCronEnv()).toEqual({ OPENCLAW_CRON_ENABLED: '1' });
    expect(buildOpenClawCronEnv(true)).toEqual({ OPENCLAW_CRON_ENABLED: '1' });

    await deployments.createAgent('openclaw_acp', {
      name: 'test-agent',
      dryRun: true,
      cronEnabled: false,
    });

    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      env: expect.objectContaining({
        OPENCLAW_CRON_ENABLED: '0',
      }),
    }), { retries: 1 });
  });

  it('openclaw_acp launch accepts workspace sync launch options', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.createAgent('openclaw_acp', {
      name: 'test-agent',
      dryRun: true,
      workspacesSync: {
        readyOnly: false,
        workspace: 'team-knowledge',
      },
    });

    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      env: expect.objectContaining({
        HYPER_WORKSPACES_DIR: '/home/node/shared',
        HYPER_WORKSPACES_SYNC_WORKSPACE: 'team-knowledge',
      }),
    }), { retries: 1 });
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_WORKSPACES_BOOT_SYNC');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_WORKSPACES_SYNC_READY_ONLY');
  });

  it('openclaw_acp launch lets explicit HYPER_API_BASE override the derived product API base', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.createAgent('openclaw_acp', {
      name: 'test-agent',
      dryRun: true,
      env: { HYPER_API_BASE: 'https://api.override.test' },
    });

    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      env: expect.objectContaining({
        HYPER_API_BASE: 'https://api.override.test',
      }),
    }), { retries: 1 });
  });

  it('openclaw_acp launch preserves an explicit Workspaces directory override', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.createAgent('openclaw_acp', {
      name: 'test-agent',
      dryRun: true,
      env: { HYPER_WORKSPACES_DIR: '/home/node/custom-shared' },
    });

    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      env: expect.objectContaining({
        HYPER_WORKSPACES_DIR: '/home/node/custom-shared',
      }),
    }), { retries: 1 });
  });

  it('openclaw_acp launch can disable workspace sync env defaults', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.createAgent('openclaw_acp', { name: 'test-agent', workspacesSync: false, dryRun: true });

    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_WORKSPACES_DIR');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_WORKSPACES_BOOT_SYNC');
    expect(post.mock.calls[0]?.[1].env).not.toHaveProperty('HYPER_WORKSPACES_SYNC_READY_ONLY');
  });

  it('openclaw_acp launch replaces a caller-provided origin list with the wildcard', async () => {
    // The wildcard is the only value that lands reliably across desktop and
    // console surfaces; the SDK owns this env and never merges caller values.
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
    });
    vi.stubGlobal('location', { origin: 'https://console.hypercli.com' });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    try {
      await deployments.createAgent('openclaw_acp', {
        name: 'test-agent',
        dryRun: true,
        env: { OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN: 'https://old.hypercli.com' },
      });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      env: expect.objectContaining({
        OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN: '*',
      }),
    }), { retries: 1 });
  });

  it('openclaw_acp launch defaults the control-UI origin env to the wildcard', async () => {
    const post = vi.fn().mockResolvedValue({
      runtime: 'openclaw_acp',
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
    });
    const deployments = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.createAgent('openclaw_acp', { name: 'test-agent', dryRun: true });

    expect(post.mock.calls[0]?.[1].env).toHaveProperty('OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN', '*');
  });

  it('start starts without patching launch config', async () => {
    const patch = vi.fn();
    const post = vi.fn().mockResolvedValue({
      id: 'agent-openclaw',
      user_id: 'user-1',
      state: 'starting',
      hostname: 'agent.dev.hypercli.com',
      routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
    });
    const deployments = new Deployments(
      { patch, post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await deployments.start('agent-123');

    expect(patch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith('/deployments/agent-123/start', undefined, { retries: 1 });
  });

  it('hydrates generic and OpenClaw agents correctly', () => {
    const generic = Agent.fromDict({
      id: 'agent-1',
      user_id: 'user-1',
      state: 'running',
      hostname: 'agent.dev.hyperclaw.app',
    });

    const openclaw = Agent.fromDict({
      id: 'agent-2',
      user_id: 'user-1',
      state: 'running',
      hostname: 'openclaw-agent2.dev.hyperclaw.app',
      routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
      gateway_token: 'must-not-hydrate',
      jwt_token: 'jwt-123',
      command: ['sleep', '3600'],
      entrypoint: ['/bin/sh', '-c'],
    });

    expect(generic.publicUrl).toBe('https://agent.dev.hyperclaw.app');
    expect(generic.desktopUrl).toBe('https://desktop-agent.dev.hyperclaw.app');
    expect(generic.shellUrl).toBeNull();
    expect(openclaw.command).toEqual(['sleep', '3600']);
    expect(openclaw.entrypoint).toEqual(['/bin/sh', '-c']);
  });

  it('Agent waitRunning still delegates to Deployments.waitRunning', async () => {
    const deployments = new Deployments(
      { post: vi.fn(), get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );
    const ready = Agent.fromDict({
      id: 'agent-ready',
      user_id: 'user-1',
      state: 'running',
      routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
      hostname: 'agent-ready.hypercli.app',
    });
    vi.spyOn(deployments, 'waitRunning').mockResolvedValue(ready);

    const agent = Agent.fromDict({
      id: 'agent-ready',
      user_id: 'user-1',
      state: 'starting',
      launch_epoch: 10,
      routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
      hostname: 'agent-ready.hypercli.app',
    });
    (agent as any)._deployments = deployments;

    const result = await agent.waitRunning(42_000, 250);

    expect(deployments.waitRunning).toHaveBeenCalledWith('agent-ready', 42_000, 250, 10);
    expect(result).toBe(ready);
  });

  it('Agent waitRunning delegates to Deployments.waitRunning', async () => {
    const deployments = new Deployments(
      { post: vi.fn(), get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );
    const ready = Agent.fromDict({
      id: 'agent-ready',
      user_id: 'user-1',
      state: 'running',
    });
    vi.spyOn(deployments, 'waitRunning').mockResolvedValue(ready);

    const agent = Agent.fromDict({
      id: 'agent-ready',
      user_id: 'user-1',
      state: 'STARTING',
      launch_epoch: 10,
    });
    (agent as any)._deployments = deployments;

    const result = await agent.waitRunning(42_000, 250);

    expect(deployments.waitRunning).toHaveBeenCalledWith('agent-ready', 42_000, 250, 10);
    expect(result).toBe(ready);
  });

  it('create posts config and returns bound Agent', async () => {
    const post = vi.fn().mockResolvedValue({
      id: 'agent-1',
      user_id: 'user-1',
      state: 'starting',
      hostname: 'openclaw-pod-name.dev.hyperclaw.app',
      routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
    });
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hyperclaw.app');

    const agent = await agents.create({
      name: 'smoke',
      size: 'large',
      dryRun: true,
      command: ['nginx', '-g', 'daemon off;'],
      entrypoint: ['/docker-entrypoint.sh'],
      env: { FOO: 'bar' },
    });

    expect(post).toHaveBeenCalledWith(
      '/deployments',
      expect.objectContaining({
        name: 'smoke',
        size: 'large',
        dry_run: true,
        env: { FOO: 'bar' },
        command: ['nginx', '-g', 'daemon off;'],
        entrypoint: ['/docker-entrypoint.sh'],
      }),
      { retries: 1 },
    );
    expect(agent).toBeInstanceOf(Agent);
  });

  it('create posts only canonical meta.ui and hydrates it back onto the agent', async () => {
    const post = vi.fn().mockResolvedValue({
      id: 'agent-2',
      user_id: 'user-1',
      state: 'creating',
      hostname: 'openclaw-pod-name-2.dev.hyperclaw.app',
      routes: { openclaw: { port: 18789, auth: false, prefix: '' } },
      meta: {
        ui: {
          avatar: {
            image: 'data:image/png;base64,xyz',
            icon_index: 5,
          },
        },
      },
    });
    const agents = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hyperclaw.app',
    );
    const wait = vi.spyOn(agents, 'waitForState');

    const agent = await agents.create({
      name: 'meta-check',
      meta: {
        ui: {
          avatar: {
            image: 'data:image/png;base64,xyz',
            icon_index: 5,
          },
        },
      },
    });

    expect(post).toHaveBeenCalledWith(
      '/deployments',
      expect.objectContaining({
        name: 'meta-check',
        meta: {
          ui: {
            avatar: {
              image: 'data:image/png;base64,xyz',
              icon_index: 5,
            },
          },
        },
      }),
      { retries: 1 },
    );
    expect((post as any).mock.calls[0][1].meta.internal).toBeUndefined();
    expect((post as any).mock.calls[0][1].start).toBeUndefined();
    expect(agent.state).toBe('creating');
    expect(wait).not.toHaveBeenCalled();
  });

  it('list returns hydrated items', async () => {
    const get = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'agent-1',
          user_id: 'user-1',
          state: 'running',
        },
      ],
      budget: { total_cpu: 8 },
    });
    const agents = new Deployments({ post: vi.fn(), get, delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hyperclaw.app');

    const result = await agents.list();

    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(Agent);
  });

  it('exec mints a token, sends one exact frame, and waits for a normal close', async () => {
    const sockets = stubOneShotWebSocket([
      JSON.stringify({
        event: 'agent_exec_result',
        ok: true,
        exit_code: 7,
        stdout: 'preview\n',
        stderr: 'warning\n',
      }),
    ]);
    const post = vi.fn().mockResolvedValue(operationToken('agent-1', 'exec'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    const result = await agents.exec('agent-1', ['ls', '  exact argument  '], { timeout: 20, dryRun: true });

    expect(post).toHaveBeenCalledWith('/deployments/agent-1/exec/token');
    expect(sockets[0]?.url).toBe('wss://socket.example.test/product/ws/exec/agent-1?token=jwt-exec');
    expect(JSON.parse(sockets[0]?.sent[0] ?? '')).toEqual({
      command: ['ls', '  exact argument  '],
      timeout: 20,
      dry_run: true,
    });
    expect(result.exitCode).toBe(7);
    expect(result.stdout).toBe('preview\n');
    expect(result.stderr).toBe('warning\n');
  });

  it('exec forwards buffered stdin as base64 and preserves the result', async () => {
    const sockets = stubOneShotWebSocket([
      JSON.stringify({
        event: 'agent_exec_result',
        ok: true,
        exit_code: 0,
        stdout: '5\n',
        stderr: '',
      }),
    ]);
    const post = vi.fn().mockResolvedValue(operationToken('agent-1', 'exec'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    const result = await agents.exec('agent-1', ['sh', '-c', 'cat | wc -c'], { stdin: 'hello' });

    expect(JSON.parse(sockets[0]?.sent[0] ?? '')).toEqual({
      command: ['sh', '-c', 'cat | wc -c'],
      timeout: 30,
      dry_run: false,
      stdin: 'aGVsbG8=',
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('5\n');
  });

  it('exec accepts Uint8Array stdin unchanged', async () => {
    const sockets = stubOneShotWebSocket([
      JSON.stringify({
        event: 'agent_exec_result',
        ok: true,
        exit_code: 0,
        stdout: '',
        stderr: '',
      }),
    ]);
    const post = vi.fn().mockResolvedValue(operationToken('agent-1', 'exec'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await agents.exec('agent-1', ['tee'], { stdin: new Uint8Array([0, 1, 254, 255]) });

    // Standard (padded) base64 keeps binary bytes intact across the JSON frame.
    expect(JSON.parse(sockets[0]?.sent[0] ?? '').stdin).toBe(
      Buffer.from([0, 1, 254, 255]).toString('base64'),
    );
  });

  it('exec rejects oversized stdin before token mint', async () => {
    const post = vi.fn();
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await expect(
      agents.exec('agent-1', ['cat'], { stdin: new Uint8Array(AGENT_EXEC_STDIN_MAX_BYTES + 1) }),
    ).rejects.toThrow(`${AGENT_EXEC_STDIN_MAX_BYTES}`);
    expect(post).not.toHaveBeenCalled();
  });

  it('exec omits the stdin key when no stdin is given', async () => {
    const sockets = stubOneShotWebSocket([
      JSON.stringify({
        event: 'agent_exec_result',
        ok: true,
        exit_code: 0,
        stdout: '',
        stderr: '',
      }),
    ]);
    const post = vi.fn().mockResolvedValue(operationToken('agent-1', 'exec'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await agents.exec('agent-1', ['true']);

    expect(JSON.parse(sockets[0]?.sent[0] ?? '')).toEqual({
      command: ['true'],
      timeout: 30,
      dry_run: false,
    });
  });

  it('exec wraps one-shot websocket connection failures', async () => {
    class FailingWebSocket {
      public onopen: (() => void) | null = null;
      public onmessage: ((event: { data: unknown }) => void) | null = null;
      public onerror: ((event: unknown) => void) | null = null;
      public onclose: ((event: { code: number; reason: string }) => void) | null = null;
      public close = vi.fn();

      constructor(public readonly url: string) {
        queueMicrotask(() => {
          this.onerror?.({});
          this.onclose?.({ code: 1006, reason: '' });
        });
      }

      send() {
        throw new Error('send should not happen before open');
      }
    }
    vi.stubGlobal('WebSocket', FailingWebSocket as any);
    const post = vi.fn().mockResolvedValue(operationToken('agent-1', 'exec'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await expect(agents.exec('agent-1', ['true'])).rejects.toThrow(
      'Agent exec WebSocket connection failed',
    );
    expect(post).toHaveBeenCalledWith('/deployments/agent-1/exec/token');
  });

  it.each([
    'pwd',
    [],
    [''],
    ['pwd', 'bad\0arg'],
    ['x'.repeat(65_537)],
  ])('rejects noncanonical exec argv before token mint', async (command) => {
    const post = vi.fn();
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await expect(agents.exec('agent-1', command as string[])).rejects.toThrow('argv list');
    expect(post).not.toHaveBeenCalled();
  });

  it('metrics sends no application frame and returns one strict result after close', async () => {
    const sockets = stubOneShotWebSocket([
      JSON.stringify({
        event: 'agent_metrics_result',
        ok: true,
        cpu: '25m',
        memory: '128Mi',
        timestamp: 7,
      }),
    ]);
    const post = vi.fn().mockResolvedValue(operationToken('agent-1', 'metrics'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await expect(agents.metrics('agent-1')).resolves.toEqual({
      event: 'agent_metrics_result',
      ok: true,
      cpu: '25m',
      memory: '128Mi',
      timestamp: 7,
    });
    expect(post).toHaveBeenCalledWith('/deployments/agent-1/metrics/token');
    expect(sockets[0]?.sent).toEqual([]);
  });

  it.each([
    ['binary result', [new Uint8Array([1])], 1000, '', 'non-text', true],
    ['invalid JSON', ['not-json'], 1000, '', 'invalid JSON', true],
    ['extra result', ['{}', '{}'], 1000, '', 'more than one', true],
    ['policy close', [], 4409, 'Agent is busy', '4409: Agent is busy', false],
  ])('rejects metrics %s', async (_label, frames, closeCode, closeReason, message, closes) => {
    const sockets = stubOneShotWebSocket(
      frames as unknown[],
      closeCode as number,
      closeReason as string,
    );
    const post = vi.fn().mockResolvedValue(operationToken('agent-1', 'metrics'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await expect(agents.metrics('agent-1')).rejects.toThrow(message as string);
    if (closes) expect(sockets[0]?.close).toHaveBeenCalledWith(1008, expect.any(String));
  });

  it('surfaces an exact exec error result', async () => {
    stubOneShotWebSocket([
      JSON.stringify({ event: 'agent_exec_result', ok: false, error: 'output limit exceeded' }),
    ]);
    const post = vi.fn().mockResolvedValue(operationToken('agent-1', 'exec'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await expect(agents.exec('agent-1', ['yes'])).rejects.toThrow('output limit exceeded');
  });

  it('rejects legacy jwt-only operation token responses', async () => {
    const sockets = stubOneShotWebSocket([
      JSON.stringify({
        event: 'agent_metrics_result',
        ok: true,
        cpu: '25m',
        memory: '128Mi',
        timestamp: 7,
      }),
    ]);
    const { token, ...legacy } = operationToken('agent-1', 'metrics');
    const post = vi.fn().mockResolvedValue({ ...legacy, jwt: token });
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await expect(agents.metrics('agent-1')).rejects.toThrow('invalid Agent metrics token');
    expect(sockets).toHaveLength(0);
  });

  it('rejects a noncanonical operation token before websocket connect', async () => {
    const token = operationToken('agent-1', 'metrics');
    token.ws_url += '?jwt=already-present';
    const connect = vi.fn();
    class UnexpectedWebSocket {
      constructor(url: string) {
        connect(url);
      }
    }
    vi.stubGlobal('WebSocket', UnexpectedWebSocket as any);
    const post = vi.fn().mockResolvedValue(token);
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.hypercli.com');

    await expect(agents.metrics('agent-1')).rejects.toThrow('invalid Agent metrics token');
    expect(connect).not.toHaveBeenCalled();
  });

  it('shellToken and shellConnect use the authenticated token response URL', async () => {
    const post = vi.fn().mockResolvedValue(shellToken('/bin/sh', 'jwt-abc'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    const token = await agents.shellToken('agent-1', '/bin/sh');
    const ws = await agents.shellConnect('agent-1', '/bin/sh');

    expect(token.token).toBe('jwt-abc');
    expect(post).toHaveBeenNthCalledWith(1, '/deployments/agent-1/shell/token', {
      shell: '/bin/sh',
    });
    expect(post).toHaveBeenNthCalledWith(2, '/deployments/agent-1/shell/token', {
      shell: '/bin/sh',
    }, {
      retries: 3,
      retryStatuses: [429, 502, 503, 504],
      timeout: 4_000,
      signal: expect.any(AbortSignal),
    });
    expect((ws as any).url).toBe('wss://socket.example.test/product/ws/shell/agent-1?token=jwt-abc&shell=%2Fbin%2Fsh');
    expect(ws.binaryType).toBe('arraybuffer');
  });

  it('shellConnect defaults to websocket shells without exec probing', async () => {
    const post = vi.fn().mockResolvedValue(shellToken('/bin/bash', 'jwt-bash'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    const ws = await agents.shellConnect('agent-1');

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/deployments/agent-1/shell/token', {
      shell: '/bin/bash',
    }, {
      retries: 3,
      retryStatuses: [429, 502, 503, 504],
      timeout: 4_000,
      signal: expect.any(AbortSignal),
    });
    expect((ws as any).url).toBe('wss://socket.example.test/product/ws/shell/agent-1?token=jwt-bash&shell=%2Fbin%2Fbash');
  });

  it('shellConnect bounds websocket opening and closes a stalled socket', async () => {
    vi.useFakeTimers();
    let pendingSocketClose: ReturnType<typeof vi.fn> | null = null;
    class PendingWebSocket {
      public readonly url: string;
      public binaryType = 'blob';
      public onopen: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      public onclose: ((event: { reason?: string }) => void) | null = null;
      public close = vi.fn();

      constructor(public readonly url: string) {
        this.url = url;
        pendingSocketClose = this.close;
      }
    }
    vi.stubGlobal('WebSocket', PendingWebSocket as any);
    const post = vi.fn().mockResolvedValue(shellToken('/bin/bash', 'jwt-bash'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    const connection = agents.shellConnect('agent-1', '/bin/bash', { openTimeoutMs: 100 });
    const rejection = expect(connection).rejects.toThrow('Shell connection timed out');
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(pendingSocketClose).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('shellConnect bounds the complete token operation', async () => {
    vi.useFakeTimers();
    const post = vi.fn().mockReturnValue(new Promise(() => undefined));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    const connection = agents.shellConnect('agent-1', '/bin/bash', { tokenTimeoutMs: 100 });
    const rejection = expect(connection).rejects.toThrow('Shell token request timed out');
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    vi.useRealTimers();
  });

  it('shellConnect bounds agent-name resolution within the token deadline', async () => {
    vi.useFakeTimers();
    const get = vi.fn().mockReturnValue(new Promise(() => undefined));
    const post = vi.fn();
    const agents = new Deployments({ post, get, delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    const connection = agents.shellConnect('friendly-name', '/bin/bash', { tokenTimeoutMs: 100 });
    const rejection = expect(connection).rejects.toThrow('Shell token request timed out');
    await vi.advanceTimersByTimeAsync(100);
    await rejection;

    expect(post).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledWith('/deployments', undefined, {
      signal: expect.any(AbortSignal),
    });
    expect((get.mock.calls[0][2] as { signal: AbortSignal }).signal.aborted).toBe(true);
    vi.useRealTimers();
  });

  it('shellConnect does not mint a second credential when the requested shell fails', async () => {
    const post = vi.fn().mockRejectedValue(new APIError(422, '/bin/bash not found'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    await expect(agents.shellConnect('agent-1')).rejects.toThrow('/bin/bash not found');

    expect(post).toHaveBeenCalledTimes(1);
  });

  it('shellConnect retains a close reason after websocket error', async () => {
    class ShellAwareWebSocket {
      public binaryType = 'blob';
      public onopen: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      public onclose: ((event: { reason?: string }) => void) | null = null;
      public close = vi.fn();

      constructor(public readonly url: string) {
        queueMicrotask(() => {
          this.onerror?.();
          this.onclose?.({ reason: '/bin/bash not found' });
        });
      }
    }
    vi.stubGlobal('WebSocket', ShellAwareWebSocket as any);
    const post = vi.fn().mockResolvedValue(shellToken('/bin/bash', 'jwt-bash'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    await expect(agents.shellConnect('agent-1')).rejects.toThrow('/bin/bash not found');

    expect(post).toHaveBeenCalledTimes(1);
  });

  it('shellConnect retains close metadata when the websocket closes before opening', async () => {
    class ClosingWebSocket {
      public binaryType = 'blob';
      public onopen: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      public onclose: ((event: { code: number; reason: string }) => void) | null = null;
      public close = vi.fn();

      constructor(public readonly url: string) {
        queueMicrotask(() => this.onclose?.({ code: 4403, reason: 'forbidden' }));
      }
    }
    vi.stubGlobal('WebSocket', ClosingWebSocket as any);
    const post = vi.fn().mockResolvedValue(shellToken('/bin/sh', 'jwt-sh'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    const error = await agents.shellConnect('agent-1', '/bin/sh').catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      message: 'WebSocket closed before opening: forbidden',
      closeCode: 4403,
      closeReason: 'forbidden',
    });
  });

  it('shellConnect aborts and closes a pending websocket', async () => {
    let pendingSocketClose: ReturnType<typeof vi.fn> | null = null;
    class PendingWebSocket {
      public binaryType = 'blob';
      public onopen: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      public onclose: ((event: { reason?: string }) => void) | null = null;
      public close = vi.fn();

      constructor(public readonly url: string) {
        pendingSocketClose = this.close;
      }
    }
    vi.stubGlobal('WebSocket', PendingWebSocket as any);
    const post = vi.fn().mockResolvedValue(shellToken('/bin/bash', 'jwt-bash'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');
    const controller = new AbortController();

    const connection = agents.shellConnect('agent-1', '/bin/bash', { signal: controller.signal });
    const rejection = expect(connection).rejects.toThrow('Shell connection cancelled');
    await vi.waitFor(() => expect(pendingSocketClose).not.toBeNull());
    controller.abort();

    await rejection;
    expect(pendingSocketClose).toHaveBeenCalledTimes(1);
    await expect(connection).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('shellConnect does not retry another shell after a network failure', async () => {
    const post = vi.fn().mockRejectedValue(new Error('network unavailable'));
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    await expect(agents.shellConnect('agent-1')).rejects.toThrow('network unavailable');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['empty', ''],
    ['plain-text', 'temporarily unavailable'],
  ])('HTTPClient retries an explicitly configured %s transient response', async (_, body) => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(body, {
        status: 503,
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'token-ready' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new HTTPClient('https://api.agents.dev.hypercli.com', 'sk-hyper-test');

    const result = await client.post<{ token: string }>('/deployments/agent-1/shell/token', {}, {
      retries: 2,
      backoff: 0,
      retryStatuses: [503],
    });

    expect(result.token).toBe('token-ready');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.stubGlobal('fetch', originalFetch);
  });

  it('HTTPClient does not replay a POST when its response body times out', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => Promise.resolve({
      status: 200,
      statusText: 'OK',
      json: () => new Promise((_, reject) => {
        const signal = init?.signal as AbortSignal;
        const rejectOnAbort = () => {
          const error = new Error('Response body timed out');
          error.name = 'AbortError';
          reject(error);
        };
        if (signal.aborted) rejectOnAbort();
        else signal.addEventListener('abort', rejectOnAbort, { once: true });
      }),
    } as Response));
    vi.stubGlobal('fetch', fetchMock);
    const client = new HTTPClient('https://api.agents.dev.hypercli.com', 'sk-hyper-test', 10);

    await expect(client.post('/deployments/agent-1/shell/token', {})).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'Request timed out after 10ms',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.stubGlobal('fetch', originalFetch);
  });

  it('HTTPClient normalizes lower-level transport timeouts', async () => {
    const originalFetch = globalThis.fetch;
    const transportError = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'UND_ERR_CONNECT_TIMEOUT' },
    });
    const fetchMock = vi.fn().mockRejectedValue(transportError);
    vi.stubGlobal('fetch', fetchMock);
    const client = new HTTPClient('https://api.agents.dev.hypercli.com', 'sk-hyper-test');

    try {
      await expect(client.post('/deployments/agent-1/stop', undefined, { retries: 1 })).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'Request timed out',
        cause: transportError,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
  });

  it('HTTPClient preserves an external abort that wins the timeout race', async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const requestSignal = init?.signal as AbortSignal;
      const rejectLater = () => setTimeout(() => reject(requestSignal.reason), 20);
      if (requestSignal.aborted) rejectLater();
      else requestSignal.addEventListener('abort', rejectLater, { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new HTTPClient('https://api.agents.dev.hypercli.com', 'sk-hyper-test', 10);
    const controller = new AbortController();
    const cancellation = new Error('caller cancelled the request');

    try {
      const result = expect(client.post('/deployments/agent-1/stop', undefined, {
        retries: 1,
        signal: controller.signal,
      })).rejects.toBe(cancellation);
      controller.abort(cancellation);
      await vi.runAllTimersAsync();
      await result;
    } finally {
      vi.useRealTimers();
      vi.stubGlobal('fetch', originalFetch);
    }
  });

  it('logsConnect uses configured agents websocket base', async () => {
    const post = vi.fn().mockResolvedValue({
      agent_id: 'agent-1',
      token: 'logs-token',
      expires_at: '2026-09-09T00:00:00Z',
      ws_url: 'wss://api.agents.dev.hypercli.com/ws/logs/agent-1',
    });
    const agents = new Deployments({ post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any, 'sk-hyper-test', 'https://api.dev.hypercli.com');

    const ws = await agents.logsConnect('agent-1', { container: 'reef', tailLines: 400 });

    expect(post).toHaveBeenCalledWith('/deployments/agent-1/logs/token');
    expect((ws as any).url).toBe('wss://api.agents.dev.hypercli.com/ws/logs/agent-1?token=logs-token&container=reef&tail_lines=400');
  });

  it('file operations mint fresh credentials and use the direct Reef API', async () => {
    expect(AGENT_FILE_MAX_BYTES).toBe(250 * 1024 * 1024);
    expect(AGENT_FILE_WRITE_MAX_BYTES).toBe(100 * 1024 * 1024);
    expect(AGENT_FILE_TRANSFER_CHUNK_BYTES).toBe(64 * 1024);
    expect(AGENT_FILE_OPERATION_TIMEOUT_MS).toBe(300_000);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect((init?.headers as Headers).get('Authorization')).toBe('Bearer reef-token');
      expect(init?.redirect).toBe('error');
      if (url === 'https://agent.example.test/_reef/directories') {
        return new Response(JSON.stringify({
          type: 'directory',
          directories: [
            { name: '.openclaw', path: '.openclaw/', type: 'directory' },
            { name: 'workspace', path: 'workspace/', type: 'directory' },
          ],
          files: [{ name: 'AGENTS.md', path: 'AGENTS.md', type: 'file' }],
        }), { status: 200 });
      }
      if (url === 'https://agent.example.test/_reef/directories/workspace') {
        return new Response(JSON.stringify({
          type: 'directory',
          directories: [{ name: 'dir', path: 'workspace/dir/', type: 'directory' }],
          files: [{ name: 'a.txt', path: 'workspace/a.txt', type: 'file' }],
        }), { status: 200 });
      }
      if (url === 'https://agent.example.test/_reef/files/workspace/a.txt' && !init?.method) {
        return new Response(new Uint8Array([104, 101, 108, 108, 111]), { status: 200 });
      }
      if (url === 'https://agent.example.test/_reef/files/workspace/a.txt' && init?.method === 'PUT') {
        expect(init.body).toBeInstanceOf(Uint8Array);
        return new Response(JSON.stringify({ status: 'ok', target: 'pod' }), { status: 200 });
      }
      if (url === 'https://agent.example.test/_reef/files/workspace/a.txt' && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ status: 'ok', target: 'pod' }), { status: 200 });
      }
      if (url === 'https://agent.example.test/_reef/directories/.openclaw') {
        return new Response(JSON.stringify({
          type: 'directory',
          prefix: '.openclaw/',
          directories: [{ name: 'workspace', path: '.openclaw/workspace/', type: 'directory' }],
          files: [{ name: 'openclaw.json', path: '.openclaw/openclaw.json', type: 'file' }],
        }), { status: 200 });
      }
      if (url === 'https://agent.example.test/_reef/files/.openclaw' && !init?.method) {
        return new Response(JSON.stringify({
          type: 'directory',
          prefix: '.openclaw/',
          directories: [{ name: 'workspace', path: '.openclaw/workspace/', type: 'directory' }],
          files: [{ name: 'openclaw.json', path: '.openclaw/openclaw.json', type: 'file' }],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock as any);

    const post = vi.fn().mockResolvedValue({
      url: 'https://agent.example.test/_reef',
      token: 'reef-token',
      expires_at: '2026-08-15T00:05:00Z',
    });

    const agents = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    const rootEntries = await agents.filesList('agent-1');
    const entries = await agents.filesList('agent-1', 'workspace');
    const hiddenEntries = await agents.filesList('agent-1', '.openclaw');
    const content = await agents.fileRead('agent-1', 'workspace/a.txt');
    const writeResult = await agents.fileWrite('agent-1', 'workspace/a.txt', 'payload');
    const deleteResult = await agents.fileDelete('agent-1', 'workspace/a.txt');

    expect(rootEntries).toEqual([
      { name: '.openclaw', path: '.openclaw/', type: 'directory' },
      { name: 'workspace', path: 'workspace/', type: 'directory' },
      { name: 'AGENTS.md', path: 'AGENTS.md', type: 'file' },
    ]);
    expect(entries).toEqual([
      { name: 'dir', path: 'workspace/dir/', type: 'directory' },
      { name: 'a.txt', path: 'workspace/a.txt', type: 'file' },
    ]);
    expect(hiddenEntries).toEqual([
      { name: 'workspace', path: '.openclaw/workspace/', type: 'directory' },
      { name: 'openclaw.json', path: '.openclaw/openclaw.json', type: 'file' },
    ]);
    expect(content).toBe('hello');
    expect(writeResult).toEqual({ status: 'ok', target: 'pod' });
    expect(deleteResult).toEqual({ status: 'ok', target: 'pod' });
    expect(JSON.parse(await agents.fileRead('agent-1', '.openclaw')).type).toBe('directory');
    await expect(
      agents.fileWriteBytes('agent-1', 'workspace/too-large.bin', new Uint8Array(AGENT_FILE_WRITE_MAX_BYTES + 1)),
    ).rejects.toThrow('100 MiB');
    await expect(agents.filesList('agent-1', '/')).rejects.toThrow('sync root');
    await expect(agents.fileWrite('agent-1', '/etc/hosts', 'blocked')).rejects.toThrow('sync root');
    await expect(agents.fileDelete('agent-1', '/etc/hosts')).rejects.toThrow('sync root');
    expect(post).toHaveBeenCalledTimes(7);
    expect(post).toHaveBeenCalledWith('/deployments/agent-1/files/token', undefined, {
      redirect: 'error',
    });
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('/deployments/'))).toBe(true);
  });

  it('oversized file writes fail fast before any HTTP traffic', async () => {
    // Cloudflare's edge caps request bodies on the agent hostname at 100 MB,
    // so the SDK must reject oversized writes without minting a token or
    // touching the network.
    const fetchMock = vi.fn(async () => {
      throw new Error('fetch must not be called for oversized writes');
    });
    vi.stubGlobal('fetch', fetchMock as any);
    const post = vi.fn();

    const agents = new Deployments(
      { post, get: vi.fn(), delete: vi.fn(), apiKey: 'hyper_api_test' } as any,
      'sk-hyper-test',
      'https://api.dev.hypercli.com',
    );

    await expect(
      agents.fileWriteBytes('agent-1', 'workspace/too-large.bin', new Uint8Array(AGENT_FILE_WRITE_MAX_BYTES + 1)),
    ).rejects.toThrow('Agent file writes are limited to 100 MiB');
    expect(post).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
