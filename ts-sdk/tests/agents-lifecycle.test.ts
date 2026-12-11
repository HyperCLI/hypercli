import { afterEach, describe, expect, it, vi } from 'vitest';
import { Deployments, canonicalDeploymentName, largestAvailableSize } from '../src/agents.js';
import { HTTPClient } from '../src/http.js';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';

function deploymentsWith(http: Partial<HTTPClient>): Deployments {
  return new Deployments(
    http as HTTPClient,
    'hyper_api_test',
    'https://api.test.hypercli.com/agents',
  );
}

describe('Deployments lifecycle dry-run options', () => {
  it('posts a bodyless stop by default', async () => {
    const post = vi.fn().mockResolvedValue({ id: AGENT_ID, state: 'STOPPING' });
    const deployments = deploymentsWith({ post });
    const agent = await deployments.stop(AGENT_ID);

    expect(agent.state).toBe('STOPPING');
    expect(post).toHaveBeenCalledWith(
      `/deployments/${AGENT_ID}/stop`,
      undefined,
      { retries: 1 },
    );
  });

  it('sends dry_run on stop and leaves the current agent unchanged', async () => {
    const post = vi.fn().mockResolvedValue({ id: AGENT_ID, state: 'RUNNING', dry_run: true });
    const deployments = deploymentsWith({ post });
    const agent = await deployments.stop(AGENT_ID, { dryRun: true });

    expect(agent.state).toBe('RUNNING');
    expect(post).toHaveBeenCalledWith(
      `/deployments/${AGENT_ID}/stop`,
      { dry_run: true },
      { retries: 1 },
    );
  });

  it('posts a bodyless archive by default', async () => {
    const post = vi.fn().mockResolvedValue({ id: AGENT_ID, state: 'ARCHIVING' });
    const deployments = deploymentsWith({ post });

    const agent = await deployments.archive(AGENT_ID);

    expect(agent.state).toBe('ARCHIVING');
    expect(post).toHaveBeenCalledWith(
      `/deployments/${AGENT_ID}/archive`,
      undefined,
      { retries: 1 },
    );
  });

  it('sends dry_run on archive and leaves the current agent unchanged', async () => {
    const post = vi.fn().mockResolvedValue({ id: AGENT_ID, state: 'STOPPED', dry_run: true });
    const deployments = deploymentsWith({ post });
    const agent = await deployments.archive(AGENT_ID, { dryRun: true });

    expect(agent.state).toBe('STOPPED');
    expect(post).toHaveBeenCalledWith(
      `/deployments/${AGENT_ID}/archive`,
      { dry_run: true },
      { retries: 1 },
    );
  });

  it('posts a bodyless restore by default', async () => {
    const post = vi.fn().mockResolvedValue({ id: AGENT_ID, state: 'RESTORING' });
    const deployments = deploymentsWith({ post });

    const agent = await deployments.restore(AGENT_ID);

    expect(agent.state).toBe('RESTORING');
    expect(post).toHaveBeenCalledWith(
      `/deployments/${AGENT_ID}/restore`,
      undefined,
      { retries: 1 },
    );
  });

  it('sends dry_run on restore and leaves the current agent unchanged', async () => {
    const post = vi.fn().mockResolvedValue({ id: AGENT_ID, state: 'ARCHIVED', dry_run: true });
    const deployments = deploymentsWith({ post });
    const agent = await deployments.restore(AGENT_ID, { dryRun: true });

    expect(agent.state).toBe('ARCHIVED');
    expect(post).toHaveBeenCalledWith(
      `/deployments/${AGENT_ID}/restore`,
      { dry_run: true },
      { retries: 1 },
    );
  });

  it('deletes bodyless by default', async () => {
    const deleteRequest = vi.fn().mockResolvedValue({ ok: true, id: AGENT_ID });
    const deployments = deploymentsWith({ delete: deleteRequest });
    await expect(deployments.delete(AGENT_ID)).resolves.toEqual({ ok: true, id: AGENT_ID });
    expect(deleteRequest).toHaveBeenCalledTimes(1);
    expect(deleteRequest.mock.calls[0]).toEqual([`/deployments/${AGENT_ID}`]);
  });

  it('sends dry_run on delete with an HTTP DELETE body and leaves the agent unchanged', async () => {
    const current = { id: AGENT_ID, state: 'STOPPED', dry_run: true };
    const deleteRequest = vi.fn().mockResolvedValue(current);
    const deployments = deploymentsWith({ delete: deleteRequest });
    await expect(deployments.delete(AGENT_ID, { dryRun: true })).resolves.toEqual(current);
    expect(deleteRequest).toHaveBeenCalledWith(`/deployments/${AGENT_ID}`, { dry_run: true });
  });

  it('serializes a JSON body on HTTP DELETE requests', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ dry_run: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));
    vi.stubGlobal('fetch', fetchMock);
    const http = new HTTPClient('https://api.test.hypercli.com/agents', 'hyper_api_test', 1000);

    try {
      await expect(http.delete('/deployments/agent-123', { dry_run: true })).resolves.toEqual({ dry_run: true });
      await http.delete('/deployments/agent-123');

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [dryUrl, dryInit] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(dryUrl).toBe('https://api.test.hypercli.com/agents/deployments/agent-123');
      expect(dryInit.method).toBe('DELETE');
      expect(dryInit.body).toBe(JSON.stringify({ dry_run: true }));
      const [, plainInit] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(plainInit.method).toBe('DELETE');
      expect(plainInit.body).toBeUndefined();
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
  });
});

describe('deployment naming and capacity helpers', () => {
  it('canonicalizes a display name with an identity suffix', () => {
    const identity = 'b8ab7c55-9f5e-4b02-9e8e-aabbccddeeff';
    expect(canonicalDeploymentName('My Cool Agent!', identity)).toBe('my-cool-agent-b8ab7c55');
    // Names that never reach [a-z] keep the buzz- prefix, trailing dashes strip.
    expect(canonicalDeploymentName('42 Bottles', identity)).toBe('buzz-42-bottles-b8ab7c55');
    expect(canonicalDeploymentName('  ', identity)).toBe('buzz-b8ab7c55');
    expect(canonicalDeploymentName('!!!', identity)).toBe('buzz-b8ab7c55');
    // Long bases truncate to fit the 32-character DNS name after the suffix.
    expect(canonicalDeploymentName('a'.repeat(64), identity)).toBe('a'.repeat(23) + '-b8ab7c55');
    // A short identity appends its own length only.
    expect(canonicalDeploymentName('Workstation', 'ab')).toBe('workstation-ab');
  });

  it('selects the largest available slot shape, or none', () => {
    expect(largestAvailableSize({ slots: { small: { available: 1 }, medium: { available: 0 } } })).toBe('small');
    expect(largestAvailableSize({ slots: { small: { available: 0 }, medium: { available: 2 }, large: { available: 1 } } })).toBe('large');
    expect(largestAvailableSize({ slots: { small: { available: 0 }, large: { available: 0 } } })).toBeNull();
    expect(largestAvailableSize({})).toBeNull();
  });
});

describe('waitRunningSettled', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('waits for RUNNING with the settle delay subtracted, then sleeps the fixed window', async () => {
    vi.useFakeTimers();
    const deployments = deploymentsWith({});
    const agent = { id: AGENT_ID, state: 'RUNNING' } as never;
    const waitRunning = vi.spyOn(deployments, 'waitRunning').mockResolvedValue(agent);

    const pending = deployments.waitRunningSettled(AGENT_ID, 300_000);
    expect(waitRunning).toHaveBeenCalledWith(AGENT_ID, 300_000 - 15_000, 5_000, undefined);
    await vi.advanceTimersByTimeAsync(15_000 - 1);
    expect(waitRunning).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(agent);
  });

  it('supports an explicit zero settle delay for deterministic callers', async () => {
    vi.useFakeTimers();
    const deployments = deploymentsWith({});
    const agent = { id: AGENT_ID, state: 'RUNNING' } as never;
    const waitRunning = vi.spyOn(deployments, 'waitRunning').mockResolvedValue(agent);

    await expect(deployments.waitRunningSettled(AGENT_ID, 3_000, 0)).resolves.toBe(agent);
    // No timer was ever needed, and the full budget went to the state wait.
    expect(waitRunning).toHaveBeenCalledWith(AGENT_ID, 3_000, 5_000, undefined);
  });
});
