import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { Deployments, buildAgentConfig, canonicalSoul, type ResetRuntimeDefaultsOptions } from '../src/agents.js';
import { HTTPClient } from '../src/http.js';
import receipts from '../../rs-sdk/tests/fixtures/runtime-reset-receipts.json';

describe('Deployments.update', () => {
  it('round-trips the top-level import policy and refuses unconfirmed writes', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const post = vi.fn().mockResolvedValueOnce({ id, runtime: 'opencode', session_import: 'hypercli' }).mockResolvedValue({ id });
    const patch = vi.fn().mockResolvedValueOnce({ id, session_import: 'none' }).mockResolvedValue({ id });
    const deployments = new Deployments({ post, patch } as unknown as HTTPClient, 'test', 'https://api.test/agents');
    const agent = await deployments.createAgent('opencode', { sessionImport: 'hypercli' });
    expect(post.mock.calls[0][1].session_import).toBe('hypercli');
    expect(agent.sessionImport).toBe('hypercli');
    expect((await agent.update({ sessionImport: 'none' })).sessionImport).toBe('none');
    expect(patch).toHaveBeenCalledWith(`/deployments/${id}`, { session_import: 'none' });
    expect((await deployments.create()).sessionImport).toBe('all');
    expect(post.mock.calls[1][1]).not.toHaveProperty('session_import');
    await expect(deployments.update(id, { sessionImport: 'all' })).rejects.toThrow('did not confirm');
    await expect(deployments.create({ sessionImport: 'none' })).rejects.toThrow('did not confirm');
    await expect(deployments.update(id, { sessionImport: 'bad' as never })).rejects.toThrow('Invalid');
    expect(patch).toHaveBeenCalledTimes(2);
  });

  it('sends persona selection/clear through PATCH without replacing canonical SOUL', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const patch = vi.fn().mockResolvedValue({ id, meta: { soul: 'canonical', persona: 'researcher' } });
    const deployments = new Deployments({ patch } as unknown as HTTPClient, 'test', 'https://api.test/agents');
    const agent = await deployments.update(id, { persona: 'researcher' });
    expect(patch).toHaveBeenLastCalledWith(`/deployments/${id}`, { persona: 'researcher' });
    expect(canonicalSoul(agent.meta)).toBe('canonical');
    await deployments.update(id, { persona: null });
    expect(patch).toHaveBeenLastCalledWith(`/deployments/${id}`, { persona: null });
    expect(canonicalSoul({ soul: '', ui: { soul: 'legacy' } })).toBe('');
    expect(canonicalSoul({ soul: null, ui: { soul: 'legacy' } })).toBe(null);
    expect(canonicalSoul({ ui: { soul: 'legacy' } })).toBe('legacy');
  });
  it('passes canonical soul and role through create and PATCH, including explicit null clears', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const meta = { soul: '# SOUL', persona: 'researcher', role: '  Research  ', ui: { avatar: { icon_index: 2 } } };
    const post = vi.fn().mockResolvedValue({ id, runtime: 'opencode', meta });
    const patch = vi.fn().mockResolvedValue({ id, meta: { ui: { avatar: { icon_index: 2 } } } });
    const deployments = new Deployments(
      { post, patch } as unknown as HTTPClient,
      'test',
      'https://api.test/agents',
    );
    const agent = await deployments.createAgent('opencode', { meta });
    expect(post.mock.calls[0][1].meta).toEqual(meta);
    expect(agent.meta?.soul).toBe('# SOUL');
    expect(agent.meta?.role).toBe('  Research  ');
    await deployments.update(id, { soul: null, role: null });
    expect(patch).toHaveBeenCalledExactlyOnceWith(`/deployments/${id}`, { soul: null, role: null });
  });

  it('creates instructions alongside avatar metadata using the existing create contract', async () => {
    const meta = { ui: { description: '# SOUL', avatar: { icon_index: 2 } } };
    const post = vi.fn().mockResolvedValue({ id: 'a', runtime: 'opencode', meta });
    const deployments = new Deployments({ post } as unknown as HTTPClient, 'test', 'https://api.test/agents');
    const agent = await deployments.createAgent('opencode', { meta });
    expect(post.mock.calls[0][1].meta).toEqual(meta);
    expect(agent.meta?.ui?.description).toBe('# SOUL');
  });
  it('round-trips server description and explicitly clears it without meta replacement', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const patch = vi.fn().mockResolvedValue({ id, meta: { ui: { description: null, avatar: { icon_index: 2 } } } });
    const deployments = new Deployments({ patch } as unknown as HTTPClient, 'test', 'https://api.test/agents');
    const agent = await deployments.update(id, { ui: { description: null } });
    expect(patch).toHaveBeenCalledWith(`/deployments/${id}`, { ui: { description: null } });
    expect(agent.meta?.ui).toEqual({ description: null, avatar: { icon_index: 2 } });
  });
  it('sends only Pebble traits and preserves the returned avatar and model preferences', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const pebble = { shape: 'Cushion', finish: 'Silver', expression: 'Curious' } as const;
    const meta = { ui: { avatar: { icon_index: 1 }, meta: { pebble, models: { opencode: { included: [] } } } } };
    const patch = vi.fn().mockResolvedValue({ id, meta, avatar_url: 'https://example.test/portrait' });
    const deployments = new Deployments({ patch } as unknown as HTTPClient, 'test', 'https://api.test/agents');
    const agent = await deployments.update(id, { ui: { meta: { pebble } } });
    expect(patch).toHaveBeenCalledExactlyOnceWith(`/deployments/${id}`, { ui: { meta: { pebble } } });
    expect(agent.meta?.ui?.meta?.pebble).toEqual(pebble);
    expect(agent.meta).toEqual(meta);
    expect(agent.avatarUrl).toBe('https://example.test/portrait');
  });
  it('passes exact per-runtime model UI choices through PATCH and preserves returned namespaces', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const meta = {
      internal: { keep: true },
      ui: {
        description: 'kept',
        meta: {
          future: { keep: true },
          models: {
            opencode: { selected: 'native/exact:?', included: [], future: { keep: true } },
            'claude-code': { selected: 'native/claude', included: ['native/claude'] },
          },
        },
      },
    };
    const patch = vi.fn().mockResolvedValue({ id, meta });
    const deployments = new Deployments({ patch } as unknown as HTTPClient, 'test', 'https://api.test/agents');
    const agent = await deployments.update(id, {
      ui: { meta: { models: { opencode: { selected: 'native/exact:?', included: [] } } } },
    });
    expect(patch).toHaveBeenCalledExactlyOnceWith(`/deployments/${id}`, {
      ui: { meta: { models: { opencode: { selected: 'native/exact:?', included: [] } } } },
    });
    expect(agent.meta).toEqual(meta);
    await deployments.update(id, {
      ui: { meta: { models: { opencode: { selected: null, included: null } } } },
    });
    expect(patch).toHaveBeenLastCalledWith(`/deployments/${id}`, {
      ui: { meta: { models: { opencode: { selected: null, included: null } } } },
    });
  });

  it('sends ui.intro and ui.suggestions through PATCH and reads them back from the agent record', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const patch = vi.fn().mockResolvedValue({
      id,
      meta: {
        ui: {
          intro: 'Hello, I am Riley.',
          suggestions: ['Show my files', 'What can you do?'],
          description: 'kept',
          avatar: { icon_index: 2 },
        },
      },
    });
    const deployments = new Deployments({ patch } as unknown as HTTPClient, 'test', 'https://api.test/agents');
    const agent = await deployments.update(id, {
      ui: { intro: 'Hello, I am Riley.', suggestions: ['Show my files', 'What can you do?'] },
    });
    expect(patch).toHaveBeenCalledWith(`/deployments/${id}`, {
      ui: { intro: 'Hello, I am Riley.', suggestions: ['Show my files', 'What can you do?'] },
    });
    expect(agent.meta?.ui?.intro).toBe('Hello, I am Riley.');
    expect(agent.meta?.ui?.suggestions).toEqual(['Show my files', 'What can you do?']);
    expect(agent.meta?.ui?.description).toBe('kept');
    await deployments.update(id, { ui: { intro: null, suggestions: null } });
    expect(patch).toHaveBeenLastCalledWith(`/deployments/${id}`, { ui: { intro: null, suggestions: null } });
  });
  it('accepts intro and suggestions in create meta.ui and hydrates the returned agent', async () => {
    const meta = { ui: { intro: 'Hello, I am Riley.', suggestions: ['List my files'], avatar: { icon_index: 2 } } };
    const post = vi.fn().mockResolvedValue({ id: 'a', runtime: 'opencode', meta });
    const deployments = new Deployments({ post } as unknown as HTTPClient, 'test', 'https://api.test/agents');
    const agent = await deployments.createAgent('opencode', { meta });
    expect(post.mock.calls[0][1].meta).toEqual(meta);
    expect(agent.meta?.ui?.intro).toBe('Hello, I am Riley.');
    expect(agent.meta?.ui?.suggestions).toEqual(['List my files']);
  });
  it('sends docker null through the update payload to clear stored runner docker options', async () => {
    const agentId = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const patch = vi.fn().mockResolvedValue({ id: agentId, state: 'STOPPED' });
    const deployments = new Deployments(
      { patch } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const { config: launchConfig } = buildAgentConfig({}, { docker: null });
    expect(launchConfig.docker).toBeNull();

    await deployments.update(agentId, { launchConfig });

    const [, body] = patch.mock.calls[0] as [string, Record<string, Record<string, unknown>>];
    expect(body.launch_config.docker).toBeNull();
  });

  it('PATCHes the agents deployments endpoint with only supported fields', async () => {
    const patch = vi.fn().mockResolvedValue({ id: 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001', state: 'RUNNING' });
    const deployments = new Deployments(
      { patch } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.update('c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001', {
      name: 'demo',
      size: 'large',
      refreshFromLagoon: true,
      error: null,
    });

    expect(patch).toHaveBeenCalledTimes(1);
    const [path, body] = patch.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('/deployments/c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001');
    expect(body).toEqual({ name: 'demo', size: 'large' });
    expect(body).not.toHaveProperty('refresh_from_lagoon');
    expect(body).not.toHaveProperty('error');
  });

  it('maps runtime and resetImage to the backend wire fields', async () => {
    const patch = vi.fn().mockResolvedValue({ id: 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001', state: 'STOPPED' });
    const deployments = new Deployments(
      { patch } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.update('c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001', {
      runtime: 'openclaw',
      resetImage: true,
    });

    const [, body] = patch.mock.calls[0] as [string, Record<string, unknown>];
    expect(body).toEqual({ runtime: 'openclaw', reset_image: true });
  });

  it('resets runtime defaults as a thin backend trigger (no client-side reset construction)', async () => {
    const agentId = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const patch = vi.fn().mockResolvedValue({
      id: agentId,
      runtime: 'openclaw',
      state: 'STOPPED',
      warnings: [{ code: 'unsupported_launch_config_keys_dropped', dropped_keys: ['config'] }],
    });
    const put = vi.fn().mockResolvedValue({ routes: {} });
    const get = vi.fn().mockResolvedValue({ id: agentId, runtime: 'openclaw', state: 'STOPPED' });
    const deployments = new Deployments(
      { patch, put, get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const fileDelete = vi.spyOn(deployments, 'fileDelete');
    const setEnv = vi.spyOn(deployments, 'setEnv');

    const result = await deployments.resetRuntimeDefaults(agentId, { runtime: 'openclaw_acp' });

    // The {} launch_config IS the backend reset trigger; reset_image is gone
    // from the wire (the backend treats it as a deprecated no-op). Image,
    // routes, credentials, and the runner process argv are the backend's to
    // re-seed or refuse — the client constructs nothing.
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledWith(`/deployments/${agentId}`, {
      runtime: 'openclaw_acp',
      launch_config: {},
      reset_env: false,
    });
    expect(put).not.toHaveBeenCalled();
    expect(setEnv).not.toHaveBeenCalled();
    expect(fileDelete).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(result.droppedLaunchKeys).toEqual(['config']);
    expect(result.agent.id).toBe(agentId);
  });

  it('resets Hermes runtime defaults the same thin way', async () => {
    const agentId = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const patch = vi.fn().mockResolvedValue({ id: agentId, runtime: 'hermes-agent', state: 'STOPPED' });
    const put = vi.fn().mockResolvedValue({ routes: {} });
    const get = vi.fn().mockResolvedValue({ id: agentId, runtime: 'hermes-agent', state: 'STOPPED' });
    const deployments = new Deployments(
      { patch, put, get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const fileDelete = vi.spyOn(deployments, 'fileDelete').mockResolvedValue({ status: 'ok' });

    const result = await deployments.resetRuntimeDefaults(agentId, { runtime: 'hermes_acp', resetEnv: true });

    expect(patch).toHaveBeenCalledWith(`/deployments/${agentId}`, {
      runtime: 'hermes_acp',
      launch_config: {},
      reset_env: true,
    });
    expect(put).not.toHaveBeenCalled();
    expect(fileDelete).not.toHaveBeenCalled();
    expect(result.droppedLaunchKeys).toEqual([]);
  });

  it.each([false, true])('keeps the original runtime and reset choice during ID resolution (force=%s)', async (force) => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const patch = vi.fn().mockResolvedValue({ id, state: 'STOPPED', runtime: 'openclaw_acp' });
    const deployments = new Deployments({ patch } as unknown as HTTPClient, 'test', 'https://example.test/agents');
    const options: ResetRuntimeDefaultsOptions = { runtime: 'openclaw_acp' };
    if (force) options.resetEnv = true;

    const pending = deployments.resetRuntimeDefaults(id, options);
    options.runtime = 'hermes_acp';
    options.resetEnv = !force;
    await pending;

    expect(patch).toHaveBeenCalledExactlyOnceWith(`/deployments/${id}`, {
      runtime: 'openclaw_acp',
      launch_config: {},
      reset_env: force,
    });
  });

  describe.each(['reset', 'update'])('named runtime %s', (operation) => {
    const id = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const row = { id, name: 'demo', state: 'STOPPED', runtime: 'openclaw_acp' };
    it.each([
      [{ id: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb' }, false],
      [{}, false],
      [{ id: id.toUpperCase() }, true],
    ] as const)('checks the listed ID before PATCH for detail %j', async (detail, valid) => {
      const get = vi.fn().mockResolvedValueOnce({ items: [row] }).mockResolvedValueOnce(detail);
      const patch = vi.fn().mockResolvedValue({ ...row, ...detail });
      const deployments = new Deployments({ get, patch } as unknown as HTTPClient, 'test', 'https://example.test/agents');
      const pending = operation === 'reset'
        ? deployments.resetRuntimeDefaults('demo', { runtime: 'openclaw_acp', resetEnv: true })
        : deployments.update('demo', { launchConfig: {} });
      if (valid) {
        await pending;
        expect(patch).toHaveBeenCalledExactlyOnceWith(`/deployments/${id}`, expect.anything());
      } else {
        await expect(pending).rejects.toThrow('identity');
        expect(patch).not.toHaveBeenCalled();
      }
      expect(get.mock.calls.map(([path]) => path)).toEqual(['/deployments', `/deployments/${id}`]);
    });
  });

  it('confirms runtime reset PATCH receipts before returning the deployment', async () => {
    const calls: string[] = [];
    let receipt = receipts[0];
    const server = createServer((req, res) => {
      req.resume();
      calls.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(receipt.reply));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agents`;
      const deployments = new Deployments(new HTTPClient(base, 'fixture'), 'fixture', base);
      for (receipt of receipts) {
        const runtime = receipt.requested as ResetRuntimeDefaultsOptions['runtime'] | undefined;
        const check = async (result: Promise<{ id: string }>) => {
          if (receipt.valid) await expect(result).resolves.toMatchObject({ id: 'agent-1' });
          else await expect(result).rejects.toThrow('did not confirm');
          expect(calls.splice(0)).toEqual(['PATCH /agents/deployments/agent-1']);
        };
        if (runtime) {
          await check(deployments.resetRuntimeDefaults('agent-1', { runtime, resetEnv: true }).then(r => r.agent));
        }
        await check(deployments.update('agent-1', { launchConfig: {}, runtime }));
      }
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('fails closed on an old backend, including raw empty updates', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const patch = vi.fn().mockRejectedValue(new Error('422 extra_forbidden'));
    const deployments = new Deployments({ patch } as unknown as HTTPClient, 'test', 'https://example.test/agents');
    await expect(deployments.resetRuntimeDefaults(id, { runtime: 'hermes_acp' })).rejects.toThrow('422');
    await expect(deployments.update(id, { launchConfig: {} })).rejects.toThrow('422');
    expect(patch).toHaveBeenCalledTimes(2);
    for (const [, body] of patch.mock.calls) expect(body.reset_env).toBe(false);
  });

  it('classifies and sends the same launch snapshot even across async resolution', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const patch = vi.fn().mockResolvedValue({ id, state: 'STOPPED' });
    const deployments = new Deployments({ patch } as unknown as HTTPClient, 'test', 'https://example.test/agents');
    const launchConfig: Record<string, unknown> = { env: { TIER: 'test' } };
    const pending = deployments.update(id, { launchConfig });
    delete launchConfig.env;
    await pending;
    expect(patch).toHaveBeenCalledWith(`/deployments/${id}`, { launch_config: { env: { TIER: 'test' } } });
  });
});
