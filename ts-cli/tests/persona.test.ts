import { describe, expect, it, vi } from 'vitest';
import persona from '../src/commands/persona.js';
import { parseUniversal } from '../src/core/argv.js';
import { lazyClient } from '../src/core/client.js';
import { UsageError } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';
import { APIError, PersonaError, type PersonaArtifact, type PersonaResolution } from '@hypercli.com/sdk';

const ID = '11111111-1111-4111-8111-111111111111';
const DIGEST = 'a'.repeat(64);
const CATALOG_DIGEST = 'b'.repeat(64);
const REVISION = `persona-catalog-v1-${CATALOG_DIGEST}`;

function artifact(markdown = '# Live assembled INDEX\n'): PersonaArtifact {
  return {
    id: 'atlas',
    name: 'atlas',
    description: 'Coordinate work.',
    artifact: '/personas/atlas/INDEX.md',
    schema: 1,
    sources: {},
    digest: DIGEST,
    revision: REVISION,
    markdown,
  };
}

function resolution(overrides: Partial<PersonaResolution> = {}): PersonaResolution {
  const selected = artifact();
  return {
    agentId: ID,
    userId: 'user-1',
    user: '# Canonical USER\n',
    soul: selected.markdown,
    personaId: selected.id,
    revision: selected.revision,
    digest: selected.digest,
    source: 'persona',
    ...overrides,
  };
}

function clientFixture() {
  const personas = {
    list: vi.fn(async () => ({
      personas: [artifact()],
      catalog: {
        schema: 1,
        revision: REVISION,
        digest: CATALOG_DIGEST,
      },
    })),
    get: vi.fn(async () => artifact()),
    resolve: vi.fn(async () => resolution()),
  };
  return { client: { personas }, personas };
}

async function invoke(args: string[], clientOrError?: unknown) {
  const format = parseUniversal(args).format;
  const captured = { stdout: '', stderr: '' };
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => {
    captured.stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    captured.stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  const ctx: CommandContext = {
    client: async () => {
      if (clientOrError instanceof Error) throw clientOrError;
      if (clientOrError) return clientOrError as never;
      throw new Error('this persona path must not construct a client');
    },
    output: createOutput(format),
    format,
  };
  try {
    await persona.run(ctx, args);
    return captured;
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
}

describe('hyper persona list|ls', () => {
  it('always lists the dynamic Backend catalog', async () => {
    const { client, personas } = clientFixture();
    const result = await invoke(['list', '--json'], client);
    expect(personas.list).toHaveBeenCalledOnce();
    const payload = JSON.parse(result.stdout);
    expect(payload.source).toBe('live');
    expect(payload).not.toHaveProperty('degraded_offline');
    expect(payload.personas.map((entry: { name: string }) => entry.name)).toEqual(['atlas']);
    expect(payload.catalog.digest).toBe(CATALOG_DIGEST);
    expect(result.stderr).toBe('');
  });

  it('aliases ls and labels human discovery as live', async () => {
    const { client, personas } = clientFixture();
    const result = await invoke(['ls'], client);
    expect(personas.list).toHaveBeenCalledOnce();
    expect(result.stdout).toContain('atlas');
    expect(result.stdout).toContain('SOURCE');
    expect(result.stdout).toContain('live');
  });

  it('accepts --source live as an explicit dynamic-source selector', async () => {
    const { client, personas } = clientFixture();
    const result = await invoke(['list', '--source', 'live', '--json'], client);
    expect(personas.list).toHaveBeenCalledOnce();
    expect(JSON.parse(result.stdout).source).toBe('live');
  });

  it('surfaces a live list failure without an empty/static fallback', async () => {
    const { client, personas } = clientFixture();
    personas.list.mockRejectedValue(new Error('catalog unavailable'));
    await expect(invoke(['list'], client)).rejects.toThrow(/list personas failed/);
  });

  it('rejects offline/static sources before constructing a client', async () => {
    await expect(invoke(['list', '--source', 'offline'])).rejects.toThrow(UsageError);
    await expect(invoke(['list', '--source', 'bundle'])).rejects.toThrow(UsageError);
  });
});

describe('hyper persona get', () => {
  it('fetches and prints exact dynamic INDEX.md bytes', async () => {
    const { client, personas } = clientFixture();
    const result = await invoke(['get', 'atlas'], client);
    expect(result.stdout).toBe('# Live assembled INDEX\n');
    expect(personas.get).toHaveBeenCalledExactlyOnceWith('atlas');
  });

  it('returns live metadata and Markdown in JSON', async () => {
    const { client, personas } = clientFixture();
    const result = await invoke([
      'get', 'atlas', '--source', 'live', '--json',
    ], client);
    expect(personas.get).toHaveBeenCalledExactlyOnceWith('atlas');
    expect(JSON.parse(result.stdout)).toMatchObject({
      name: 'atlas', markdown: '# Live assembled INDEX\n', digest: DIGEST,
      source: 'live',
    });
  });

  it('forwards an exact unknown ID to Backend rather than expanding a prefix', async () => {
    const { client, personas } = clientFixture();
    personas.get.mockRejectedValue(new PersonaError('persona_invalid', 'persona_not_found'));
    await expect(invoke(['get', 'atl'], client)).rejects.toThrow(/persona_not_found/);
    expect(personas.get).toHaveBeenCalledExactlyOnceWith('atl');
  });

  it('rejects an offline get without constructing a client', async () => {
    await expect(invoke(['get', 'atlas', '--source', 'offline'])).rejects.toThrow(UsageError);
  });
});

describe('hyper persona resolve', () => {
  it('uses the Atlas participant for implicit self and the product client for explicit targets', async () => {
    const participant = `hyper_atlas_${'1'.repeat(32)}_${'a'.repeat(64)}`;
    vi.stubEnv('HYPER_ATLAS_PARTICIPANT_KEY', participant);
    const product = `hyper_api_${'P'.repeat(48)}`;
    vi.stubEnv('HYPER_API_KEY', product);
    vi.stubEnv('HYPER_AGENTS_API_BASE', 'https://agents.example.test/agents');
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ agent_id: ID, user: { id: 'owner', profile: '' }, soul: '', persona: null }),
    );
    try {
      await invoke(['resolve']);
      expect(fetch).toHaveBeenCalledOnce();
      const [url, options] = fetch.mock.calls[0];
      expect(String(url)).toBe('https://agents.example.test/agents/personas/resolve');
      expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${participant}`);
      fetch.mockResolvedValueOnce(Response.json({ detail: 'Agent not found' }, { status: 404 }));
      await expect(invoke(['resolve', '--agent', ID], await lazyClient()())).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(2);
      const [explicitUrl, explicitOptions] = fetch.mock.calls[1];
      expect(String(explicitUrl)).toBe(`https://agents.example.test/agents/personas/resolve?agent_id=${ID}`);
      expect(new Headers(explicitOptions?.headers).get('authorization')).toBe(`Bearer ${product}`);
      const { client, personas } = clientFixture();
      await invoke(['list'], client);
      expect(personas.list).toHaveBeenCalledOnce();
      vi.stubEnv('HYPER_ATLAS_PARTICIPANT_KEY', '');
      await expect(invoke(['resolve'], client)).rejects.toThrow('Invalid Atlas participant credential');
      expect(personas.resolve).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('returns selected live INDEX.md and canonical USER with explicit agent semantics', async () => {
    const { client, personas } = clientFixture();
    const result = await invoke(['resolve', '--agent', ID, '--json'], client);
    expect(personas.resolve).toHaveBeenCalledExactlyOnceWith({ agentId: ID });
    expect(JSON.parse(result.stdout)).toMatchObject({
      agent_id: ID,
      user: '# Canonical USER\n',
      soul: '# Live assembled INDEX\n',
      persona: 'atlas',
      revision: REVISION,
      digest: DIGEST,
      source: 'persona',
    });
  });

  it('returns canonical default SOUL + USER when selection is unset', async () => {
    const { client, personas } = clientFixture();
    personas.resolve.mockResolvedValue(resolution({
      soul: '# Canonical SOUL\n', personaId: null, revision: null, digest: null, source: 'canonical',
    }));
    const result = await invoke(['resolve', '--json'], client);
    expect(personas.resolve).toHaveBeenCalledExactlyOnceWith({ agentId: undefined });
    expect(JSON.parse(result.stdout)).toMatchObject({
      user: '# Canonical USER\n', soul: '# Canonical SOUL\n',
      persona: null, revision: null, digest: null, source: 'canonical',
    });
  });

  it('renders both documents in human mode without replacing either', async () => {
    const { client } = clientFixture();
    const result = await invoke(['resolve'], client);
    expect(result.stdout).toContain('--- USER ---\n# Canonical USER\n');
    expect(result.stdout).toContain('--- SOUL: persona atlas');
    expect(result.stdout).toContain('# Live assembled INDEX\n');
  });

  it('surfaces invalid selections without a default-SOUL/static fallback', async () => {
    const { client, personas } = clientFixture();
    personas.resolve.mockRejectedValue(new PersonaError('persona_invalid_id', 'blank persona selector'));
    await expect(invoke(['resolve'], client)).rejects.toMatchObject({
      name: 'CliError', message: 'persona_invalid_id: blank persona selector',
    });
  });

  it('maps an unbound credential to the explicit --agent usage error', async () => {
    const { client, personas } = clientFixture();
    personas.resolve.mockRejectedValue(new APIError(400, 'agent_id is required unless the key is bound to exactly one Agent'));
    await expect(invoke(['resolve'], client)).rejects.toMatchObject({
      name: 'UsageError', exitCode: 2, message: expect.stringContaining('--agent <id>'),
    });
  });

  it('has no offline resolve/source escape hatch', async () => {
    await expect(invoke(['resolve', '--source', 'offline'])).rejects.toThrow(UsageError);
    await expect(invoke(['resolve', '--source', 'live'])).rejects.toThrow(UsageError);
  });
});

describe('offline persona help', () => {
  it.each([
    ['--help'],
    ['list', '--help'],
    ['ls', '--help'],
    ['get', '--help'],
    ['resolve', '--help'],
  ])('%s does not construct a client', async (...args) => {
    const result = await invoke(args);
    expect(result.stdout).toContain('hyper persona');
    expect(result.stderr).toBe('');
  });
});
