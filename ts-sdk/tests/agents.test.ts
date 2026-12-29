import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_RUNTIME_INACTIVE_STATES,
  AGENT_TRANSITIONAL_STATES,
  Agent,
  CANONICAL_AGENT_STATES,
  agentConfigHasDesktop,
  buildAgentConfig,
  buildBrowserDesktopUrl,
  buildOpenClawTrustedProxiesEnv,
  type DeploymentEvent,
  Deployments,
  type RunnerPresenceEvent,
  getLaunchConfigValue,
  launchConfigHasDesktop,
  attachSlackRelayAgent,
  getSlackInstallStatus,
  isAgentRuntimeInactiveState,
  isAgentTransitionalState,
  listSlackDirectoryConversations,
  listSlackDirectoryUsers,
  startSlackOAuth,
} from '../src/agents.js';
import { HyperCLI } from '../src/client.js';
import { APIError } from '../src/errors.js';
import { HTTPClient } from '../src/http.js';

describe('Agents SDK', () => {
  it.each([
    [undefined, true],
    [null, true],
    [{ tags: ['local'], runner_id: null }, false],
    [{ tags: [], runner_id: 'runner-1' }, false],
  ])('reports hosted placement for runner %j', (runner, hosted) => {
    const agent = Agent.fromDict({ id: 'a', user_id: 'u', state: 'STOPPED', runner });
    expect(agent.isHosted).toBe(hosted);
  });

  const installReadySubscription = (deployments: Deployments) => {
    vi.spyOn(deployments, 'subscribe').mockImplementation(async (_handler, options = {}) => {
      await options.onReady?.();
      if (options.signal?.aborted) return;
      await new Promise<void>((resolve) => {
        options.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    });
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('parses requested size and rejects unknown wire sizes', () => {
    expect(Agent.fromDict({ id: 'agent-1', state: 'RUNNING', requested_size: 'large' }).requestedSize)
      .toBe('large');
    expect(() => Agent.fromDict({ id: 'agent-1', state: 'RUNNING', requested_size: 'huge' }))
      .toThrow('small, medium, large');
  });

  it('hydrates the private marker; only an explicit true is private', () => {
    expect(Agent.fromDict({ id: 'a', private: true, kind: 'agent' }).kind).toBe('agent');
    expect(Agent.fromDict({ id: 'a' }).kind).toBe('host');
    for (const kind of [null, 1, 'runner', 'agent']) expect(() => Agent.fromDict({ id: 'a', kind })).toThrow();
    expect(Agent.fromDict({ id: 'agent-1', state: 'RUNNING', private: true }).private).toBe(true);
    // An older Backend without the field hydrates as false, never undefined.
    expect(Agent.fromDict({ id: 'agent-2', state: 'RUNNING' }).private).toBe(false);
  });

  it('reads Atlas in lists and details without granting an ordinary slot', async () => {
    const atlas = {
      id: 'agent-123', state: 'STOPPED', requested_size: 'atlas', slot_type: 'atlas',
      meta: { persona: 'atlas' },
    };
    const ordinary = { id: 'other', handle: 'Atlas', requested_size: 'small', meta: { persona: 'atlas' } };
    const get = vi.fn()
      .mockResolvedValueOnce({ items: [ordinary, { ...atlas, id: 'undesignated', slot_type: undefined }, atlas] })
      .mockResolvedValueOnce(atlas)
      .mockResolvedValueOnce({ items: [], agent_slots: [{ size: 'atlas' }] });
    const deployments = new Deployments({ get } as unknown as HTTPClient, 'test', 'https://example.test/agents');
    const agents = await deployments.list();
    expect(agents.map(agent => [agent.requestedSize, agent.slotType])).toEqual([
      ['small', null], ['atlas', null], ['atlas', 'atlas'],
    ]);
    expect(agents[0]?.meta).toEqual({ persona: 'atlas' });
    expect(agents[2]?.meta).toEqual({ persona: 'atlas' });
    expect(await deployments.get(atlas.id)).toMatchObject({
      requestedSize: 'atlas', slotType: 'atlas', meta: { persona: 'atlas' },
    });
    expect(Agent.fromDict({ ...atlas, slot_type: null }).slotType).toBeNull();
    await expect(deployments.listWithCapacity()).rejects.toThrow('Agent slot size');
  });

  it('rejects reserved sizes before create, resolution or patch', async () => {
    const http = { get: vi.fn(), post: vi.fn(), patch: vi.fn() };
    const deployments = new Deployments(http as unknown as HTTPClient, 'test', 'https://example.test/agents');
    const reserved = { size: 'atlas' };
    const bound = Agent.fromDict({ id: 'agent-123', state: 'STOPPED' });
    bound._deployments = deployments;
    const writes = [
      () => deployments.create(reserved),
      () => deployments.create({ config: reserved, dryRun: true }),
      () => deployments.createAgent('openclaw_acp', { config: { size: '  Atlas ' } }),
      () => deployments.createAgent('opencode', { config: reserved, buzzEnabled: true }),
      () => deployments.update('lookup-by-name', reserved),
      () => deployments.update('lookup-by-name', { launchConfig: reserved }),
      () => deployments.resize('lookup-by-name', reserved),
      () => bound.update(reserved),
      () => bound.resize(reserved),
      () => bound.resize({ size: 'ATLAS' }),
    ];
    for (const write of writes) await expect(write()).rejects.toThrow("'atlas' size is reserved");
    expect(http.get).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();
    expect(http.patch).not.toHaveBeenCalled();

    const response = { id: bound.id, state: 'STOPPED' };
    http.post.mockResolvedValue(response);
    http.patch.mockResolvedValue(response);
    await deployments.create({ size: 'vm' });
    await bound.resize({ size: 'x-atlas' });
    expect(http.post.mock.calls[0][1].size).toBe('vm');
    expect(http.patch.mock.calls[0][1]).toEqual({ size: 'x-atlas' });
  });

  it.each([true, false])('posts once without a body and binds the Atlas receipt (created=%s)', async created => {
    const base = 'https://example.test/agents';
    const deployments = new Deployments(new HTTPClient(base, 'test'), 'test', base);
    const snapshot = {
      id: 'agent-123', state: 'STOPPED', requested_size: 'atlas', slot_type: 'atlas',
      meta: { persona: 'atlas' },
    };
    const fetch = vi.fn().mockResolvedValue(Response.json({ created, deployment: snapshot }));
    vi.stubGlobal('fetch', fetch);
    const result = await deployments.createAtlas();
    expect(result.created).toBe(created);
    expect(result.deployment).toBeInstanceOf(Agent);
    expect(result.deployment).toMatchObject({
      id: snapshot.id, slotType: 'atlas', meta: { persona: 'atlas' }, _deployments: deployments,
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${base}/deployments/atlas`, expect.objectContaining({
      method: 'POST', body: undefined,
    }));
  });

  it('preserves an Atlas conflict, including its saved ID, without fallback', async () => {
    const base = 'https://example.test/agents';
    const deployments = new Deployments(new HTTPClient(base, 'test'), 'test', base);
    const error = { detail: 'Storage provisioning conflict', saved_agent: { id: 'saved' } };
    const fetch = vi.fn().mockResolvedValue(Response.json(error, { status: 409 }));
    vi.stubGlobal('fetch', fetch);
    await expect(deployments.createAtlas()).rejects.toMatchObject({
      statusCode: 409, detail: error.detail, responseText: JSON.stringify(error),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([null, {}, { created: 1 }, { created: false, deployment: [] },
    { created: true, deployment: { id: ' ', state: 'STOPPED' } },
    { created: false, deployment: { id: 'saved' } },
  ])('rejects malformed Atlas receipts', async receipt => {
    const post = vi.fn().mockResolvedValue(receipt);
    const deployments = new Deployments({ post } as unknown as HTTPClient, 'test', 'https://example.test/agents');
    await expect(deployments.createAtlas()).rejects.toThrow('Invalid Atlas create response');
    expect(post).toHaveBeenCalledTimes(1);
  });

  const designatedId = '0194faba-4ed2-7000-8000-000000000001';
  it.each([
    ['agent', 'docker'], ['agent', 'process'], ['host', 'process'], [undefined, 'process'],
  ] as const)('checks private Runner placement for %s / %s', async (kind, executor) => {
    const post = vi.fn();
    const api = new Deployments({ post } as unknown as HTTPClient, 'test', 'https://example.test/agents');
    const options = { private: true, ...(kind ? { kind } : {}), executor,
      runner: kind ? { runnerId: designatedId } : { tags: ['local'] },
      ...(executor === 'docker' ? { image: 'example:1' } : { command: ['test'] }) };
    const legacy = { id: 'a', private: true, runner: { runner_id: designatedId, tags: ['local'] } };
    const row = { ...legacy, kind: kind ?? 'host', state: 'STOPPED', launch_config: { executor } };
    post.mockResolvedValueOnce(row);
    expect((await api.createAgent('generic', options)).kind).toBe(row.kind);
    expect(post.mock.calls[0][1]).toMatchObject({ private: true, executor });
    expect(post.mock.calls[0][1].kind).toBe(kind);
    expect(Agent.fromDict(legacy).kind).toBe('host');
    for (const bad of [
      { ...row, launch_config: { executor: executor === 'docker' ? 'process' : 'docker' } },
      { ...row, launch_config: { executor: null } }, { ...row, launch_config: {} },
      { ...legacy, kind: row.kind, executor }, { ...legacy, launch_config: { executor } },
      { ...row, runner: null }, { ...row, kind: row.kind === 'agent' ? 'host' : 'agent' },
      ...(kind ? [{ ...row, runner: { runner_id: crypto.randomUUID() } }] : []),
    ]) {
      post.mockResolvedValueOnce(bad);
      await expect(api.create(options)).rejects.toThrow();
    }
    expect(() => Agent.fromDict({ ...legacy, kind: row.kind })).toThrow();
  });
  it('rejects private hosted executors and missing Runner executors before POST', async () => {
    const post = vi.fn();
    const api = new Deployments({ post } as unknown as HTTPClient, 'test', 'https://example.test/agents');
    for (const kind of ['host', 'agent'] as const) {
      await expect(api.create({ private: true, kind, executor: 'process' })).rejects.toThrow();
      await expect(api.create({ private: true, kind, runner: { tags: ['local'] } })).rejects.toThrow();
      await expect(api.create({ private: true, kind, executor: 'process',
        runner: { runnerId: '', tags: ['local'] } })).rejects.toThrow();
    }
    expect(post).not.toHaveBeenCalled();
  });
  it.each([
    { used: false, deployment_id: null },
    { used: true, deployment_id: designatedId },
  ])('reads slot designation with one bodyless GET: $used', async status => {
    const base = 'https://example.test/agents';
    const deployments = new Deployments(new HTTPClient(base, 'test'), 'test', base);
    const fetch = vi.fn().mockResolvedValue(Response.json(status));
    vi.stubGlobal('fetch', fetch);
    await expect(deployments.isAtlasSlotUsed()).resolves.toBe(status.used);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${base}/deployments/atlas/slot`, expect.objectContaining({
      method: 'GET', body: undefined, redirect: 'manual',
    }));
  });

  it.each([null, {}, { used: false }, { used: false, deployment_id: designatedId },
    { used: true, deployment_id: null }, { used: true, deployment_id: 'not-a-uuid' },
    { used: 0, deployment_id: null },
  ])('rejects inconsistent or malformed Atlas slot status', async status => {
    const get = vi.fn().mockResolvedValue(status);
    const deployments = new Deployments({ get } as unknown as HTTPClient, 'test', 'https://example.test/agents');
    await expect(deployments.isAtlasSlotUsed()).rejects.toThrow('Invalid Atlas slot response');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('preserves an unsupported Atlas slot endpoint error', async () => {
    const base = 'https://example.test/agents';
    const deployments = new Deployments(new HTTPClient(base, 'test'), 'test', base);
    const fetch = vi.fn().mockResolvedValue(Response.json({ detail: 'Not Found' }, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    await expect(deployments.isAtlasSlotUsed()).rejects.toMatchObject({ statusCode: 404, detail: 'Not Found' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([null, 1, 99])('preserves informational Hyper-ACP version %s', version => {
    const agent = Agent.fromDict({ id: 'agent-1', state: 'RUNNING', hyper_acp_version: version });
    expect(agent.hyperAcpVersion).toBe(version);
    expect(agent.state).toBe('RUNNING');
    expect(Agent.fromDict({ id: 'legacy', state: 'RUNNING' }).hyperAcpVersion).toBeNull();
  });

  it('hydrates meta status separately from lifecycle state', () => {
    const agent = Agent.fromDict({
      id: 'agent-1',
      state: 'RUNNING',
      meta: {
        status: {
          status: 'error',
          cluster_id: 'cluster-1',
          namespace: 'prod-agent-example',
          observed_state: null,
          reason: 'missing_bound_pvc',
          message: 'bounded detail',
          observed_at: '2026-08-20T00:00:00Z',
        },
        other: 'preserved',
      },
    });

    expect(agent.state).toBe('RUNNING');
    expect(agent.meta?.status).toEqual({
      status: 'error',
      clusterId: 'cluster-1',
      namespace: 'prod-agent-example',
      observedState: null,
      reason: 'missing_bound_pvc',
      message: 'bounded detail',
      observedAt: '2026-08-20T00:00:00Z',
    });
    expect(agent.meta?.other).toBe('preserved');
  });

  it('hydrates archive prefix', () => {
    const agent = Agent.fromDict({
      id: 'agent-1',
      state: 'ARCHIVED',
      archive_prefix: 'backup-20260821/user-1/agent-1',
    });

    expect(agent.archivePrefix).toBe('backup-20260821/user-1/agent-1');
  });

  it('types import status deployment events', () => {
    const event: DeploymentEvent = {
      type: 'deployment.import_status',
      agent_id: 'agent-1',
      status: 'error',
      namespace: 'prod-agent-example',
      reason: 'missing_bound_pvc',
      message: 'PVC is absent',
      observed_at: '2026-08-20T00:00:00Z',
    };

    expect(event.type).toBe('deployment.import_status');
    if (event.type === 'deployment.import_status') {
      expect(event.status).toBe('error');
      expect(event.namespace).toBe('prod-agent-example');
      expect(event.reason).toBe('missing_bound_pvc');
    }
  });

  it('types runner presence deployment events and switches exhaustively', () => {
    const presence: RunnerPresenceEvent = {
      type: 'runner.presence',
      runner_id: 'runner-1',
      presence: 'connected',
      at: '2026-10-04T12:00:00Z',
    };
    const event: DeploymentEvent = presence;

    const label = (deploymentEvent: DeploymentEvent): string => {
      switch (deploymentEvent.type) {
        case 'deployment.transition':
          return deploymentEvent.agent_id;
        case 'deployment.import_status':
          return `${deploymentEvent.agent_id}:${deploymentEvent.status}`;
        case 'runner.presence':
          return `${deploymentEvent.runner_id}:${deploymentEvent.presence}:${deploymentEvent.at}`;
      }
    };

    expect(label(event)).toBe('runner-1:connected:2026-10-04T12:00:00Z');
  });

  it('keeps generic launch environment and secrets application-name blind', () => {
    const { config } = buildAgentConfig({}, {
      env: { SERVICE_TOKEN: 'opaque-env' },
      secrets: { CUSTOM_SERVICE_KEY: 'opaque-secret' },
    });
    expect(config.env).toEqual({ SERVICE_TOKEN: 'opaque-env' });
    expect(config.secrets).toEqual({ CUSTOM_SERVICE_KEY: 'opaque-secret' });
  });

  it('does not generate application secrets and rejects env/Secret collisions', () => {
    const { config } = buildAgentConfig();
    expect(config.secrets).toEqual({});
    expect(() => buildAgentConfig({}, {
      env: { TOKEN: 'plain' },
      secrets: { TOKEN: 'secret' },
    })).toThrow(/both env and secrets/);
  });

  it('preserves an explicit false restart setting and defaults an unspecified one to false', () => {
    const omitted = buildAgentConfig().config;
    const disabled = buildAgentConfig({}, {
      restart: false,
    }).config;

    expect(omitted.restart).toBe(false);
    expect(disabled.restart).toBe(false);
  });

  it('carries compose-shaped docker volumes and omits unset options', () => {
    const { config } = buildAgentConfig({}, {
      docker: { volumes: ['/data/datasets:/mnt/datasets:ro', '/srv/cache:/cache'] },
    });
    expect(config.docker).toEqual({ volumes: ['/data/datasets:/mnt/datasets:ro', '/srv/cache:/cache'] });
    expect(buildAgentConfig().config).not.toHaveProperty('docker');
  });

  it('maps explicit null and empty docker to a clearing null in the replacement contract', () => {
    // The complete config re-sent on update: null clears stored runner docker
    // options (the Backend treats provided-but-empty docker as absent).
    expect(buildAgentConfig({}, { docker: null }).config.docker).toBeNull();
    expect(buildAgentConfig({}, { docker: { volumes: [] } }).config.docker).toBeNull();
  });

  it('caps docker volumes like the backend wire model', () => {
    const volumes = Array.from({ length: 64 }, (_, index) => `/srv/${index}:/mnt/${index}`);
    expect(buildAgentConfig({}, { docker: { volumes } }).config.docker).toEqual({ volumes });
    expect(() => buildAgentConfig({}, { docker: { volumes: [...volumes, '/srv/extra:/mnt/extra'] } })).toThrow(/docker/);
  });

  it('rejects malformed docker volume entries', () => {
    for (const docker of [
      { volumes: ['relative:/cache'] },
      { volumes: ['/a:relative'] },
      { volumes: ['/a:/b:rw'] },
      { volumes: ['/a:/b:ro:extra'] },
      { volumes: ['/a'] },
      { volumes: [''] },
      { volumes: ['/a\0b:/c'] },
      { volumes: 'not-a-list' },
      { volumes: [], bridges: [] },
    ] as any[]) {
      expect(() => buildAgentConfig({}, { docker })).toThrow(/docker/);
    }
  });

  it('carries the runner executor and omits it when unset', () => {
    expect(buildAgentConfig({}, { executor: 'process' }).config.executor).toBe('process');
    expect(buildAgentConfig({}, { executor: 'docker' }).config.executor).toBe('docker');
    expect(buildAgentConfig().config).not.toHaveProperty('executor');
    // undefined and null both leave the stored executor alone.
    expect(buildAgentConfig({}, { executor: undefined }).config).not.toHaveProperty('executor');
  });

  it('rejects unknown executors and docker options on the process executor', () => {
    for (const executor of ['podman', '', 1] as any[]) {
      expect(() => buildAgentConfig({}, { executor })).toThrow(/executor/);
    }
    expect(
      () => buildAgentConfig({}, { executor: 'process', docker: { volumes: ['/a:/b'] } }),
    ).toThrow(/docker launch options/);
  });

  it('forwards executor to the create payload', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'agent-1', user_id: 'user-456', state: 'CREATING' });
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    await deployments.create({
      runtime: 'codex',
      executor: 'process',
      command: ['/usr/local/bin/hyper-acp'],
      runner: { tags: ['linux'] },
    });
    expect(post.mock.calls[0]?.[1]).toMatchObject({ executor: 'process' });
  });

  it('preserves sync root and mutually exclusive sync policy fields', () => {
    const omitted = buildAgentConfig().config;
    const includeAll = buildAgentConfig({}, {
      syncInclude: null,
    }).config;
    const excludeAll = buildAgentConfig({}, {
      syncExclude: null,
    }).config;
    const includeWins = buildAgentConfig({}, {
      syncRoot: '/workspace',
      syncInclude: ['src'],
      syncExclude: ['tmp'],
    }).config;

    expect(omitted).not.toHaveProperty('sync_include');
    expect(omitted).not.toHaveProperty('sync_exclude');
    expect(omitted).not.toHaveProperty('sync_enabled');
    expect(includeAll.sync_include).toBeNull();
    expect(excludeAll.sync_exclude).toBeNull();
    expect(includeWins.sync_root).toBe('/workspace');
    expect(includeWins.sync_include).toEqual(['src']);
    expect(includeWins).not.toHaveProperty('sync_exclude');
  });

  it('rejects sync-none policy shapes', () => {
    expect(() => buildAgentConfig({}, { syncInclude: [] })).toThrow(/syncInclude must contain/);
    expect(() => buildAgentConfig({}, { syncExclude: ['**'] })).toThrow(/exclude the entire sync root/);
    expect(() => buildAgentConfig({}, { syncExclude: ['*'] })).toThrow(/exclude the entire sync root/);
  });

  it('serializes runtime scopes as a top-level launch field', () => {
    const { config } = buildAgentConfig({}, {
      runtimeScopes: ['models:*', 'workspaces:*'],
    });

    expect(config.runtime_scopes).toEqual(['models:*', 'workspaces:*']);
  });

  it('requires exact registry username/password credentials', () => {
    expect(buildAgentConfig({}, {
      registryAuth: { username: ' user ', password: 'secret' },
    }).config.registry_auth).toEqual({ username: 'user', password: 'secret' });
    expect(() => buildAgentConfig({}, {
      registryAuth: { username: '', password: 'secret' },
    })).toThrow(/username must be non-empty/);
    expect(() => buildAgentConfig({}, {
      registryAuth: { username: 'user', password: '', token: 'legacy' } as any,
    })).toThrow(/exactly username and password/);
  });

  it('starts without accepting launchConfig compatibility options', async () => {
    const patch = vi.fn().mockResolvedValue({
      id: 'agent-sync-all',
      user_id: 'user-456',
      state: 'STOPPED',
      runtime: 'openclaw',
    });
    const post = vi.fn().mockResolvedValue({ id: 'agent-123', state: 'STARTING' });
    const deployments = new Deployments(
      { patch, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    await expect(deployments.start('agent-123', { launchConfig: {} } as any))
      .rejects.toThrow(/start no longer accepts launch mutation options: launchConfig/);
    await deployments.start('agent-123');
    expect(patch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(
      '/deployments/agent-123/start',
      undefined,
      { retries: 1 },
    );
  });

  it('starts the stored launch config without sending launch_config', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'agent-123', state: 'STARTING' });
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.start('agent-123', { dryRun: true });

    expect(post).toHaveBeenCalledWith(
      '/deployments/agent-123/start',
      { dry_run: true },
      { retries: 1 },
    );
  });

  it('hydrates tags on agent responses', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'running',
        tags: ['team=dev'],
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const agent = await deployments.get('agent-123');

    expect(agent.tags).toEqual(['team=dev']);
    expect(agent.managed).toBeNull();
  });

  it('hydrates avatar_audio_url on get responses', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'running',
        avatar_url: 'https://cdn.example.test/avatar.png',
        avatar_audio_url: 'https://cdn.example.test/voice.mp3',
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const agent = await deployments.get('agent-123');

    expect(agent.avatarUrl).toBe('https://cdn.example.test/avatar.png');
    expect(agent.avatarAudioUrl).toBe('https://cdn.example.test/voice.mp3');
  });

  it('hydrates the public launch epoch and future public states', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        state: 'FUTURE_STATE',
        launch_epoch: 3,
        cluster_id: 'cluster-current',
        archived_at: '2026-08-09T12:00:00Z',
      }),
    } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    const agent = await deployments.get('agent-123');

    expect(agent.state).toBe('FUTURE_STATE');
    expect(agent.launchEpoch).toBe(3);
    expect(agent.clusterId).toBe('cluster-current');
    expect(agent.archivedAt?.toISOString()).toBe('2026-08-09T12:00:00.000Z');
  });

  it('authenticates before the REST snapshot and delivers persisted transitions', async () => {
    const get = vi.fn().mockResolvedValue({ items: [] });
    const post = vi.fn().mockResolvedValue({
      token: 'event-token',
      ws_url: 'wss://events.test/ws/deployments',
    });
    const http = { get, post } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const controller = new AbortController();
    const received: DeploymentEvent[] = [];

    class FakeWebSocket extends EventTarget {
      static OPEN = 1;
      static urls: string[] = [];
      static sent: string[] = [];
      send = vi.fn((payload: string) => { FakeWebSocket.sent.push(payload); });
      readyState = FakeWebSocket.OPEN;
      constructor(public readonly url: string) {
        super();
        FakeWebSocket.urls.push(url);
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
        for (const frame of [
          { type: 'ready' },
          {
            type: 'deployment.transition',
            agent_id: 'agent-123',
            state: 'ARCHIVING',
            reason: 'archive_request',
            error: null,
            message: 'Agent archive is being finalized',
          },
          {
            type: 'deployment.import_status',
            agent_id: 'agent-123',
            status: 'error',
            namespace: 'prod-agent-example',
            reason: 'missing_bound_pvc',
            message: 'PVC is absent',
            observed_at: '2026-08-20T00:00:00Z',
          },
        ]) {
          queueMicrotask(() => {
            const event = new Event('message');
            Object.defineProperty(event, 'data', { value: JSON.stringify(frame) });
            this.dispatchEvent(event);
          });
        }
      }
      close() {
        this.dispatchEvent(new Event('close'));
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);

    await deployments.subscribe((event) => {
      received.push(event);
      if (event.type === 'deployment.import_status') controller.abort();
    }, {
      signal: controller.signal,
      onReady: () => deployments.list({ signal: controller.signal }),
    });

    expect(get).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      '/deployments/events/token',
      undefined,
      { signal: controller.signal },
    );
    expect(FakeWebSocket.urls).toEqual(['wss://events.test/ws/deployments?token=event-token']);
    expect(FakeWebSocket.sent).toEqual([]);
    expect(received.map((event) => event.type)).toEqual([
      'deployment.transition',
      'deployment.import_status',
    ]);
    expect(received[0]).toMatchObject({
      agent_id: 'agent-123',
      state: 'ARCHIVING',
      reason: 'archive_request',
      error: null,
      message: 'Agent archive is being finalized',
    });
    expect(received[1]).toMatchObject({
      agent_id: 'agent-123',
      status: 'error',
      namespace: 'prod-agent-example',
      reason: 'missing_bound_pvc',
    });
  });

  it.each([undefined, true])('rejects a missing or invalid requested Room account echo: %s', async roomChanges => {
    const post = vi.fn().mockResolvedValue({ token: 'event-token', ws_url: 'wss://events.test/ws/deployments' });
    const deployments = new Deployments({ post } as unknown as HTTPClient, 'fixture', 'https://api.test/agents');
    const controller = new AbortController();
    const onReady = vi.fn(() => controller.abort());
    vi.stubGlobal('WebSocket', class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'ready', roomChanges }) })));
      }
      close() { this.dispatchEvent(new Event('close')); }
    });
    await expect(deployments.subscribe(vi.fn(), { roomChanges: true, signal: controller.signal, onReady }))
      .rejects.toThrow('roomChanges:1');
    expect(onReady).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
  });

  it('delivers closed room creation, title, and invitation invalidations after ready', async () => {
    const room_id = '11111111-2222-3333-4444-555555555555';
    const title = { type: 'roomTitleChanged', room_id };
    const commit = { type: 'roomMessageCommitted', room_id, session_id: '22222222-2222-3333-4444-555555555555', message_id: 'native', seq: 4 };
    let query: string | null = null;
    const post = vi.fn().mockResolvedValue({ token: 'event-token', ws_url: 'wss://events.test/ws/deployments' });
    const deployments = new Deployments({ post } as unknown as HTTPClient, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const controller = new AbortController();
    const received: DeploymentEvent[] = [];

    class FakeWebSocket extends EventTarget {
      static OPEN = 1;
      readyState = FakeWebSocket.OPEN;
      send = vi.fn();
      constructor(public readonly url: string) {
        super();
        query = new URL(url).searchParams.get('roomChanges');
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
        for (const frame of [
          { type: 'ready', roomChanges: 1 },
          { ...title, title: 'excluded' }, { ...commit, body: 'excluded' },
          { ...commit, seq: true }, { ...commit, session_id: 'bad' }, title, commit,
          { type: 'roomCreated', room_id: 'empty-parent', title: 'Empty' },
          { type: 'roomInvitationsChanged', room_id: 'unexpected' },
          { type: 'roomInvitationsChanged' },
          { type: 'roomAccessChanged', session_id: 'unexpected' },
          { type: 'roomAccessChanged' },
          { type: 'roomCatalogChanged', room_id: 'unexpected' },
          { type: 'roomCatalogChanged' },
          { type: 'roomCreated', room_id: 'parent', session_id: 'child', title: 'Web research' },
          { type: 'roomSessionTitleChanged', room_id: 'parent', session_id: 'child', title: 'not on the wire' },
          { type: 'roomSessionTitleChanged', room_id: 'parent' },
          { type: 'roomSessionTitleChanged', room_id: 'parent', session_id: 'child' },
        ]) {
          queueMicrotask(() => {
            const event = new Event('message');
            Object.defineProperty(event, 'data', { value: JSON.stringify(frame) });
            this.dispatchEvent(event);
          });
        }
      }
      close() { this.dispatchEvent(new Event('close')); }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);

    await deployments.subscribe(event => {
      received.push(event);
      if (event.type === 'roomSessionTitleChanged') controller.abort();
    }, { signal: controller.signal, roomChanges: true });

    expect(query).toBe('1');
    expect(received).toEqual([
      title, commit,
      { type: 'roomCreated', room_id: 'empty-parent', title: 'Empty' },
      { type: 'roomInvitationsChanged' },
      { type: 'roomAccessChanged' },
      { type: 'roomCatalogChanged' },
      { type: 'roomCreated', room_id: 'parent', session_id: 'child', title: 'Web research' },
      { type: 'roomSessionTitleChanged', room_id: 'parent', session_id: 'child' },
    ]);
  });

  it('delivers keysChanged ticks and drops unknown or payload-free ones', async () => {
    const post = vi.fn().mockResolvedValue({ token: 'event-token', ws_url: 'wss://events.test/ws/deployments' });
    const deployments = new Deployments({ post } as unknown as HTTPClient, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const controller = new AbortController();
    const received: DeploymentEvent[] = [];

    class FakeWebSocket extends EventTarget {
      static OPEN = 1;
      readyState = FakeWebSocket.OPEN;
      send = vi.fn();
      constructor(public readonly url: string) {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
        for (const frame of [
          { type: 'ready' },
          { type: 'keys.changed', revoked: 'key-1' },
          { type: 'keys.changed', bag: 'session-1', epoch: 2 },
          // Fields outside the closed frame, a payload-free tick, and an
          // unknown type all drop without breaking the stream...
          { type: 'keys.changed', surprise: true },
          { type: 'keys.changed' },
          { type: 'keys.notchanged', revoked: 'key-9' },
          // ...and the socket still delivers after the drops.
          { type: 'keys.changed', registered: 'key-2', superseded: ['key-3'] },
        ]) {
          queueMicrotask(() => {
            const event = new Event('message');
            Object.defineProperty(event, 'data', { value: JSON.stringify(frame) });
            this.dispatchEvent(event);
          });
        }
      }
      close() { this.dispatchEvent(new Event('close')); }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);

    await deployments.subscribe(event => {
      received.push(event);
      if (received.length === 3) controller.abort();
    }, { signal: controller.signal });

    expect(received).toEqual([
      { type: 'keys.changed', revoked: 'key-1' },
      { type: 'keys.changed', bag: 'session-1', epoch: 2 },
      { type: 'keys.changed', registered: 'key-2', superseded: ['key-3'] },
    ]);
  });

  it('forwards runner.presence frames verbatim alongside deployment frames', async () => {
    const post = vi.fn().mockResolvedValue({
      token: 'event-token',
      ws_url: 'wss://events.test/ws/deployments',
    });
    const http = { get: vi.fn(), post } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const controller = new AbortController();
    const received: DeploymentEvent[] = [];
    const firstPresenceFrame = {
      type: 'runner.presence',
      runner_id: 'runner-1',
      presence: 'registered',
      at: '2026-10-04T12:00:00Z',
    };

    class FakeWebSocket extends EventTarget {
      constructor(public readonly url: string) {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
        for (const frame of [
          { type: 'ready' },
          firstPresenceFrame,
          {
            type: 'deployment.transition',
            agent_id: 'agent-123',
            state: 'RUNNING',
          },
          {
            type: 'runner.presence',
            runner_id: 'runner-1',
            presence: 'deregistered',
            at: '2026-10-04T12:05:00Z',
          },
        ]) {
          queueMicrotask(() => {
            const event = new Event('message');
            Object.defineProperty(event, 'data', { value: JSON.stringify(frame) });
            this.dispatchEvent(event);
          });
        }
      }
      close() {
        this.dispatchEvent(new Event('close'));
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);

    await deployments.subscribe((event) => {
      received.push(event);
      if (event.type === 'runner.presence' && event.presence === 'deregistered') controller.abort();
    }, { signal: controller.signal });

    expect(received.map((event) => event.type)).toEqual([
      'runner.presence',
      'deployment.transition',
      'runner.presence',
    ]);
    expect(received[0]).toEqual(firstPresenceFrame);
    expect(received[2]).toEqual({
      type: 'runner.presence',
      runner_id: 'runner-1',
      presence: 'deregistered',
      at: '2026-10-04T12:05:00Z',
    });
  });

  it('silently drops unknown and malformed event frames', async () => {
    const post = vi.fn().mockResolvedValue({
      token: 'event-token',
      ws_url: 'wss://events.test/ws/deployments',
    });
    const http = { get: vi.fn(), post } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const controller = new AbortController();
    const received: DeploymentEvent[] = [];

    class FakeWebSocket extends EventTarget {
      constructor(public readonly url: string) {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
        for (const frame of [
          { type: 'ready' },
          { type: 'deployment.telemetry', agent_id: 'agent-123', payload: {} },
          { type: 'runner.presence', presence: 'connected', at: '2026-10-04T12:00:00Z' },
          { type: 'runner.presence', runner_id: '', presence: 'connected', at: '2026-10-04T12:00:00Z' },
          {
            type: 'runner.presence',
            runner_id: 'runner-1',
            presence: 'connected',
            at: '2026-10-04T12:01:00Z',
          },
        ]) {
          queueMicrotask(() => {
            const event = new Event('message');
            Object.defineProperty(event, 'data', { value: JSON.stringify(frame) });
            this.dispatchEvent(event);
          });
        }
      }
      close() {
        this.dispatchEvent(new Event('close'));
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);

    await deployments.subscribe((event) => {
      received.push(event);
      controller.abort();
    }, { signal: controller.signal });

    expect(received).toEqual([{
      type: 'runner.presence',
      runner_id: 'runner-1',
      presence: 'connected',
      at: '2026-10-04T12:01:00Z',
    }]);
  });

  it('rejects legacy deployment event jwt responses before dialing', async () => {
    const deployments = new Deployments({
      post: vi.fn().mockResolvedValue({ jwt: 'event-token', ws_url: 'wss://events.test/ws/deployments' }),
      get: vi.fn(),
    } as unknown as HTTPClient, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    class FakeWebSocket {
      static urls: string[] = [];
      constructor(url: string) {
        FakeWebSocket.urls.push(url);
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket as any);

    await expect(deployments.subscribe(() => undefined)).rejects.toThrow(
      'Backend returned an invalid deployment event token response',
    );
    expect(FakeWebSocket.urls).toEqual([]);
  });

  it('passes cancellation through event-token admission', async () => {
    const controller = new AbortController();
    const post = vi.fn((_path: string, _body: unknown, requestOptions: { signal: AbortSignal }) => (
      new Promise((_resolve, reject) => {
        requestOptions.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })
    ));
    const http = { post } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    const subscription = deployments.subscribe(() => undefined, { signal: controller.signal });
    await Promise.resolve();
    controller.abort();

    await expect(subscription).resolves.toBeUndefined();
    expect(post.mock.calls[0]?.[2]?.signal).toBe(controller.signal);
  });

  it.each([401, 403])('treats deployment event token HTTP %i as terminal', async (statusCode) => {
    const get = vi.fn().mockResolvedValue({ items: [] });
    const failure = new APIError(statusCode, 'Deployment event access denied');
    const post = vi.fn().mockRejectedValue(failure);
    const deployments = new Deployments(
      { get, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.subscribe(() => undefined)).rejects.toBe(failure);

    expect(get).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      '/deployments/events/token',
      undefined,
      { signal: undefined },
    );
  });

  it('backs off an unexpected clean close before reconnecting and resyncing', async () => {
    vi.useFakeTimers();
    const get = vi.fn().mockResolvedValue({ items: [] });
    const post = vi.fn().mockResolvedValue({
      token: 'event-token',
      ws_url: 'wss://events.test/ws/deployments',
    });
    const deployments = new Deployments(
      { get, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const controller = new AbortController();
    let sockets = 0;
    let resyncs = 0;

    class ClosingWebSocket extends EventTarget {
      static OPEN = 1;
      readyState = ClosingWebSocket.OPEN;
      readonly ordinal = ++sockets;
      private closed = false;
      constructor(public readonly url: string) {
        super();
        queueMicrotask(() => {
          this.dispatchEvent(new Event('open'));
          const event = new Event('message');
          Object.defineProperty(event, 'data', {
            value: JSON.stringify({ type: 'ready' }),
          });
          this.dispatchEvent(event);
        });
        if (this.ordinal === 1) queueMicrotask(() => this.close());
      }
      send() {}
      close() {
        if (this.closed) return;
        this.closed = true;
        this.dispatchEvent(new Event('close'));
      }
    }
    vi.stubGlobal('WebSocket', ClosingWebSocket);

    const subscription = deployments.subscribe(() => undefined, {
      signal: controller.signal,
      onReady: async () => {
        await deployments.list({ signal: controller.signal });
        resyncs += 1;
        if (resyncs === 2) controller.abort();
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(249);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await subscription;

    expect(post).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledTimes(2);
    expect(resyncs).toBe(2);
  });

  it('retains exponential backoff across repeated ready-close event streams', async () => {
    vi.useFakeTimers();
    const post = vi.fn().mockResolvedValue({
      token: 'event-token',
      ws_url: 'wss://events.test/ws/deployments',
    });
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const controller = new AbortController();
    let readyCount = 0;

    class ReadyClosingWebSocket extends EventTarget {
      static OPEN = 1;
      readyState = ReadyClosingWebSocket.OPEN;
      private closed = false;
      constructor(public readonly url: string) {
        super();
        queueMicrotask(() => {
          this.dispatchEvent(new Event('open'));
          const event = new Event('message');
          Object.defineProperty(event, 'data', { value: JSON.stringify({ type: 'ready' }) });
          this.dispatchEvent(event);
          queueMicrotask(() => this.close());
        });
      }
      send() {}
      close() {
        if (this.closed) return;
        this.closed = true;
        this.dispatchEvent(new Event('close'));
      }
    }
    vi.stubGlobal('WebSocket', ReadyClosingWebSocket);

    const subscription = deployments.subscribe(() => undefined, {
      signal: controller.signal,
      onReady: () => {
        readyCount += 1;
        if (readyCount === 4) controller.abort();
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(249);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(post).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(post).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(post).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(999);
    expect(post).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await subscription;

    expect(post).toHaveBeenCalledTimes(4);
    expect(readyCount).toBe(4);
  });

  it('resets deployment event backoff only after a stable ready stream', async () => {
    vi.useFakeTimers();
    const post = vi.fn().mockResolvedValue({
      token: 'event-token',
      ws_url: 'wss://events.test/ws/deployments',
    });
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const controller = new AbortController();
    let sockets = 0;

    class StabilizingWebSocket extends EventTarget {
      static OPEN = 1;
      readyState = StabilizingWebSocket.OPEN;
      readonly ordinal = ++sockets;
      private closed = false;
      constructor(public readonly url: string) {
        super();
        queueMicrotask(() => {
          this.dispatchEvent(new Event('open'));
          const event = new Event('message');
          Object.defineProperty(event, 'data', { value: JSON.stringify({ type: 'ready' }) });
          this.dispatchEvent(event);
          if (this.ordinal <= 2) queueMicrotask(() => this.close());
          else if (this.ordinal === 3) setTimeout(() => this.close(), 10_000);
        });
      }
      send() {}
      close() {
        if (this.closed) return;
        this.closed = true;
        this.dispatchEvent(new Event('close'));
      }
    }
    vi.stubGlobal('WebSocket', StabilizingWebSocket);

    const subscription = deployments.subscribe(() => undefined, {
      signal: controller.signal,
      onReady: () => {
        if (sockets === 4) controller.abort();
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(500);
    expect(post).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(post).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(249);
    expect(post).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await subscription;

    expect(post).toHaveBeenCalledTimes(4);
  });

  it('passes typed list filters to deployments list', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({ items: [] }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    await deployments.list({
      state: 'RUNNING',
      handle: 'coder',
      name: 'coder-agent',
      query: 'code',
      includeDeleted: true,
    });

    expect(http.get).toHaveBeenCalledWith('/deployments', {
      state: 'RUNNING',
      handle: 'coder',
      name: 'coder-agent',
      q: 'code',
      include_deleted: 'true',
    }, undefined);
  });

  it('preserves the deployment capacity envelope', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        items: [{ id: 'agent-123', state: 'RUNNING', avatar_audio_url: 'https://cdn.example.test/voice.mp3' }],
        total_agents: 1,
        max_agents_per_account: 10,
        running_agents: 1,
        slots: { large: { granted: 3, used: 1, available: 2 } },
        agent_slots: [{
          id: 'slot-1',
          entitlement_id: 'ent-1',
          plan_id: 'pro',
          size: 'large',
          agent_id: 'agent-123',
          occupied: true,
          expires_at: '2026-09-01T00:00:00Z',
        }],
        pooled_tpd: 100_000_000,
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const capacity = await deployments.listWithCapacity();

    expect(capacity.items[0]?.id).toBe('agent-123');
    expect(capacity.items[0]?.avatarAudioUrl).toBe('https://cdn.example.test/voice.mp3');
    expect(capacity.maxAgentsPerAccount).toBe(10);
    expect(capacity.runningAgents).toBe(1);
    expect(capacity.slots.large?.available).toBe(2);
    expect(capacity.agentSlots[0]?.planId).toBe('pro');
    expect(capacity.agentSlots[0]?.expiresAt?.toISOString()).toBe('2026-09-01T00:00:00.000Z');
    expect(capacity.pooledTpd).toBe(100_000_000);
  });

  it('excludes archive and delete states from the capacity fallback', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        items: [
          { id: 'running', state: 'RUNNING' },
          { id: 'archiving', state: 'ARCHIVING' },
          { id: 'archived', state: 'ARCHIVED' },
          { id: 'deleted', state: 'DELETED' },
        ],
      }),
    } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    const capacity = await deployments.listWithCapacity();

    expect(capacity.runningAgents).toBe(1);
  });

  it('preserves the transitional stopping state returned by stop', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'running',
      }),
      post: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'stopping',
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const agent = await deployments.stop('agent-123');

    expect(agent.state).toBe('stopping');
    expect(http.post).toHaveBeenCalledWith(
      '/deployments/agent-123/stop',
      undefined,
      { retries: 1 },
    );
  });

  it('posts a bodyless restore and preserves RESTORING', async () => {
    const post = vi.fn().mockResolvedValue({
      id: '11111111-1111-4111-8111-111111111111',
      user_id: 'user-456',
      state: 'RESTORING',
    });
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    const restored = await deployments.restore('11111111-1111-4111-8111-111111111111');

    expect(restored.state).toBe('RESTORING');
    expect(post).toHaveBeenCalledWith(
      '/deployments/11111111-1111-4111-8111-111111111111/restore',
      undefined,
      { retries: 1 },
    );
  });

  it('sets and deletes one URL-encoded launch env key without replacing the env map', async () => {
    const setResult = { agent_id: 'agent-123', key: 'OPENCLAW/ORIGIN', present: true, launch_epoch: 7 };
    const deleteResult = { ...setResult, present: false };
    const patch = vi.fn().mockResolvedValue(setResult);
    const deleteRequest = vi.fn().mockResolvedValue(deleteResult);
    const deployments = new Deployments(
      { patch, delete: deleteRequest } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.setEnv('agent-123', 'OPENCLAW/ORIGIN', 'https://agents.hypercli.com'))
      .resolves.toEqual(setResult);
    await expect(deployments.deleteEnv('agent-123', 'OPENCLAW/ORIGIN'))
      .resolves.toEqual(deleteResult);

    expect(patch).toHaveBeenCalledWith(
      '/deployments/agent-123/env/OPENCLAW%2FORIGIN',
      { value: 'https://agents.hypercli.com' },
    );
    expect(patch.mock.calls[0]?.[1]).toEqual({ value: 'https://agents.hypercli.com' });
    expect(deleteRequest).toHaveBeenCalledWith('/deployments/agent-123/env/OPENCLAW%2FORIGIN');
  });

  it('exposes one-key env mutation helpers on bound agents', async () => {
    const result = { agent_id: 'agent-123', key: 'KEY', present: true, launch_epoch: 8 };
    const patch = vi.fn().mockResolvedValue(result);
    const deleteRequest = vi.fn().mockResolvedValue({ ...result, present: false });
    const deployments = new Deployments(
      {
        get: vi.fn().mockResolvedValue({
          id: 'agent-123',
          user_id: 'user-456',
          state: 'STOPPED',
        }),
        patch,
        delete: deleteRequest,
      } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const agent = await deployments.get('agent-123');

    await agent.setEnv('KEY', 'value');
    await agent.deleteEnv('KEY');

    expect(patch).toHaveBeenCalledWith('/deployments/agent-123/env/KEY', { value: 'value' });
    expect(deleteRequest).toHaveBeenCalledWith('/deployments/agent-123/env/KEY');
  });

  it('sets and deletes one URL-encoded secret without returning its value', async () => {
    const result = { agent_id: 'agent-123', key: 'OPENCLAW/TOKEN', present: true, launch_epoch: 9 };
    const patch = vi.fn().mockResolvedValue(result);
    const deleteRequest = vi.fn().mockResolvedValue({ ...result, present: false });
    const deployments = new Deployments(
      { patch, delete: deleteRequest } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    const setResult = await deployments.setSecret('agent-123', 'OPENCLAW/TOKEN', 'top-secret');
    const deleteResult = await deployments.deleteSecret('agent-123', 'OPENCLAW/TOKEN');

    expect(patch).toHaveBeenCalledWith(
      '/deployments/agent-123/secrets/OPENCLAW%2FTOKEN',
      { value: 'top-secret' },
    );
    expect(deleteRequest).toHaveBeenCalledWith('/deployments/agent-123/secrets/OPENCLAW%2FTOKEN');
    expect(setResult).toEqual(result);
    expect(setResult).not.toHaveProperty('value');
    expect(deleteResult).not.toHaveProperty('value');
  });

  it('exposes one-key secret mutation helpers on bound agents', async () => {
    const result = { agent_id: 'agent-123', key: 'KEY', present: true, launch_epoch: 9 };
    const patch = vi.fn().mockResolvedValue(result);
    const deleteRequest = vi.fn().mockResolvedValue({ ...result, present: false });
    const deployments = new Deployments(
      {
        get: vi.fn().mockResolvedValue({
          id: 'agent-123',
          user_id: 'user-456',
          state: 'STOPPED',
        }),
        patch,
        delete: deleteRequest,
      } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const agent = await deployments.get('agent-123');

    await agent.setSecret('KEY', 'secret-value');
    await agent.deleteSecret('KEY');

    expect(patch).toHaveBeenCalledWith('/deployments/agent-123/secrets/KEY', { value: 'secret-value' });
    expect(deleteRequest).toHaveBeenCalledWith('/deployments/agent-123/secrets/KEY');
  });

  it('lists, sets, and removes per-agent inference targets without returning key material', async () => {
    const listing = {
      agent_id: 'agent-123',
      launch_epoch: 11,
      targets: [
        { name: 'coding', base_url: 'https://upstream.example', model: 'provider/openrouter', has_key: true },
        { name: 'decision', base_url: 'https://decide.example', model: null, has_key: false },
      ],
    };
    const receipt = { agent_id: 'agent-123', name: 'coding', present: true, key_present: true, launch_epoch: 11 };
    const get = vi.fn().mockResolvedValue(listing);
    const put = vi.fn().mockResolvedValue(receipt);
    const deleteRequest = vi.fn().mockResolvedValue({ ...receipt, present: false, key_present: false });
    const deployments = new Deployments(
      { get, put, delete: deleteRequest } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.inferenceTargets('agent-123')).resolves.toEqual(listing);
    const input = { base_url: 'https://upstream.example', model: 'provider/openrouter', key: 'lane-key' };
    await expect(deployments.setInferenceTarget('agent-123', 'coding', input)).resolves.toEqual(receipt);
    await expect(deployments.removeInferenceTarget('agent-123', 'coding'))
      .resolves.toMatchObject({ present: false, key_present: false });

    expect(get).toHaveBeenCalledWith('/deployments/agent-123/inference-targets');
    expect(put).toHaveBeenCalledWith('/deployments/agent-123/inference-targets/coding', input);
    expect(deleteRequest).toHaveBeenCalledWith('/deployments/agent-123/inference-targets/coding');
  });

  it('rejects inference-target client errors before any request', async () => {
    const http = { get: vi.fn(), put: vi.fn(), delete: vi.fn() };
    const deployments = new Deployments(http as unknown as HTTPClient, 'test', 'https://example.test/agents');
    await expect(deployments.setInferenceTarget('agent-123', '', { base_url: 'https://u' }))
      .rejects.toThrow('inference target slot is required');
    await expect(deployments.setInferenceTarget('agent-123', 'coding', { base_url: '' }))
      .rejects.toThrow('inference target base_url is required');
    await expect(deployments.removeInferenceTarget('agent-123', ''))
      .rejects.toThrow('inference target slot is required');
    expect(http.put).not.toHaveBeenCalled();
    expect(http.delete).not.toHaveBeenCalled();
  });

  it('exposes inference-target helpers on bound agents with stale-epoch checks', async () => {
    const listing = { agent_id: 'agent-123', launch_epoch: 11, targets: [] };
    const receipt = { agent_id: 'agent-123', name: 'default', present: true, key_present: false, launch_epoch: 11 };
    let listingEpoch = 11;
    const http = {
      get: vi.fn().mockImplementation(async (path: string) =>
        path === '/deployments/agent-123/inference-targets'
          ? { ...listing, launch_epoch: listingEpoch }
          : { id: 'agent-123', user_id: 'user-456', state: 'STOPPED', launch_epoch: 11 }),
      put: vi.fn().mockResolvedValue(receipt),
      delete: vi.fn().mockResolvedValue(receipt),
    };
    const deployments = new Deployments(http as unknown as HTTPClient, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const agent = await deployments.get('agent-123');

    await expect(agent.inferenceTargets()).resolves.toEqual(listing);
    await expect(agent.setInferenceTarget('default', { base_url: 'https://u.example' })).resolves.toEqual(receipt);
    await expect(agent.removeInferenceTarget('default')).resolves.toEqual(receipt);
    expect(http.put).toHaveBeenCalledWith('/deployments/agent-123/inference-targets/default', { base_url: 'https://u.example' });
    expect(http.delete).toHaveBeenCalledWith('/deployments/agent-123/inference-targets/default');

    listingEpoch = 2;
    await expect(agent.inferenceTargets()).rejects.toThrow('older launch epoch');
  });

  it('keeps create, start, stop, archive, and restore as distinct lifecycle commands', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const patch = vi.fn().mockResolvedValue({
      id: 'agent-sync-all',
      user_id: 'user-456',
      state: 'STOPPED',
      runtime: 'openclaw',
    });
    const post = vi.fn()
      .mockResolvedValueOnce({ id: agentId, user_id: 'user-456', state: 'CREATING' })
      .mockResolvedValueOnce({ id: agentId, user_id: 'user-456', state: 'STARTING' })
      .mockResolvedValueOnce({ id: agentId, user_id: 'user-456', state: 'STOPPING' })
      .mockResolvedValueOnce({ id: agentId, user_id: 'user-456', state: 'ARCHIVING' })
      .mockResolvedValueOnce({ id: agentId, user_id: 'user-456', state: 'RESTORING' });
    const deployments = new Deployments(
      { patch, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.create({ name: 'matrix-agent' })).resolves.toMatchObject({ state: 'CREATING' });
    await expect(deployments.start(agentId)).resolves.toMatchObject({ state: 'STARTING' });
    await expect(deployments.stop(agentId)).resolves.toMatchObject({ state: 'STOPPING' });
    await expect(deployments.archive(agentId)).resolves.toMatchObject({ state: 'ARCHIVING' });
    await expect(deployments.restore(agentId)).resolves.toMatchObject({ state: 'RESTORING' });
    expect(post.mock.calls[0]?.[0]).toBe('/deployments');
    expect(post.mock.calls[0]?.[1]).toMatchObject({ name: 'matrix-agent' });
    expect(post.mock.calls[0]?.[1]).not.toHaveProperty('start');
    expect(post.mock.calls.slice(1)).toEqual([
      [`/deployments/${agentId}/start`, undefined, { retries: 1 }],
      [`/deployments/${agentId}/stop`, undefined, { retries: 1 }],
      [`/deployments/${agentId}/archive`, undefined, { retries: 1 }],
      [`/deployments/${agentId}/restore`, undefined, { retries: 1 }],
    ]);
    expect(patch).not.toHaveBeenCalled();
  });

  it('exposes ARCHIVE on hydrated agents and accepts its transitional projection', async () => {
    const post = vi.fn().mockResolvedValue({
      id: 'agent-123',
      user_id: 'user-456',
      runtime: 'openclaw',
      state: 'ARCHIVING',
    });
    const agent = Agent.fromDict({
      id: 'agent-123',
      user_id: 'user-456',
      runtime: 'openclaw',
      state: 'STOPPED',
    });
    agent._deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(agent.archive()).resolves.toMatchObject({
      id: 'agent-123',
      state: 'ARCHIVING',
    });
    expect(post).toHaveBeenCalledWith(
      '/deployments/agent-123/archive',
      undefined,
      { retries: 1 },
    );
  });

  it('treats DELETE 200 as accepted soft-delete, not completed cleanup', async () => {
    const accepted = {
      id: '11111111-1111-4111-8111-111111111111',
      state: 'STOPPED',
      deleted_at: '2026-08-14T12:00:00Z',
    };
    const deleteRequest = vi.fn().mockResolvedValue(accepted);
    const deployments = new Deployments(
      { delete: deleteRequest } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.delete(accepted.id)).resolves.toEqual(accepted);
    expect(deleteRequest).toHaveBeenCalledWith(`/deployments/${accepted.id}`);
  });

  it('does not replay a stop whose admission request times out before a response', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal;
      const rejectOnAbort = () => {
        const error = new Error('signal is aborted without reason');
        error.name = 'AbortError';
        reject(error);
      };
      if (signal.aborted) rejectOnAbort();
      else signal.addEventListener('abort', rejectOnAbort, { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const http = new HTTPClient('https://api.test.hypercli.com/agents', 'hyper_api_test', 10);
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    try {
      await expect(
        deployments.stop('11111111-1111-4111-8111-111111111111'),
      ).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'Request timed out after 10ms',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
  });

  it.each([{}, { routes: null }, { routes: [] }, { routes: 'invalid' }, { routes: 0 }, { routes: false }])(
    'rejects a malformed route map: %j',
    async fields => {
      const agentId = '11111111-1111-4111-8111-111111111111';
      const response = { agent_id: agentId, route_statuses: {}, ...fields };
      const http = { get: vi.fn().mockResolvedValue(response) } as unknown as HTTPClient;
      const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

      await expect(deployments.getRoutes(agentId, { signal: new AbortController().signal }))
        .rejects.toThrow('Invalid route snapshot');
    },
  );

  it('rejects missing route maps in mutation responses', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const response = { agent_id: agentId, route_statuses: {} };
    const http = {
      put: vi.fn().mockResolvedValue(response),
      delete: vi.fn().mockResolvedValue(response),
    } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    await expect(deployments.setRoutes(agentId, {})).rejects.toThrow('Invalid route snapshot');
    await expect(deployments.setRoute(agentId, 'web', { port: 3000, auth: true })).rejects.toThrow('Invalid route snapshot');
    await expect(deployments.removeRoute(agentId, 'web')).rejects.toThrow('Invalid route snapshot');
  });

  it('serves declarative and named route updates for an owned agent id', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const routesResponse = {
      agent_id: agentId,
      routes: { web: { port: 3000, auth: true, prefix: 'app' } },
      cors: {
        allowed_origins: ['https://agents.hypercli.com'],
        allow_credentials: true,
      },
      route_statuses: { web: { url: 'https://app-agent.hypercli.app' } },
    };
    const http = {
      get: vi.fn().mockResolvedValue(routesResponse),
      put: vi.fn().mockResolvedValue(routesResponse),
      delete: vi.fn().mockResolvedValue(routesResponse),
    } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    const routes = await deployments.getRoutes(agentId);
    await deployments.setRoutes(agentId, routes.routes, {
      cors: { allowed_origins: ['https://agents.hypercli.com'], max_age: 600 },
    });
    await deployments.setRoutes(agentId, {}, { cors: null });
    await deployments.setRoutes(agentId, routes.routes, { cors: undefined });
    await deployments.setRoute(agentId, 'web app', {
      port: 3000,
      auth: false,
      prefix: '',
      remove_headers: ['X-Test'],
    });
    await deployments.setRoute(agentId, 'empty headers', {
      port: 3001,
      auth: false,
      remove_headers: [],
    });
    await deployments.removeRoute(agentId, 'web app');

    expect(http.get).toHaveBeenCalledWith(`/deployments/${agentId}/routes`);
    expect(http.put).toHaveBeenCalledWith(`/deployments/${agentId}/routes`, {
      routes: routesResponse.routes,
      cors: { allowed_origins: ['https://agents.hypercli.com'], max_age: 600 },
    });
    expect(http.put).toHaveBeenCalledWith(`/deployments/${agentId}/routes`, {
      routes: {},
      cors: null,
    });
    expect(http.put).toHaveBeenCalledWith(`/deployments/${agentId}/routes`, {
      routes: routesResponse.routes,
    });
    expect(http.put).toHaveBeenCalledWith(`/deployments/${agentId}/routes/web%20app`, {
      port: 3000,
      auth: false,
      prefix: '',
      remove_headers: ['X-Test'],
    });
    expect(http.put).toHaveBeenCalledWith(`/deployments/${agentId}/routes/empty%20headers`, {
      port: 3001,
      auth: false,
    });
    expect(http.delete).toHaveBeenCalledWith(`/deployments/${agentId}/routes/web%20app`);
    expect(routes).toEqual({
      agentId,
      routes: routesResponse.routes,
      cors: routesResponse.cors,
      routeStatuses: routesResponse.route_statuses,
    });
  });

  it('buildAgentConfig omits empty remove_headers from generic routes', () => {
    expect(buildAgentConfig({}, {
      routes: {
        web: { port: 3000, auth: true, prefix: '', remove_headers: [] },
        api: { port: 8000, remove_headers: ['X-Test'] },
      },
    }).config.routes).toEqual({
      web: { port: 3000, auth: true, prefix: '' },
      api: { port: 8000, remove_headers: ['X-Test'] },
    });
  });

  it('buildOpenClawTrustedProxiesEnv writes a comma-separated replacement env', () => {
    expect(buildOpenClawTrustedProxiesEnv(null)).toEqual({});
    expect(buildOpenClawTrustedProxiesEnv([])).toEqual({});
    expect(buildOpenClawTrustedProxiesEnv([' 10.0.0.0/8 ', '', '127.0.0.1']))
      .toEqual({ OPENCLAW_TRUSTED_PROXIES: '10.0.0.0/8,127.0.0.1' });
  });

  it('limits the self selector to status and routes', async () => {
    // An Agent reads its own status and manages its own routes through the
    // /deployments/self aliases; it does not drive its own lifecycle.
    const agentId = '11111111-1111-4111-8111-111111111111';
    const agentResponse = { id: agentId, user_id: 'user-456', state: 'running' };
    const emptyRoutes = { agent_id: agentId, routes: {}, route_statuses: {} };
    const http = {
      get: vi.fn().mockResolvedValueOnce(agentResponse).mockResolvedValue(emptyRoutes),
      post: vi.fn().mockResolvedValue(agentResponse),
      put: vi.fn().mockResolvedValue({ ...emptyRoutes, routes: { web: { port: 3000, auth: true } } }),
      delete: vi.fn().mockResolvedValue(emptyRoutes),
    } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    expect((await deployments.get('self')).id).toBe(agentId);
    expect(http.get).toHaveBeenCalledWith('/deployments/self');

    expect((await deployments.getRoutes('self')).routes).toEqual({});
    await deployments.setRoute('self', 'web', { port: 3000, auth: true });
    await deployments.removeRoute('self', 'web');
    expect(http.get).toHaveBeenCalledWith('/deployments/self/routes');
    expect(http.put).toHaveBeenCalledWith('/deployments/self/routes/web', { port: 3000, auth: true });
    expect(http.delete).toHaveBeenCalledWith('/deployments/self/routes/web');

    const rejected: Array<() => Promise<unknown>> = [
      () => deployments.start('self'),
      () => deployments.stop('self'),
      () => deployments.delete('self'),
      () => deployments.createScopedKey('self'),
    ];
    for (const operation of rejected) {
      await expect(operation()).rejects.toThrow('self is only supported for status');
    }
    expect(http.post).not.toHaveBeenCalled();
  });

  const STORED_AGENT_ID = '11111111-1111-4111-8111-111111111111';

  /** Serve one stored agent projection plus its redacted-secret endpoints. */
  const installStoredProjection = (
    launchConfig: Record<string, any>,
    secrets: Record<string, string> = {},
    launchEpoch = 3,
  ) => {
    const calls: string[] = [];
    const get = vi.fn().mockImplementation(async (path: string) => {
      calls.push(path);
      if (path === `/deployments/${STORED_AGENT_ID}`) {
        return {
          id: STORED_AGENT_ID,
          user_id: 'user-456',
          state: 'STOPPED',
          launch_epoch: launchEpoch,
          launch_config: structuredClone(launchConfig),
        };
      }
      if (path === `/deployments/${STORED_AGENT_ID}/secrets`) {
        return { names: Object.keys(secrets).sort(), launch_epoch: launchEpoch };
      }
      const name = Object.keys(secrets).find(
        (key) => path === `/deployments/${STORED_AGENT_ID}/secrets/${key}`,
      );
      if (name !== undefined) {
        return { key: name, value: secrets[name], launch_epoch: launchEpoch };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const post = vi.fn().mockResolvedValue({
      id: STORED_AGENT_ID,
      user_id: 'user-456',
      state: 'STARTING',
    });
    const patch = vi.fn().mockResolvedValue({
      id: 'agent-sync-presence',
      user_id: 'user-456',
      state: 'STOPPED',
    });
    const deployments = new Deployments(
      { get, patch, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    return { calls, get, patch, post, deployments };
  };

  it('rehydrates a redacted projection for explicit update round-trips', async () => {
    const stored: Record<string, any> = buildAgentConfig({}, { env: { MODE: 'prod' } }).config;
    delete stored.secrets; // the owner-facing projection redacts secret values
    delete stored.registry_auth; // ...and caller-held registry credentials
    const { deployments } = installStoredProjection(stored, { API_TOKEN: 'tok' });

    const launchConfig = await deployments.storedLaunchConfig(STORED_AGENT_ID);

    expect(launchConfig.secrets).toEqual({ API_TOKEN: 'tok' });
    expect(launchConfig.registry_auth).toEqual({});
    expect(launchConfig.env).toEqual({ MODE: 'prod' });
    expect('secrets' in stored).toBe(false); // the caller's object is never mutated
  });

  it('honours explicitly empty redactable keys instead of reading secrets back', async () => {
    // An explicit empty object is not the same as an absent, redacted key.
    const stored: Record<string, any> = buildAgentConfig().config;
    expect(stored.secrets).toEqual({});
    const { calls, deployments } = installStoredProjection(stored, { API_TOKEN: 'tok' });

    const launchConfig = await deployments.storedLaunchConfig(STORED_AGENT_ID);

    expect(calls).toEqual([
      `/deployments/${STORED_AGENT_ID}`,
      `/deployments/${STORED_AGENT_ID}/secrets`,
      `/deployments/${STORED_AGENT_ID}/secrets/API_TOKEN`,
    ]);
    expect(launchConfig.secrets).toEqual({ API_TOKEN: 'tok' });
  });

  it('leaves a config missing more than the redacted keys to the completeness check', async () => {
    const stored: Record<string, any> = buildAgentConfig().config;
    delete stored.secrets;
    delete stored.registry_auth;
    delete stored.image; // never redacted, so this is a genuinely incomplete config
    const { calls, deployments } = installStoredProjection(stored, { API_TOKEN: 'tok' });

    await expect(deployments.storedLaunchConfig(STORED_AGENT_ID))
      .rejects.toThrow('launchConfig is incomplete; missing: image');
    expect(calls).toEqual([
      `/deployments/${STORED_AGENT_ID}`,
      `/deployments/${STORED_AGENT_ID}/secrets`,
      `/deployments/${STORED_AGENT_ID}/secrets/API_TOKEN`,
    ]);
  });

  it('refuses to invent registry_auth for a private registry and accepts a supplied one', async () => {
    const stored: Record<string, any> = buildAgentConfig().config;
    stored.registry_url = 'registry.example.com';
    delete stored.registry_auth;
    const { deployments } = installStoredProjection(stored);

    await expect(deployments.storedLaunchConfig(STORED_AGENT_ID))
      .rejects.toThrow('registry_auth is caller-held and never stored server-side');
  });

  it('rejects legacy start launch mutation options', async () => {
    const stored: Record<string, any> = buildAgentConfig({}, {
      image: 'ghcr.io/hypercli/hypercli-openclaw:test',
    }).config;
    const { patch, post, deployments } = installStoredProjection(stored);

    await expect(deployments.start(STORED_AGENT_ID, { launchConfig: stored } as any))
      .rejects.toThrow(/no longer accepts launch mutation options: launchConfig/);
    await expect(deployments.start(STORED_AGENT_ID, { trustedProxies: ['10.0.0.0\/8'] } as any))
      .rejects.toThrow(/no longer accepts launch mutation options: trustedProxies/);
    expect(patch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['yes', 0])(
    'rejects an explicitly supplied launch config whose restart is %s instead of a boolean',
    async (restart) => {
      // Legacy projections carry the nullable restart representation; an
      // explicit launchConfig only takes the rehydration repair, which never
      // rewrites restart, so the completeness gatekeeper must reject it.
      const stored: Record<string, any> = buildAgentConfig().config;
      stored.restart = restart;
      delete stored.secrets;
      delete stored.registry_auth;
      const { post, deployments } = installStoredProjection(stored, { API_TOKEN: 'tok' });

      await expect(deployments.storedLaunchConfig(STORED_AGENT_ID))
        .rejects.toThrow('launchConfig restart must be a boolean');
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('normalizes a legacy nullable restart when rebuilding the stored launch config', async () => {
    const stored: Record<string, any> = buildAgentConfig().config;
    stored.restart = null;
    const { post, deployments } = installStoredProjection(stored);

    const launchConfig = await deployments.storedLaunchConfig(STORED_AGENT_ID);

    expect(launchConfig.restart).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('start posts bodyless start without patching launch config', async () => {
    const post = vi.fn().mockResolvedValue({
      id: STORED_AGENT_ID,
      user_id: 'user-456',
      state: 'STARTING',
      runtime: 'openclaw_acp',
    });
    const patch = vi.fn().mockResolvedValue({
      id: 'agent-sync-all',
      user_id: 'user-456',
      state: 'STOPPED',
      runtime: 'openclaw',
    });
    const deployments = new Deployments(
      { patch, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.start(STORED_AGENT_ID);

    expect(patch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(`/deployments/${STORED_AGENT_ID}/start`, undefined, { retries: 1 });
  });

  it('start with no caller origins leaves the stored env untouched', async () => {
    // The stored env is authoritative: a plain start must not patch the
    // launch config just because a browser origin exists ambiently.
    const stored: Record<string, any> = buildAgentConfig({}, {
      env: { OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN: 'https://last-writer.example' },
    }).config;
    const { patch, deployments } = installStoredProjection(stored);
    vi.stubGlobal('location', { origin: 'https://new-writer.example' });

    try {
      await deployments.start(STORED_AGENT_ID);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(patch).not.toHaveBeenCalled();
  });

  it('start rejects launch mutation options', async () => {
    const stored: Record<string, any> = buildAgentConfig({}, {
      env: { OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN: 'https://last-writer.example' },
    }).config;
    const { patch, post, deployments } = installStoredProjection(stored);

    await expect(deployments.start(STORED_AGENT_ID, {
      trustedProxies: ['10.0.0.0/8'],
      registryAuth: { username: 'user', password: 'pass' },
    } as any)).rejects.toThrow(/trustedProxies, registryAuth/);

    expect(patch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('start in Node with no origins issues no launch patch', async () => {
    // Regression: a plain CLI start must touch nothing. With no browser
    // location and no caller origins there is nothing to write, so the start
    // must not fetch or patch the launch config at all.
    const stored: Record<string, any> = buildAgentConfig().config;
    const { patch, deployments } = installStoredProjection(stored);

    await deployments.start(STORED_AGENT_ID);

    expect(patch).not.toHaveBeenCalled();
  });

  it('reports the agent a runtime key speaks for through accessIdentity', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const get = vi.fn().mockResolvedValue({
      user_id: 'user-456',
      auth_type: 'orchestra_key',
      agent_id: agentId,
      tags: ['agents:none', 'runtime=agent', `runtime_agent=${agentId}`],
      capabilities: ['agents:self'],
      key_id: 'key-1',
      key_name: 'runtime',
      team_id: 'team-1',
      plan_id: 'plan-1',
    });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    const identity = await deployments.accessIdentity();

    expect(get).toHaveBeenCalledWith('/deployments/auth/me');
    expect(identity.agentId).toBe(agentId);
    expect(identity.isAgentRuntimeKey).toBe(true);
    expect(identity.userId).toBe('user-456');
    expect(identity.authType).toBe('orchestra_key');
    expect(identity.keyName).toBe('runtime');
  });

  it('distinguishes an exactly agent-scoped key from a runtime key', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const get = vi.fn().mockResolvedValue({
      user_id: 'user-456',
      auth_type: 'orchestra_key',
      agent_id: agentId,
      tags: ['agents:self', `agent:${agentId}`],
    });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    const identity = await deployments.accessIdentity();

    expect(identity.agentId).toBe(agentId);
    expect(identity.isAgentRuntimeKey).toBe(false);
  });

  it('reports no agent for a user credential through accessIdentity', async () => {
    const get = vi.fn().mockResolvedValue({
      user_id: 'user-456',
      auth_type: 'user',
      team_id: 'team-1',
    });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    const identity = await deployments.accessIdentity();

    expect(identity.agentId).toBeNull();
    expect(identity.isAgentRuntimeKey).toBe(false);
    expect(identity.tags).toEqual([]);
    expect(identity.capabilities).toEqual([]);
  });

  it('requires consecutive file API reads and fails fast on a dead agent', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const deployments = new Deployments(
      {} as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    vi.spyOn(deployments, 'get').mockResolvedValue(
      Agent.fromDict({ id: agentId, state: 'RUNNING' }),
    );
    // A wildcard agent domain answers 404 for a route that has not converged
    // yet, so one success proves nothing: the streak has to be unbroken.
    const filesList = vi.spyOn(deployments, 'filesList')
      .mockRejectedValueOnce(new Error('404 page not found'))
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('404 page not found'))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    await deployments.waitForFileApiReady(agentId, { pollMs: 0, timeoutMs: 5_000 });
    expect(filesList).toHaveBeenCalledTimes(5);

    vi.spyOn(deployments, 'get').mockResolvedValue(
      Agent.fromDict({ id: agentId, state: 'FAILED' }),
    );
    await expect(deployments.waitForFileApiReady(agentId, { pollMs: 0, timeoutMs: 5_000 }))
      .rejects.toThrow('is FAILED; its Reef file API will not serve');
  });

  it('times out with the agent state and the last file API error', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const deployments = new Deployments(
      {} as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    vi.spyOn(deployments, 'get').mockResolvedValue(
      Agent.fromDict({ id: agentId, state: 'RUNNING' }),
    );
    // A caller that only sees "timed out" cannot tell a converging route from
    // an Agent that was never going to serve, so the message has to say both.
    vi.spyOn(deployments, 'filesList').mockRejectedValue(new Error('404 page not found'));

    await expect(
      deployments.waitForFileApiReady(agentId, { pollMs: 0, timeoutMs: 0, consecutive: 2 }),
    ).rejects.toThrow(/did not serve 2 consecutive reads.*state=RUNNING.*404 page not found/s);
  });

  it('does not return after a single successful file API read', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const deployments = new Deployments(
      {} as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    vi.spyOn(deployments, 'get').mockResolvedValue(
      Agent.fromDict({ id: agentId, state: 'RUNNING' }),
    );
    const filesList = vi.spyOn(deployments, 'filesList').mockResolvedValue([]);

    await deployments.waitForFileApiReady(agentId, { pollMs: 0, timeoutMs: 5_000 });

    expect(filesList).toHaveBeenCalledTimes(2);
  });

  it('keeps request overrides on deployments list', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({ items: [] }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    await deployments.list({ timeout: 1234, retryStatuses: [502] });

    expect(http.get).toHaveBeenCalledWith('/deployments', undefined, {
      timeout: 1234,
      retryStatuses: [502],
    });
  });

  it('propagates client-level request timeout to deployments HTTP calls', () => {
    const rootHttp = new HTTPClient('https://api.test.hypercli.com', 'hyper_api_test', 4321);
    const directDeployments = new Deployments(rootHttp, undefined, 'https://api.test.hypercli.com/agents');
    expect((directDeployments as any).agentHttp.timeout).toBe(4321);

    const client = new HyperCLI({
      apiKey: 'hyper_api_test',
      apiUrl: 'https://api.test.hypercli.com',
      agentsApiBaseUrl: 'https://api.test.hypercli.com/agents',
      timeout: 9876,
    });
    expect((client.deployments as any).agentHttp.timeout).toBe(9876);
  });

  it('cancels an in-flight runtime-path lookup through the real HTTP layer without retrying', async () => {
    let began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    let fetchSignal: AbortSignal | undefined;
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      fetchSignal = init.signal!;
      fetchSignal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      began();
    }));
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    const deployments = new Deployments(new HTTPClient('https://api.test.hypercli.com', 'test-key'),
      'test-key', 'https://api.test.hypercli.com/agents');
    const pending = deployments.runtimePaths('agent-1', { signal: controller.signal, timeout: 5000, retries: 3 });
    const rejected = expect(pending).rejects.toThrow();
    await started;
    controller.abort();
    await rejected;
    expect(fetchSignal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    'CREATING',
    'STARTING',
    'RESTORING',
    'RUNNING',
    'STOPPING',
    'STOPPED',
    'ARCHIVING',
    'ARCHIVED',
    'DELETED',
    'FAILED',
  ] as const)('hydrates canonical lifecycle state %s', async (state) => {
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state,
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const agent = await deployments.get('agent-123');

    expect(agent.state).toBe(state);
  });

  it('classifies archive and deletion states without closing AgentState', () => {
    expect(CANONICAL_AGENT_STATES).toEqual([
      'CREATING',
      'STARTING',
      'RESTORING',
      'RUNNING',
      'STOPPING',
      'STOPPED',
      'ARCHIVING',
      'ARCHIVED',
      'FAILED',
      'NO_NAMESPACE',
      'DELETED',
    ]);
    expect([...AGENT_TRANSITIONAL_STATES]).toEqual([
      'CREATING',
      'STARTING',
      'RESTORING',
      'STOPPING',
      'ARCHIVING',
    ]);
    expect([...AGENT_RUNTIME_INACTIVE_STATES]).toEqual([
      'STOPPED',
      'ARCHIVING',
      'ARCHIVED',
      'FAILED',
      'NO_NAMESPACE',
      'DELETED',
    ]);
    expect(isAgentTransitionalState('archiving')).toBe(true);
    expect(isAgentRuntimeInactiveState('archived')).toBe(true);
    expect(isAgentRuntimeInactiveState('no_namespace')).toBe(true);
    expect(isAgentTransitionalState('FUTURE_SERVER_STATE')).toBe(false);
  });

  it.each([
    [{ since_seconds: 421 }, 421],
    [{ since_seconds: null }, null],
    [{ since_seconds: 'soon' }, null],
    [{ since_seconds: -5 }, null],
    // An older Backend sends no field at all: the age is unknown, never zero.
    [{}, null],
  ] as const)('maps wire fields $0 to sinceSeconds $1', async (fields, expected) => {
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'STOPPING',
        ...fields,
      }),
    } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    const agent = await deployments.get('agent-123');

    expect(agent.sinceSeconds).toBe(expected);
    expect(Agent.fromDict({ id: 'bare', user_id: 'user-456', state: 'STOPPING' }).sinceSeconds).toBeNull();
  });

  it.each([
    ['ARCHIVING', true, false, false],
    ['ARCHIVED', false, true, false],
    ['DELETED', false, false, true],
  ] as const)('exposes public lifecycle semantics for %s', async (state, transitioning, archived, deleted) => {
    const http = {
      get: vi.fn().mockResolvedValue({ id: 'agent-123', user_id: 'user-456', state }),
    } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    const agent = await deployments.get('agent-123');

    expect(agent.isTransitioning).toBe(transitioning);
    expect(agent.isArchived).toBe(archived);
    expect(agent.isDeleted).toBe(deleted);
  });

  it.each(['CREATING', 'STARTING', 'RESTORING', 'STOPPING', 'ARCHIVING'] as const)(
    'waitForState treats transitional state %s as a valid intermediate observation',
    async (state) => {
      const http = {
        get: vi.fn().mockResolvedValue({ id: 'agent-123', user_id: 'user-456', state }),
      } as unknown as HTTPClient;
      const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
      installReadySubscription(deployments);

      await expect(deployments.waitForState('agent-123', [state], 100)).resolves.toMatchObject({ state });
    },
  );

  it('hydrates canonical starting state', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'STARTING',
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const agent = await deployments.get('agent-123');

    expect(agent.state).toBe('STARTING');
  });

  it.each(['STOPPED', 'ARCHIVED', 'DELETED', 'FAILED'] as const)(
    'fails waitRunning promptly on terminal state %s',
    async (state) => {
      const http = {
        get: vi.fn().mockResolvedValue({
          id: 'agent-123',
          user_id: 'user-456',
          state,
        }),
      } as unknown as HTTPClient;

      const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
      installReadySubscription(deployments);

      await expect(deployments.waitRunning('agent-123', 100, 0)).rejects.toThrow(
        `Agent entered ${state} while waiting for RUNNING`,
      );
    },
  );

  it('ignores an archived snapshot from an older accepted launch epoch', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({
        id: 'agent-123',
        state: 'ARCHIVED',
        launch_epoch: 9,
      })
      .mockResolvedValueOnce({
        id: 'agent-123',
        state: 'RUNNING',
        launch_epoch: 10,
      });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    vi.spyOn(deployments, 'subscribe').mockImplementation(async (handler, options = {}) => {
      await options.onReady?.();
      await handler({
        type: 'deployment.transition',
        agent_id: 'agent-123',
        state: 'RUNNING',
        launch_epoch: 10,
      });
      if (!options.signal?.aborted) {
        await new Promise<void>((resolve) => {
          options.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      }
    });

    const agent = await deployments.waitRunning('agent-123', 1_000, 0, 10);

    expect(agent.state).toBe('RUNNING');
    expect(agent.launchEpoch).toBe(10);
  });

  it('tolerates a transient terminal snapshot published under the accepted launch epoch', async () => {
    // Accepting a start stamps the new launch epoch a beat before the state
    // leaves STOPPED, so the first read after acceptance can be STOPPED with
    // the accepted epoch. That is not a terminal launch.
    vi.useFakeTimers();
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 'agent-123', state: 'STOPPED', launch_epoch: 10 })
      .mockResolvedValueOnce({ id: 'agent-123', state: 'STARTING', launch_epoch: 10 })
      .mockResolvedValue({ id: 'agent-123', state: 'RUNNING', launch_epoch: 10 });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    installReadySubscription(deployments);

    const waiting = deployments.waitRunning('agent-123', 5_000, 100, 10);
    await vi.advanceTimersByTimeAsync(300);

    await expect(waiting).resolves.toMatchObject({ state: 'RUNNING', launchEpoch: 10 });
  });

  it('still fails when the terminal state survives a second observation', async () => {
    vi.useFakeTimers();
    const get = vi.fn().mockResolvedValue({ id: 'agent-123', state: 'STOPPED', launch_epoch: 10 });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    installReadySubscription(deployments);

    const waiting = deployments.waitRunning('agent-123', 5_000, 100, 10);
    const settled = expect(waiting).rejects.toThrow('Agent entered STOPPED while waiting for RUNNING');
    await vi.advanceTimersByTimeAsync(300);
    await settled;
  });

  it('reconciles authoritative state when a transition event is missed', async () => {
    vi.useFakeTimers();
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 'agent-123', state: 'STARTING', launch_epoch: 10 })
      .mockResolvedValueOnce({ id: 'agent-123', state: 'RUNNING', launch_epoch: 10 });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    installReadySubscription(deployments);

    const waiting = deployments.waitRunning('agent-123', 1_000, 100, 10);
    await vi.advanceTimersByTimeAsync(100);

    await expect(waiting).resolves.toMatchObject({ state: 'RUNNING', launchEpoch: 10 });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('polls authoritative state before the deployment event subscription is ready', async () => {
    vi.useFakeTimers();
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 'agent-123', state: 'STARTING', launch_epoch: 10 })
      .mockResolvedValueOnce({ id: 'agent-123', state: 'RUNNING', launch_epoch: 10 });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    vi.spyOn(deployments, 'subscribe').mockImplementation(async (_handler, options = {}) => {
      if (options.signal?.aborted) return;
      await new Promise<void>((resolve) => {
        options.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    });

    const waiting = deployments.waitRunning('agent-123', 1_000, 100, 10);
    await vi.advanceTimersByTimeAsync(100);

    await expect(waiting).resolves.toMatchObject({ state: 'RUNNING', launchEpoch: 10 });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps polling when the deployment event subscription fails', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 'agent-123', state: 'STARTING', launch_epoch: 10 })
      .mockResolvedValueOnce({ id: 'agent-123', state: 'RUNNING', launch_epoch: 10 });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    vi.spyOn(deployments, 'subscribe').mockRejectedValue(new Error('Deployment events unavailable'));

    await expect(deployments.waitRunning('agent-123', 1_000, 1, 10)).resolves.toMatchObject({
      state: 'RUNNING',
      launchEpoch: 10,
    });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('performs a final authoritative read at the timeout boundary', async () => {
    vi.useFakeTimers();
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 'agent-123', state: 'STARTING', launch_epoch: 10 })
      .mockResolvedValueOnce({ id: 'agent-123', state: 'RUNNING', launch_epoch: 10 });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    installReadySubscription(deployments);

    const waiting = deployments.waitRunning('agent-123', 100, 1_000, 10);
    await vi.advanceTimersByTimeAsync(100);

    await expect(waiting).resolves.toMatchObject({ state: 'RUNNING', launchEpoch: 10 });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('includes only the latest REST state when waitRunning times out', async () => {
    vi.useFakeTimers();
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'RESTORING',
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    installReadySubscription(deployments);

    const assertion = expect(deployments.waitRunning('agent-123', 1_000, 100)).rejects.toThrow(
      'Timed out waiting for agent agent-123 to reach RUNNING (last=RESTORING)',
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
  });

  it('hydrates metadata on agent responses', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'running',
        meta: {
          ui: {
            avatar: {
              image: 'data:image/png;base64,abc',
              icon_index: 3,
            },
          },
          internal: {
            ignored: true,
          },
        },
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const agent = await deployments.get('agent-123');

    expect(agent.meta).toEqual({
      ui: {
        avatar: {
          image: 'data:image/png;base64,abc',
          icon_index: 3,
        },
      },
      internal: {
        ignored: true,
      },
    });
  });

  it('reads env, Secret names, and one exact Secret through generic Agent APIs', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/env')) {
        return { agent_id: 'agent-123', env: { PLAIN: 'value' }, launch_epoch: 4 };
      }
      if (path.endsWith('/secrets')) {
        return { agent_id: 'agent-123', names: ['TOKEN'], launch_epoch: 4 };
      }
      if (path.endsWith('/secrets/TOKEN')) {
        return { agent_id: 'agent-123', key: 'TOKEN', value: 'secret-value', launch_epoch: 4 };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const agent = Agent.fromDict({ id: 'agent-123', state: 'RUNNING', launch_epoch: 4 });
    agent._deployments = deployments;

    await expect(agent.env()).resolves.toEqual({ PLAIN: 'value' });
    await expect(agent.secretNames()).resolves.toEqual(['TOKEN']);
    await expect(agent.secret('TOKEN')).resolves.toBe('secret-value');
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      '/deployments/agent-123/env',
      '/deployments/agent-123/secrets',
      '/deployments/agent-123/secrets/TOKEN',
    ]);
  });

  it('creates exact-agent scoped child keys', async () => {
    const http = {
      post: vi.fn().mockResolvedValue({
        key_id: 'key-123',
        api_key: 'hyper_api_scoped',
        tags: ['agent:agent-123'],
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const result = await deployments.createScopedKey('agent-123', 'agent-client');

    expect(result.api_key).toBe('hyper_api_scoped');
    expect((http.post as any).mock.calls[0]).toEqual([
      '/deployments/agent-123/keys',
      { name: 'agent-client' },
    ]);
  });

  it('resolves unique agent names before lifecycle calls', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === '/deployments') {
        return {
          items: [{
            id: '11111111-1111-4111-8111-111111111111',
            user_id: 'user-456',
            name: 'clear-window-works',
            handle: 'coder',
            state: 'STOPPED',
          }],
        };
      }
      if (path === '/deployments/11111111-1111-4111-8111-111111111111') {
        return {
          id: '11111111-1111-4111-8111-111111111111',
          user_id: 'user-456',
          name: 'clear-window-works',
          handle: 'coder',
          state: 'STOPPED',
        };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    const post = vi.fn(async () => ({
      id: '11111111-1111-4111-8111-111111111111',
      user_id: 'user-456',
      name: 'clear-window-works',
      handle: 'coder',
      state: 'STARTING',
    }));
    const http = { get, post } as unknown as HTTPClient;
    (http as any).patch = vi.fn();
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    const result = await deployments.start('clear-window-works');

    expect(result.id).toBe('11111111-1111-4111-8111-111111111111');
    expect(post).toHaveBeenCalledWith(
      '/deployments/11111111-1111-4111-8111-111111111111/start',
      undefined,
      { retries: 1 },
    );
    expect((http as any).patch).not.toHaveBeenCalled();

    const handleResult = await deployments.get('coder');

    expect(handleResult.id).toBe('11111111-1111-4111-8111-111111111111');
    expect(get).not.toHaveBeenCalledWith('/deployments/coder');
  });

  it('starts OpenClaw without launch mutation', async () => {
    const post = vi.fn().mockResolvedValue({
      id: 'agent-pro',
      user_id: 'user-456',
      state: 'STARTING',
      runtime: 'openclaw_acp',
    });
    const patch = vi.fn().mockResolvedValue({
      id: 'agent-sync-presence',
      user_id: 'user-456',
      state: 'STOPPED',
    });
    const deployments = new Deployments(
      { patch, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    const agentId = '11111111-1111-4111-8111-111111111111';
    await expect(deployments.start(agentId, { launchConfig: buildAgentConfig().config } as any))
      .rejects.toThrow(/no longer accepts launch mutation options: launchConfig/);
    await deployments.start(agentId);

    expect(patch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(`/deployments/${agentId}/start`, undefined, { retries: 1 });
  });

  it('generic update uses the sync root without an independent full-sync knob', async () => {
    const post = vi.fn().mockResolvedValue({
      id: 'agent-sync-all',
      user_id: 'user-456',
      state: 'STARTING',
      runtime: 'openclaw',
    });
    const patch = vi.fn(async () => ({
      id: 'agent-sync-all',
      user_id: 'user-456',
      state: 'STOPPED',
      runtime: 'openclaw',
    }));
    const deployments = new Deployments(
      { patch, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    const launchConfig = buildAgentConfig({}, {
      syncInclude: ['src'],
      syncExclude: ['tmp'],
    }).config;
    await deployments.update(
      '11111111-1111-4111-8111-111111111111',
      { launchConfig },
    );

    expect(patch.mock.calls[0][1].launch_config.sync_include).toEqual(['src']);
    expect(patch.mock.calls[0][1].launch_config).not.toHaveProperty('sync_enabled');
    expect(patch.mock.calls[0][1].launch_config).not.toHaveProperty('sync_exclude');
  });

  it('distinguishes omitted and explicit null sync fields when updating', async () => {
    const post = vi.fn().mockResolvedValue({
      id: 'agent-sync-presence',
      user_id: 'user-456',
      state: 'STARTING',
    });
    const patch = vi.fn(async () => ({
      id: 'agent-sync-presence',
      user_id: 'user-456',
      state: 'STOPPED',
    }));
    const deployments = new Deployments(
      { patch, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const agentId = '11111111-1111-4111-8111-111111111111';

    const configs = [
      buildAgentConfig().config,
      buildAgentConfig({}, { syncInclude: null }).config,
      buildAgentConfig({}, { syncExclude: null }).config,
    ];
    for (const launchConfig of configs) await deployments.update(agentId, { launchConfig });

    expect(patch.mock.calls[0][1].launch_config).not.toHaveProperty('sync_include');
    expect(patch.mock.calls[0][1].launch_config).not.toHaveProperty('sync_exclude');
    expect(patch.mock.calls[1][1].launch_config).toHaveProperty('sync_include', null);
    expect(patch.mock.calls[1][1].launch_config).not.toHaveProperty('sync_exclude');
    expect(patch.mock.calls[2][1].launch_config).toHaveProperty('sync_exclude', null);
    expect(patch.mock.calls[2][1].launch_config).not.toHaveProperty('sync_include');
  });

  it('retains the backend-hydrated launch config after start', async () => {
    const persistedLaunchConfig = {
      image: 'ghcr.io/hypercli/hypercli-opencode:prod',
      command: ['/usr/local/bin/hyper-acp'],
      env: { BUZZ_RELAY_URL: 'wss://buzz.example.test' },
      restart: false,
    };
    const post = vi.fn().mockResolvedValue({
      id: '11111111-1111-4111-8111-111111111111',
      user_id: 'user-456',
      state: 'STARTING',
      runtime: 'opencode',
      launch_config: persistedLaunchConfig,
    });
    const patch = vi.fn();
    const deployments = new Deployments(
      { patch, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    const result = await deployments.start('11111111-1111-4111-8111-111111111111');

    expect(result.launchConfig).toEqual(persistedLaunchConfig);
  });

  it('searches the web through the Brave proxy', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ web: { results: [{ title: 'HyperCLI', url: 'https://hypercli.com' }] } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const deployments = new Deployments(
      new HTTPClient('https://api.test.hypercli.com', 'hyper_api_test'),
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const result = await deployments.webSearch('hypercli', { count: 1 });

    expect(result.web?.results?.[0]?.title).toBe('HyperCLI');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.test.hypercli.com/agents/brave/res/v1/web/search?q=hypercli&count=1',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-Subscription-Token': 'hyper_api_test' }),
        method: 'GET',
      }),
    );
    vi.unstubAllGlobals();
  });

  it('updates agents through the public patch surface', async () => {
    const http = {
      patch: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'stopped',
        cpu: 4,
        memory: 4,
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const agent = await deployments.update('agent-123', {
      name: 'Marketing',
      size: 'large',
      launchConfig: {
        image: 'ghcr.io/hypercli/hypercli-openclaw:custom',
        env: { FOO: 'bar' },
      },
      refreshFromLagoon: true,
    });

    expect(agent.id).toBe('agent-123');
    // The backend UpdateAgentRequest is extra="forbid": only name/handle/size/
    // launch_config may be sent; refresh_from_lagoon is dropped client-side.
    expect((http.patch as any).mock.calls[0]).toEqual([
      '/deployments/agent-123',
      {
        name: 'Marketing',
        size: 'large',
        launch_config: {
          image: 'ghcr.io/hypercli/hypercli-openclaw:custom',
          env: { FOO: 'bar' },
        },
      },
    ]);
    expect((http.patch as any).mock.calls[0][1]).not.toHaveProperty('display_name');
    expect((http.patch as any).mock.calls[0][1]).not.toHaveProperty('refresh_from_lagoon');
    expect((http.patch as any).mock.calls[0][1]).not.toHaveProperty('error');
  });

  it('uploads profile images through the deployments API', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        id: 'agent-123',
        avatar_url: 'https://cdn.example.test/prod/user-456/agent-123.png',
        s3_key: 'prod/user-456/agent-123.png',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const http = new HTTPClient('https://api.test.hypercli.com/agents', 'hyper_api_test');
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const file = new Blob(['png'], { type: 'image/png' });

    const result = await deployments.uploadProfileImage('agent-123', file);

    expect(result).toEqual({
      id: 'agent-123',
      avatar_url: 'https://cdn.example.test/prod/user-456/agent-123.png',
      s3_key: 'prod/user-456/agent-123.png',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.test.hypercli.com/agents/deployments/agent-123/profile-image',
      expect.objectContaining({
        method: 'POST',
        body: file,
      }),
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer hyper_api_test');
    expect(headers.get('Content-Type')).toBe('image/png');
  });

  it('deletes profile images through the deployments API', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        id: 'agent-123',
        avatar_url: null,
        s3_key: null,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const http = new HTTPClient('https://api.test.hypercli.com/agents', 'hyper_api_test');
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    await expect(deployments.deleteProfileImage('agent-123')).resolves.toEqual({
      id: 'agent-123',
      avatar_url: null,
      s3_key: null,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.test.hypercli.com/agents/deployments/agent-123/profile-image',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('starts Slack OAuth through the relay REST endpoint', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        authorize_url: 'https://slack.com/oauth/v2/authorize?state=abc',
        expires_at: '2026-07-19T13:30:00+00:00',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await startSlackOAuth({
      relayBaseUrl: 'https://api.agents.dev.hypercli.com/',
      token: 'app-jwt',
    });

    expect(result).toEqual({
      authorizeUrl: 'https://slack.com/oauth/v2/authorize?state=abc',
      expiresAt: '2026-07-19T13:30:00+00:00',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.dev.hypercli.com/slack/oauth/start',
      expect.objectContaining({
        method: 'GET',
        headers: {
          Authorization: 'Bearer app-jwt',
        },
      }),
    );
  });

  it('reads Slack install status through the relay REST endpoint', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        connected: true,
        team_id: 'T123',
        team_name: 'Test Workspace',
        bot_user_id: 'U123',
        installer_user_id: 'UINSTALLER',
        updated_at: '2026-07-19T13:30:00+00:00',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await getSlackInstallStatus({
      relayBaseUrl: 'https://api.agents.dev.hypercli.com/',
      token: 'app-jwt',
    });

    expect(result).toEqual({
      connected: true,
      teamId: 'T123',
      teamName: 'Test Workspace',
      botUserId: 'U123',
      installerUserId: 'UINSTALLER',
      updatedAt: '2026-07-19T13:30:00+00:00',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.dev.hypercli.com/slack/install',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer app-jwt' },
      }),
    );
  });

  it('attaches an agent to hosted Slack relay through the relay REST endpoint', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        connected: true,
        agent_id: 'agent-123',
        gateway_id: 'agent:agent-123',
        restart_required: true,
        team_id: 'T123',
        team_name: 'Test Workspace',
        bot_user_id: 'U123',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await attachSlackRelayAgent({
      relayBaseUrl: 'https://api.agents.dev.hypercli.com/',
      token: 'app-jwt',
      agentId: 'agent-123',
    });

    expect(result).toEqual({
      connected: true,
      agentId: 'agent-123',
      gatewayId: 'agent:agent-123',
      restartRequired: true,
      teamId: 'T123',
      teamName: 'Test Workspace',
      botUserId: 'U123',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.dev.hypercli.com/slack/agents/agent-123/relay',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer app-jwt' },
      }),
    );
  });

  it('lists Slack directory conversations and users through the relay REST endpoints', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://api.dev.hypercli.com/slack/directory/conversations')) {
        return new Response(
          JSON.stringify({
            conversations: [{
              id: 'C0123456789',
              name: 'product-pps',
              is_channel: true,
              is_member: true,
              is_private: false,
              topic: { value: 'not surfaced' },
            }],
            next_cursor: 'next-conv',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://api.dev.hypercli.com/slack/directory/users')) {
        return new Response(
          JSON.stringify({
            users: [{
              id: 'U0123456789',
              name: 'dmitry',
              real_name: 'Dmitry Nedospasov',
              team_id: 'T123',
              is_bot: false,
              deleted: false,
              profile: { email: 'not-surfaced@example.test' },
            }],
            next_cursor: 'next-user',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(listSlackDirectoryConversations({
      relayBaseUrl: 'https://api.agents.dev.hypercli.com/',
      token: 'app-jwt',
      cursor: 'cursor-a',
      limit: 25,
      types: 'public_channel,private_channel',
    })).resolves.toEqual({
      conversations: [{
        id: 'C0123456789',
        name: 'product-pps',
        isChannel: true,
        isGroup: null,
        isIm: null,
        isMpim: null,
        isMember: true,
        isPrivate: false,
      }],
      nextCursor: 'next-conv',
    });
    await expect(listSlackDirectoryUsers({
      relayBaseUrl: 'https://api.agents.dev.hypercli.com/',
      token: 'app-jwt',
      limit: 10,
    })).resolves.toEqual({
      users: [{
        id: 'U0123456789',
        name: 'dmitry',
        realName: 'Dmitry Nedospasov',
        teamId: 'T123',
        isBot: false,
        deleted: false,
      }],
      nextCursor: 'next-user',
    });
    expect(fetchMock).toHaveBeenNthCalledWith(1,
      'https://api.dev.hypercli.com/slack/directory/conversations?cursor=cursor-a&limit=25&types=public_channel%2Cprivate_channel',
      expect.objectContaining({ method: 'GET', headers: { Authorization: 'Bearer app-jwt' } }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(2,
      'https://api.dev.hypercli.com/slack/directory/users?limit=10',
      expect.objectContaining({ method: 'GET', headers: { Authorization: 'Bearer app-jwt' } }),
    );
  });

  it('attaches hosted Slack relay through a deployment client using agent names', async () => {
    const http = {
      get: vi.fn(async (path: string) => {
        if (path === '/deployments') {
          return {
            items: [{
              id: '11111111-1111-4111-8111-111111111111',
              user_id: 'user-456',
              name: 'clear-window-works',
              state: 'STOPPED',
            }],
          };
        }
        if (path === '/deployments/11111111-1111-4111-8111-111111111111') {
          return {
            id: '11111111-1111-4111-8111-111111111111',
            user_id: 'user-456',
            name: 'clear-window-works',
            state: 'STOPPED',
          };
        }
        throw new Error(`unexpected GET ${path}`);
      }),
    } as unknown as HTTPClient;
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        connected: true,
        agent_id: '11111111-1111-4111-8111-111111111111',
        gateway_id: 'agent:11111111-1111-4111-8111-111111111111',
        restart_required: true,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const result = await deployments.attachSlackRelayAgent('clear-window-works', {
      relayBaseUrl: 'https://api.agents.hypercli.com',
    });

    expect(result.agentId).toBe('11111111-1111-4111-8111-111111111111');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.hypercli.com/slack/agents/11111111-1111-4111-8111-111111111111/relay',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer hyper_api_test' },
      }),
    );
  });

  it('detects desktop from explicit launch config and hydrated routes only', () => {
    expect(launchConfigHasDesktop({ env: { HYPER_DESKTOP_ENABLED: '1' } })).toBe(true);
    expect(launchConfigHasDesktop({
      env: { HYPER_DESKTOP_ENABLED: '0' },
      routes: { desktop: { port: 3000, auth: true, prefix: 'screen' } },
    })).toBe(false);
    expect(launchConfigHasDesktop({ routes: { desktop: { port: 3000, auth: true, prefix: 'screen' } } })).toBe(true);
    expect(launchConfigHasDesktop({ routes: { browser: { port: 3000, auth: true, prefix: 'desktop' } } })).toBe(true);
    expect(launchConfigHasDesktop({ image: 'ghcr.io/hypercli/hypercli-openclaw:prod' })).toBe(false);
    expect(agentConfigHasDesktop({ routes: { desktop: { port: 3000, auth: true, prefix: 'desktop' } } })).toBe(true);
    expect(agentConfigHasDesktop({
      launchConfig: { env: { HYPER_DESKTOP_ENABLED: 'false' } },
      routes: { desktop: { port: 3000, auth: true, prefix: 'desktop' } },
    })).toBe(false);
  });

  it('reads named and indexed paths directly from a launch config', () => {
    const config = { routes: { desktop: { port: 3000 } }, command: ['run', '--debug'] };
    expect(getLaunchConfigValue(config, 'routes.desktop.port')).toBe(3000);
    expect(getLaunchConfigValue(config, 'command[1]')).toBe('--debug');
    expect(getLaunchConfigValue(config, 'routes.missing.port')).toBeUndefined();
  });

  it('exposes desktop capability on agents', () => {
    const agent = Agent.fromDict({
      id: 'agent-123',
      user_id: 'user-456',
      state: 'running',
      hostname: 'agent.hypercli.com',
      routes: { desktop: { port: 3000, auth: true, prefix: 'screen' } },
    });

    expect(agent.hasDesktop).toBe(true);
    expect(agent.desktopUrl).toBe('https://screen-agent.hypercli.com');
  });

  it('builds browser desktop auth URLs with scaled noVNC redirects', () => {
    const url = buildBrowserDesktopUrl('https://desktop-agent.hypercli.com', ' jwt-123 ');

    expect(url).toBe('https://desktop-agent.hypercli.com/_jwt_auth?jwt=jwt-123&redirect=vnc_lite.html%3Fscale%3Dtrue');
  });

  it('hydrates new API agent fields without image_url fallback', () => {
    const agent = Agent.fromDict({
      id: 'agent-123',
      user_id: 'user-456',
      state: 'external_ready',
      name: 'Legacy name',
      handle: 'claw',
      display_name: 'HyperClaw',
      avatar_url: 'https://cdn.example/avatar.png',
      avatar_audio_url: 'https://cdn.example/voice.mp3',
      display_identity: {
        display_name: 'HyperClaw Coder',
        avatar_url: 'https://cdn.example/coder.png',
        channel_overrides: {},
      },
      image_url: 'https://cdn.example/legacy.png',
      runtime: 'openclaw',
      managed: true,
      is_launchable: false,
      launch_config: { image: 'ghcr.io/hypercli/hypercli-openclaw:prod' },
      gateway_id: 'gateway-123',
      relay_key: { api_key: 'hyper_api_secret', key_id: 'key-123' },
    } as any);

    expect(agent.handle).toBe('claw');
    expect(agent.displayName).toBe('HyperClaw');
    expect(agent.avatarUrl).toBe('https://cdn.example/avatar.png');
    expect(agent.avatarAudioUrl).toBe('https://cdn.example/voice.mp3');
    expect(agent.displayIdentity).toEqual({
      display_name: 'HyperClaw Coder',
      avatar_url: 'https://cdn.example/coder.png',
      channel_overrides: {},
    });
    expect(agent.runtime).toBe('openclaw');
    expect(agent.managed).toBe(true);
    expect(agent.isLaunchable).toBe(false);
    expect(agent.launchConfig).toEqual({ image: 'ghcr.io/hypercli/hypercli-openclaw:prod' });
    expect(agent.gatewayId).toBe('gateway-123');
    expect(agent.relayKey).toEqual({ api_key: 'hyper_api_secret', key_id: 'key-123' });

    const legacy = Agent.fromDict({
      id: 'agent-456',
      user_id: 'user-456',
      state: 'external_ready',
      image_url: 'https://cdn.example/legacy.png',
      managed: false,
    } as any);
    expect(legacy.avatarUrl).toBeNull();
    expect(legacy.avatarAudioUrl).toBeNull();
    expect(legacy.managed).toBe(false);
    expect(legacy.isLaunchable).toBe(false);
  });

  it('builds browser desktop auth URLs with query-preserving redirects', () => {
    const url = buildBrowserDesktopUrl('https://desktop-agent.hypercli.com/', 'jwt-123', {
      redirect: 'vnc_lite.html?autoconnect=1',
    });

    expect(url).toBe('https://desktop-agent.hypercli.com/_jwt_auth?jwt=jwt-123&redirect=vnc_lite.html%3Fautoconnect%3D1%26scale%3Dtrue');

    const full = buildBrowserDesktopUrl('https://desktop-agent.hypercli.com/', 'jwt-123', {
      redirect: 'vnc.html?autoconnect=true',
    });
    expect(full).toBe('https://desktop-agent.hypercli.com/_jwt_auth?jwt=jwt-123&redirect=vnc.html%3Fautoconnect%3Dtrue%26resize%3Dscale');
  });

  it('exposes browser desktop auth URL construction on agents', () => {
    const agent = Agent.fromDict({
      id: 'agent-123',
      user_id: 'user-456',
      state: 'running',
      hostname: 'agent.hypercli.com',
    });

    expect(agent.browserDesktopUrl('jwt-123')).toBe('https://desktop-agent.hypercli.com/_jwt_auth?jwt=jwt-123&redirect=vnc_lite.html%3Fscale%3Dtrue');
  });

  it('supports bound resize on hydrated agents', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'stopped',
        cpu: 2,
        memory: 2,
      }),
      patch: vi.fn().mockResolvedValue({
        id: 'agent-123',
        user_id: 'user-456',
        state: 'stopped',
        cpu: 4,
        memory: 4,
      }),
    } as unknown as HTTPClient;

    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const agent = await deployments.get('agent-123');
    const resized = await agent.resize({ size: 'large' });

    expect(resized.cpu).toBe(4);
    expect((http.patch as any).mock.calls[0]).toEqual([
      '/deployments/agent-123',
      { size: 'large' },
    ]);
  });

  it('returns file response MIME metadata and forwards preview cancellation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'Content-Type': 'image/png' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const http = {
      post: vi.fn().mockResolvedValue({
        url: 'https://agent.example.test/_reef',
        token: 'reef-token',
        expires_at: '2026-08-15T00:05:00Z',
      }),
    } as unknown as HTTPClient;
    const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
    const abortController = new AbortController();

    const result = await deployments.fileReadBytesWithMetadata(
      'agent-123',
      '.openclaw/workspace/preview.png',
      { maxBytes: 16, signal: abortController.signal },
    );

    expect(result.content).toEqual(new Uint8Array([1, 2, 3]));
    expect(result.mimeType).toBe('image/png');
    expect(http.post).toHaveBeenCalledWith('/deployments/agent-123/files/token', undefined, {
      redirect: 'error',
      signal: abortController.signal,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://agent.example.test/_reef/files/.openclaw/workspace/preview.png');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      signal: abortController.signal,
      redirect: 'error',
    });
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Headers).get('Authorization')).toBe('Bearer reef-token');
  });

  it('stops a chunked file read when it crosses the requested byte limit', async () => {
    const response = new Response(new globalThis.ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5, 6]));
        controller.close();
      },
    }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const deployments = new Deployments({
      post: vi.fn().mockResolvedValue({
        url: 'https://agent.example.test/_reef',
        token: 'reef-token',
        expires_at: '2026-08-15T00:05:00Z',
      }),
    } as unknown as HTTPClient, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    await expect(deployments.fileReadBytes(
      'agent-123',
      '.openclaw/workspace/large.txt',
      { maxBytes: 4 },
    )).rejects.toThrow(/exceeds the .* read limit/i);
  });

  it('mints a fresh token for every file operation and sends bytes only to Reef', async () => {
    const post = vi.fn().mockResolvedValue({
      url: 'https://agent.example.test/_reef',
      token: 'reef-token',
      expires_at: '2026-08-15T00:05:00Z',
    });
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      const headers = init.headers as Headers;
      expect(headers.get('Authorization')).toBe('Bearer reef-token');
      expect(headers.get('Authorization')).not.toBe('Bearer hyper_api_test');
      expect(init.redirect).toBe('error');
      if (url.endsWith('/directories/workspace')) {
        return new Response(JSON.stringify({
          type: 'directory',
          prefix: 'workspace/',
          directories: [],
          files: [{ name: 'a.txt', path: 'workspace/a.txt', type: 'file' }],
        }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (init.method === 'PUT') {
        expect(headers.get('Content-Type')).toBe('application/octet-stream');
        expect(new Uint8Array(init.body as ArrayBuffer)).toEqual(new TextEncoder().encode('updated'));
        return new Response(JSON.stringify({ status: 'ok' }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (init.method === 'DELETE') {
        expect(url).toContain('?recursive=true');
        return new Response(JSON.stringify({ status: 'ok' }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('hello', { headers: { 'Content-Type': 'text/plain' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const deployments = new Deployments({ post } as unknown as HTTPClient, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    await expect(deployments.filesList('agent-123', 'workspace')).resolves.toHaveLength(1);
    await expect(deployments.fileRead('agent-123', 'workspace/a.txt')).resolves.toBe('hello');
    await expect(deployments.fileWrite('agent-123', 'workspace/a.txt', 'updated')).resolves.toEqual({ status: 'ok' });
    await expect(deployments.fileDelete('agent-123', 'workspace/a.txt', { recursive: true })).resolves.toEqual({ status: 'ok' });

    expect(post).toHaveBeenCalledTimes(4);
    expect(post).toHaveBeenCalledWith('/deployments/agent-123/files/token', undefined, {
      redirect: 'error',
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://agent.example.test/_reef/directories/workspace',
      'https://agent.example.test/_reef/files/workspace/a.txt',
      'https://agent.example.test/_reef/files/workspace/a.txt',
      'https://agent.example.test/_reef/files/workspace/a.txt?recursive=true',
    ]);
  });

  it.each([
    'http://agent.example.test/_reef',
    'https://agent.example.test/_reef/',
    'https://agent.example.test/_reef//',
    'https://agent.example.test/_reef/files',
    'https://agent.example.test/_reef?x=1',
    'https://agent.example.test/_reef#fragment',
    `https://agent.example.test/_reef${'-sync'}`,
    `https://agent.example.test/_reef${'_sync'}`,
  ])('rejects invalid direct Reef locator %s before sending file requests', async (url) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const deployments = new Deployments({
      post: vi.fn().mockResolvedValue({
        url,
        token: 'reef-token',
        expires_at: '2026-08-15T00:05:00Z',
      }),
    } as unknown as HTTPClient, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    await expect(deployments.filesList('agent-123')).rejects.toThrow(/invalid Agent file token/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves direct Reef HTTP errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ detail: 'forbidden' }),
      { status: 403, headers: { 'Content-Type': 'application/json' } },
    )));
    const deployments = new Deployments({
      post: vi.fn().mockResolvedValue({
        url: 'https://agent.example.test/_reef',
        token: 'reef-token',
        expires_at: '2026-08-15T00:05:00Z',
      }),
    } as unknown as HTTPClient, 'hyper_api_test', 'https://api.test.hypercli.com/agents');

    await expect(deployments.fileRead('agent-123', 'workspace/private.txt'))
      .rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining('forbidden') });
  });

  it.each(['openclaw_acp', 'hermes_acp'])(
    'hydrates runtime %s to the ACP-facing Agent',
    async (runtime) => {
      const http = {
        get: vi.fn().mockResolvedValue({
          id: 'agent-123',
          user_id: 'user-456',
          state: 'running',
          runtime,
        }),
      } as unknown as HTTPClient;

      const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
      const agent = await deployments.get('agent-123');

      expect(agent).toBeInstanceOf(Agent);
      expect(agent.runtime).toBe(runtime);
    },
  );

  it('exposes the ACP surface on ACP-capable runtimes without dialing', () => {
    const agent = Agent.fromDict({ id: 'agent-acp', user_id: 'user-1', state: 'RUNNING', runtime: 'opencode' });
    expect(agent.acpPool).toBeDefined();
    expect(agent.auth).toBeDefined();
  });

  it('exposes ACP independently of runtime labels while retaining binding requirements', async () => {
    const generic = Agent.fromDict({ id: 'agent-generic', user_id: 'user-1', state: 'RUNNING', runtime: 'generic' });
    await expect(generic.acpConnect()).rejects.toThrow(/not bound to a Deployments client/);
    expect(generic.acpPool).toBeDefined();
    expect(() => generic.auth).toThrow(/Runtime authentication is not available/);
  });

  it.each(['hermes_acp', 'openclaw_acp'])(
    'createAgent accepts a backend response labeled %s',
    async (runtime) => {
      const http = {
        post: vi.fn().mockResolvedValue({
          id: 'agent-123',
          user_id: 'user-456',
          state: 'stopped',
          runtime,
        }),
      } as unknown as HTTPClient;

      const deployments = new Deployments(http, 'hyper_api_test', 'https://api.test.hypercli.com/agents');
      const agent = await deployments.createAgent(runtime, { name: 'agent' });

      expect(agent).toBeInstanceOf(Agent);
      expect(agent.runtime).toBe(runtime);
    },
  );

  it('hydrates OpenClaw runtimes without hydrating gateway wire fields', () => {
    const agent = Agent.fromDict({
      id: 'agent-123',
      user_id: 'user-456',
      state: 'running',
      hostname: 'openclaw-test.hypercli.com',
      gateway_token: 'must-not-hydrate',
    });
    const proAgent = Agent.fromDict({
      id: 'agent-pro',
      user_id: 'user-456',
      state: 'running',
      hostname: 'openclaw-desktop.hypercli.com',
      gateway_token: 'must-not-hydrate',
    });

    expect(agent).toBeInstanceOf(Agent);
    expect(proAgent).toBeInstanceOf(Agent);
    expect('gatewayUrl' in agent).toBe(false);
    expect('gatewayToken' in agent).toBe(false);
    expect('gatewayUrl' in proAgent).toBe(false);
    expect('gatewayToken' in proAgent).toBe(false);
  });

});
