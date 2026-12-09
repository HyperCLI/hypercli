import { HyperCLI } from '@hypercli.com/sdk';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseUniversal } from '../src/core/argv';
import { CliError, UsageError } from '../src/core/errors';
import { createOutput } from '../src/core/output';
import { assertNoSymlinkedAncestors, run } from '../src/commands/skills';
import type { CommandContext } from '../src/core/types';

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

describe('hyper skills get', () => {
  const ARTIFACT_BODY = "print('seed')\n";
  const ARTIFACT_SHA = createHash('sha256').update(ARTIFACT_BODY, 'utf8').digest('hex');
  const ARTIFACT = { name: 'scripts/seed.py', sha256: ARTIFACT_SHA, bytes: Buffer.byteLength(ARTIFACT_BODY, 'utf8') };
  const document = {
    name: 'live-only',
    description: 'Live fixture.',
    commands: ['hyper skills'],
    markdown: '---\nname: live-only\n---\n# body\n',
    artifacts: [ARTIFACT],
  };

  function dispatchFetch(responder: (url: string) => Response | undefined) {
    const fetch = vi.fn(async (input: unknown) =>
      responder(typeof input === 'string' ? input : (input as { url: string }).url) ??
      new Response(JSON.stringify({ detail: 'no fixture' }), { status: 500 }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  function catalogFetch() {
    return dispatchFetch((url) => {
      if (url.endsWith('/agents/skills/live')) return Response.json(document);
      if (url.endsWith('/agents/skills/live-only/artifacts/scripts/seed.py')) {
        return new Response(ARTIFACT_BODY, {
          headers: { 'x-skills-artifact-sha256': ARTIFACT_SHA },
        });
      }
      return undefined;
    });
  }

  it('fetches one declared artifact, verifies the manifest sha256, and writes it atomically', async () => {
    catalogFetch();
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const dest = join(tmp, 'out', 'seed.py');
      const { stdout } = await invoke(['get', 'live', 'scripts/seed.py', '--dest', dest, '--json']);
      expect(JSON.parse(stdout)).toEqual({
        skill: 'live-only', artifact: 'scripts/seed.py', sha256: ARTIFACT_SHA, bytes: 14, path: dest,
      });
      expect(readFileSync(dest, 'utf8')).toBe(ARTIFACT_BODY);
      const file = statSync(dest);
      expect(file.mode & 0o777).toBe(0o644);
      expect(statSync(dest.slice(0, dest.lastIndexOf('/'))).mode & 0o777).toBe(0o755);
      expect(readdirSync(temp_sib(dest)).filter((entry) => entry.includes('.tmp-'))).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  function temp_sib(dest: string): string {
    return dest.slice(0, dest.lastIndexOf('/'));
  }

  it('stages under /tmp/hypercli-skills by default', async () => {
    const fetch = catalogFetch();
    const expected = '/tmp/hypercli-skills/live-only/scripts/seed.py';
    const { stdout } = await invoke(['get', 'live', 'scripts/seed.py', '--json']);
    expect(JSON.parse(stdout).path).toBe(expected);
    expect(readFileSync(expected, 'utf8')).toBe(ARTIFACT_BODY);
    expect(fetch).toHaveBeenCalledWith(
      'https://skills.test/agents/skills/live-only/artifacts/scripts/seed.py',
      expect.anything(),
    );
    rmSync('/tmp/hypercli-skills/live-only', { recursive: true, force: true });
  });

  it('rejects relative or trailing-slash --dest values before any fetch', async () => {
    const fetch = catalogFetch();
    await expect(invoke(['get', 'live', 'scripts/seed.py', '--dest', 'relative/path.py'])).rejects.toBeInstanceOf(UsageError);
    await expect(invoke(['get', 'live', 'scripts/seed.py', '--dest', '/tmp/dir/'])).rejects.toBeInstanceOf(UsageError);
    expect(fetch).not.toHaveBeenCalled();
    rmSync('/tmp/hypercli-skills/live-only', { recursive: true, force: true });
  });

  it('requires two positionals', async () => {
    await expect(invoke(['get'])).rejects.toBeInstanceOf(UsageError);
    await expect(invoke(['get', 'live'])).rejects.toBeInstanceOf(UsageError);
    await expect(invoke(['get', 'live', 'a', 'b'])).rejects.toBeInstanceOf(UsageError);
  });

  it('fails on an unknown artifact without fetching a body', async () => {
    const fetch = catalogFetch();
    const err = (await invoke(['get', 'live', 'scripts/other.py', '--json']).catch((e: unknown) => e)) as CliError;
    expect(err).toBeInstanceOf(CliError);
    expect(err.message).toContain("unknown artifact 'scripts/other.py'");
    expect(err.message).toContain('scripts/seed.py');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('fails honestly when the skill declares no artifacts', async () => {
    const fetch = dispatchFetch((url) => url.endsWith('/agents/skills/live')
      ? Response.json({ ...document, artifacts: undefined }) : undefined);
    await expect(invoke(['get', 'live', 'scripts/seed.py'])).rejects.toThrow('declares no artifacts');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when the manifest digest does not match the body', async () => {
    const tampered = { ...document, artifacts: [{ ...ARTIFACT, sha256: '0'.repeat(64) }] };
    const fetch = dispatchFetch((url) => {
      if (url.endsWith('/agents/skills/live')) return Response.json(tampered);
      if (url.endsWith('/agents/skills/live-only/artifacts/scripts/seed.py')) {
        return new Response(ARTIFACT_BODY, { headers: { 'x-skills-artifact-sha256': ARTIFACT_SHA } });
      }
      return undefined;
    });
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const dest = join(tmp, 'held', 'seed.py');
      const err = (await invoke(['get', 'live', 'scripts/seed.py', '--dest', dest]).catch((e: unknown) => e)) as CliError;
      expect(err.message).toContain('failed verification');
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('writes nothing when the transport digest header disagrees', async () => {
    const fetch = dispatchFetch((url) => {
      if (url.endsWith('/agents/skills/live')) return Response.json(document);
      if (url.includes('/artifacts/')) {
        return new Response(ARTIFACT_BODY, { headers: { 'x-skills-artifact-sha256': 'f'.repeat(64) } });
      }
      return undefined;
    });
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const dest = join(tmp, 'seed.py');
      await expect(invoke(['get', 'live', 'scripts/seed.py', '--dest', dest])).rejects.toThrow('transport digest mismatch');
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses to write through a symlinked ancestor or over a symlink destination', async () => {
    catalogFetch();
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const real = join(tmp, 'real');
      mkdirSync(real);
      const link = join(tmp, 'link');
      symlinkSync(real, link);
      await expect(invoke(['get', 'live', 'scripts/seed.py', '--dest', join(link, 'seed.py')]))
        .rejects.toThrow('symlinked directory');
      const victim = join(tmp, 'victim.py');
      symlinkSync(join(tmp, 'elsewhere.py'), victim);
      await expect(invoke(['get', 'live', 'scripts/seed.py', '--dest', victim]))
        .rejects.toThrow('symlink');
      expect(existsSync(join(real, 'seed.py'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('trusts a symlinked system prefix but refuses symlinks below it', () => {
    // macOS /tmp -> /private/tmp: the default destination passes through a
    // symlinked system root and must still be writable.
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const physical = join(tmp, 'private');
      mkdirSync(physical);
      const system = join(tmp, 'system');
      symlinkSync(physical, system);
      const target = join(system, 'hypercli-skills', 'live-only', 'seed.py');
      expect(() => assertNoSymlinkedAncestors(target, system)).not.toThrow();

      const planted = join(physical, 'hypercli-skills');
      symlinkSync(join(tmp, 'elsewhere'), planted);
      expect(() => assertNoSymlinkedAncestors(target, system)).toThrow('symlinked directory');
      // A trusted prefix that is not an ancestor of the target grants nothing.
      expect(() => assertNoSymlinkedAncestors(join(planted, 'seed.py'), join(tmp, 'unrelated')))
        .toThrow('symlinked directory');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
