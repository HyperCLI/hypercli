import { describe, expect, it, vi } from 'vitest';
import { Agent, Deployments, type AgentPromptResolution } from '../src/agents.js';
import type { HTTPClient } from '../src/http.js';

const digest = 'a'.repeat(64);
const agentId = 'agent/exact & ?';
const valid = {
  schema: 'hypercli-prompt/v1',
  appVersion: '0.16.0',
  revision: `prompt-v1-${digest}`,
  digest,
  source: 'default',
  agentId,
  prompt: '# Public default\n',
};

function deploymentsWith(payload: unknown) {
  const get = vi.fn().mockResolvedValue(payload);
  const deployments = new Deployments(
    { get } as unknown as HTTPClient,
    'test-key',
    'https://example.test/agents',
  );
  return { deployments, get };
}

describe('Agent base prompts', () => {
  it('resolves the exact agent ID through existing authenticated deployment HTTP', async () => {
    const { deployments, get } = deploymentsWith(valid);

    const resolved = await deployments.resolvePrompt(agentId, { retries: 1 });

    expect(resolved).toEqual(valid satisfies AgentPromptResolution);
    expect(get).toHaveBeenCalledExactlyOnceWith(
      '/base/resolve',
      { agent_id: agentId },
      { retries: 1 },
    );
  });

  it.each([
    { source: 'default', agentId: null, prompt: '' },
    { source: 'override', agentId, prompt: '' },
  ])('preserves an empty $source prompt without substituting the default', async override => {
    const payload = { ...valid, ...override };
    const { deployments } = deploymentsWith(payload);
    const agent = Agent.fromDict({ id: agentId, state: 'STOPPED' });
    agent._deployments = deployments;

    const resolved = await agent.resolvePrompt();

    expect(resolved.prompt).toBe('');
    expect(resolved.source).toBe(override.source);
    expect(resolved.agentId).toBe(override.agentId);
  });

  it('normalizes an omitted server agentId to null', async () => {
    const { agentId: _agentId, ...payload } = valid;
    const { deployments } = deploymentsWith(payload);

    await expect(deployments.resolvePrompt(agentId)).resolves.toMatchObject({
      agentId: null,
      prompt: valid.prompt,
    });
  });

  it.each([
    null,
    [],
    {},
    { ...valid, schema: 'hypercli-prompt/v2' },
    { ...valid, appVersion: '' },
    { ...valid, appVersion: '2026.1' },
    { ...valid, digest: 'not-a-digest' },
    { ...valid, digest: 'A'.repeat(64) },
    { ...valid, revision: `prompt-v1-${'b'.repeat(64)}` },
    { ...valid, source: 'disabled' },
    { ...valid, prompt: null },
    { ...valid, agentId: 7 },
    { ...valid, agentId: '' },
    { ...valid, agentId: 'some-other-agent' },
  ])('rejects malformed or cross-agent records without fallback', async payload => {
    const { deployments, get } = deploymentsWith(payload);

    await expect(deployments.resolvePrompt(agentId)).rejects.toThrow('Invalid Backend prompt resolution');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing prompt and blank exact IDs before any fallback', async () => {
    const { prompt: _prompt, ...payload } = valid;
    const { deployments, get } = deploymentsWith(payload);
    await expect(deployments.resolvePrompt(agentId)).rejects.toThrow('prompt must be a string');

    await expect(deployments.resolvePrompt(' ')).rejects.toThrow('agentId is required');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('writes create and update prompt values with omit/null/empty tri-state semantics', async () => {
    const id = 'c75a1d4f-9f1e-4b2e-8d3a-2f0e1a9a0001';
    const post = vi.fn().mockImplementation(async (_path, body) => ({
      id,
      runtime: body.runtime,
      state: 'CREATING',
      meta: body.meta,
    }));
    const patch = vi.fn().mockResolvedValue({ id, state: 'STOPPED' });
    const deployments = new Deployments(
      { post, patch } as unknown as HTTPClient,
      'test-key',
      'https://example.test/agents',
    );

    await deployments.create({ meta: { prompt: '' } });
    expect(post.mock.calls[0]?.[1].meta).toEqual({ prompt: '' });
    await deployments.createAgent('opencode', { meta: { prompt: null } });
    expect(post.mock.calls[1]?.[1].meta).toEqual({ prompt: null });

    await deployments.update(id, { name: 'preserve-prompt' });
    expect(patch.mock.calls[0]?.[1]).toEqual({ name: 'preserve-prompt' });
    await deployments.update(id, { prompt: null });
    expect(patch.mock.calls[1]?.[1]).toEqual({ prompt: null });
    await deployments.update(id, { prompt: '' });
    expect(patch.mock.calls[2]?.[1]).toEqual({ prompt: '' });
  });
});
