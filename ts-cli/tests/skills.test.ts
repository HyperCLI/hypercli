import { HyperCLI } from '@hypercli.com/sdk';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseUniversal } from '../src/core/argv';
import { CliError, UsageError } from '../src/core/errors';
import { createOutput } from '../src/core/output';
import type { CommandContext } from '../src/core/types';
import { run } from '../src/commands/skills';

const ALL_NAMES = [
  'hypercli',
  'generate-artifact',
  'hypercli-account',
  'hypercli-agents',
  'hypercli-auth',
  'hypercli-compute',
  'hypercli-flows',
  'hypercli-host',
  'hypercli-host-connect',
  'hypercli-host-exec',
  'hypercli-knowledge',
  'hypercli-voice',
];

interface Captured {
  stdout: string;
  stderr: string;
}

async function invoke(args: string[]): Promise<Captured> {
  const format = parseUniversal(args).format;
  const captured: Captured = { stdout: '', stderr: '' };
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
      if (args[0] === 'export') throw new Error('export should stay offline');
      return new HyperCLI({ apiKey: 'fixture', agentsApiBaseUrl: 'https://skills.test/agents' });
    },
    output: createOutput(format),
    format,
  };

  try {
    await run(ctx, args);
    return captured;
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
}

const live = { name: 'live-only', description: 'Live fixture.', commands: ['hyper skills'] };
const installFetch = (response: () => Response) => {
  const fetch = vi.fn(async () => response());
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

afterEach(() => vi.unstubAllGlobals());

describe('live skill reads', () => {
  it.each(['', 'list', 'ls'])('lists the Backend catalog for %j', async (alias) => {
    const fetch = installFetch(() => Response.json({ skills: [live] }));
    const { stdout } = await invoke(alias ? [alias, '--json'] : ['--json']);
    expect(JSON.parse(stdout)).toEqual([live]);
    expect(fetch).toHaveBeenCalledWith('https://skills.test/agents/skills', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer fixture' }),
    }));
  });

  it('lets Backend resolve the requested prefix and renders its full document', async () => {
    const doc = { ...live, markdown: '---\nname: live-only\n---\n# Live body\n' };
    const fetch = installFetch(() => Response.json(doc));
    expect((await invoke(['live'])).stdout.trim()).toBe('# Live body');
    expect(JSON.parse((await invoke(['live', '--json'])).stdout)).toEqual(doc);
    expect(fetch).toHaveBeenCalledWith('https://skills.test/agents/skills/live', expect.anything());
  });

  it('propagates Backend rejection even for an installed name', async () => {
    installFetch(() => Response.json({ detail: 'Product API key required' }, { status: 401 }));
    await expect(invoke(['hypercli'])).rejects.toThrow('Product API key required');
    await expect(invoke(['list'])).rejects.toThrow('Product API key required');
  });

  it('rejects extra arguments before requesting the catalog', async () => {
    await expect(invoke(['auth', 'extra'])).rejects.toBeInstanceOf(UsageError);
  });
});

describe('hyper skills export', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-test-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('writes every bundled skill as <dir>/<name>/SKILL.md, byte-verbatim including frontmatter', async () => {
    const dir = join(tmp, 'nested', 'export');
    const { stdout, stderr } = await invoke(['export', dir]);
    for (const skillName of ALL_NAMES) {
      const file = join(dir, skillName, 'SKILL.md');
      expect(existsSync(file)).toBe(true);
      const compiled = JSON.parse(
        readFileSync(
          fileURLToPath(new URL(`../skills/${skillName}.json`, import.meta.url)),
          'utf8',
        ),
      ) as { markdown: string };
      expect(readFileSync(file, 'utf8')).toBe(compiled.markdown);
      expect(readFileSync(file, 'utf8').startsWith('---\nname:')).toBe(true);
      expect(stderr).toContain(`wrote ${join(dir, skillName, 'SKILL.md')}`);
    }
    expect(stdout).toContain(dir);
    expect(stdout).toContain(ALL_NAMES.join(', '));
  });

  it('--json emits exactly {dir, skills}', async () => {
    const dir = join(tmp, 'json-export');
    const { stdout } = await invoke(['export', dir, '--json']);
    expect(JSON.parse(stdout)).toEqual({ dir, skills: ALL_NAMES });
  });

  it('overwrites exported files but leaves unrelated files in place', async () => {
    const dir = join(tmp, 'existing');
    mkdirSync(join(dir, 'hypercli'), { recursive: true });
    writeFileSync(join(dir, 'hypercli', 'SKILL.md'), 'stale', 'utf8');
    writeFileSync(join(dir, 'keep-me.txt'), 'unrelated', 'utf8');
    await invoke(['export', dir]);
    expect(readFileSync(join(dir, 'keep-me.txt'), 'utf8')).toBe('unrelated');
    expect(readFileSync(join(dir, 'hypercli', 'SKILL.md'), 'utf8')).not.toBe('stale');
  });

  it('refuses a target that exists as a non-directory', async () => {
    const file = join(tmp, 'not-a-dir');
    writeFileSync(file, 'x', 'utf8');
    const err = await invoke(['export', file]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('not a directory');
    expect((err as CliError).exitCode).toBe(1);
  });

  it('missing target directory is a usage error (exit 2)', async () => {
    const err = await invoke(['export']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as UsageError).exitCode).toBe(2);
  });
});
