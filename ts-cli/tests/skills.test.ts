import { HyperCLI } from '@hypercli.com/sdk';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  'hyper-proxy-browser-use',
  'hyper-proxy-host-exec',
  'hyper-proxy-port-forward',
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

async function invoke(args: string[], options: { destRoot?: string } = {}): Promise<Captured> {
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
    await run(ctx, args, options);
    return captured;
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
}

const live = {
  name: 'live-only',
  description: 'Live fixture.',
  commands: ['hyper skills'],
  version: 1,
  firstrun: false,
  related_skills: [] as string[],
};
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

  it('forwards --persona on list and rejects invalid or misplaced --persona', async () => {
    const scoped = {
      ...live,
      name: 'atlas-ops',
      version: 2,
      firstrun: true,
      related_skills: ['hypercli'],
      persona: 'atlas',
    };
    const fetch = installFetch(() => Response.json({ skills: [live, scoped] }));
    const { stdout } = await invoke(['ls', '--persona', 'atlas', '--json']);
    expect(JSON.parse(stdout)).toEqual([live, scoped]);
    expect(fetch).toHaveBeenCalledWith('https://skills.test/agents/skills?persona=atlas', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer fixture' }),
    }));
    await expect(invoke(['list', '--persona', 'Atlas'])).rejects.toBeInstanceOf(UsageError);
    await expect(invoke(['live', '--persona', 'atlas'])).rejects.toBeInstanceOf(UsageError);
  });

  it('lets Backend resolve the requested prefix and renders metadata header + full document', async () => {
    const doc = {
      ...live,
      version: 2,
      firstrun: true,
      related_skills: ['hypercli'],
      persona: 'atlas',
      markdown: '---\nname: live-only\n---\n# Live body\n',
      artifacts: [{ name: 'scripts/seed.py', sha256: 'a'.repeat(64), bytes: 14 }],
    };
    const fetch = installFetch(() => Response.json(doc));
    const human = (await invoke(['live'])).stdout;
    expect(human).toBe(
      '[version: 2 | firstrun: true | persona: atlas | related_skills: hypercli | artifacts: scripts/seed.py]\n\n# Live body\n',
    );
    expect(JSON.parse((await invoke(['live', '--json'])).stdout)).toEqual(doc);
    expect(fetch).toHaveBeenCalledWith('https://skills.test/agents/skills/live', expect.anything());
  });

  it('omits empty artifacts and persona from inspect --json', async () => {
    const doc = { ...live, markdown: '# Plain body\n' };
    installFetch(() => Response.json(doc));
    const parsed = JSON.parse((await invoke(['live', '--json'])).stdout);
    expect(parsed).toEqual(doc);
    expect('artifacts' in parsed).toBe(false);
    expect('persona' in parsed).toBe(false);
  });

  it('propagates Backend rejection even for an installed name', async () => {
    installFetch(() => Response.json({ detail: 'Product API key required' }, { status: 401 }));
    await expect(invoke(['hypercli'])).rejects.toThrow('Product API key required');
    await expect(invoke(['list'])).rejects.toThrow('Product API key required');
  });

  it('rejects extra arguments on the listing forms before requesting the catalog', async () => {
    await expect(invoke(['list', 'extra'])).rejects.toBeInstanceOf(UsageError);
    await expect(invoke(['ls', 'extra'])).rejects.toBeInstanceOf(UsageError);
  });

  it('reads several skills in one command as sequential live reads', async () => {
    const docs: Record<string, Record<string, unknown>> = {
      'live-only': { ...live, markdown: '# Live body\n' },
      'atlas-ops': { ...live, name: 'atlas-ops', persona: 'atlas', markdown: '# Atlas body\n' },
    };
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      return Response.json(docs[url.split('/').pop() ?? '']);
    }));
    const human = (await invoke(['live-only', 'atlas-ops'])).stdout;
    expect(human).toBe(
      '[version: 1 | firstrun: false]\n\n# Live body\n'
      + '\n[version: 1 | firstrun: false | persona: atlas]\n\n# Atlas body\n',
    );
    const parsed = JSON.parse((await invoke(['live-only', 'atlas-ops', '--json'])).stdout);
    // The batch result is an array of the same per-skill records the
    // single-name form prints; one positional keeps today's exact shape.
    expect(parsed).toEqual([docs['live-only'], docs['atlas-ops']]);
    expect(JSON.parse((await invoke(['live-only', '--json'])).stdout)).toEqual(docs['live-only']);
    expect(seen).toEqual([
      'https://skills.test/agents/skills/live-only',
      'https://skills.test/agents/skills/atlas-ops',
      'https://skills.test/agents/skills/live-only',
      'https://skills.test/agents/skills/atlas-ops',
      'https://skills.test/agents/skills/live-only',
    ]);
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

  it('writes every bundled skill as <dir>/<name>/SKILL.md with valid YAML frontmatter and body', async () => {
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
      ) as { name: string; description: string; commands: string[]; markdown: string };
      const exported = readFileSync(file, 'utf8');
      expect(exported.startsWith(`---\nname: ${skillName}\n`)).toBe(true);
      expect(exported).toContain('\nversion: 1\nfirstrun: false\n');
      const fmEnd = exported.indexOf('\n---\n\n', 4);
      expect(fmEnd).toBeGreaterThan(0);
      const exportedBody = exported.slice(fmEnd + '\n---\n\n'.length);
      expect(exportedBody.startsWith('---\n')).toBe(false);
      const rawBody = compiled.markdown.replace(/\r\n/g, '\n');
      const expectedBody = rawBody.startsWith('---\n')
        ? rawBody.slice(rawBody.indexOf('\n---', 4) + '\n---'.length).replace(/^\n+/, '')
        : rawBody;
      expect(exportedBody).toBe(expectedBody.trimEnd() + '\n');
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
  const SCRIPT_BODY = "#!/usr/bin/env python3\nprint('seed')\n";
  const NOTES_BODY = 'seed notes\n';
  const sha256 = (body: string | Uint8Array): string => createHash('sha256').update(body).digest('hex');
  const size = (body: string | Uint8Array): number =>
    typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength;
  const entry = (name: string, body: string | Uint8Array) => ({ name, sha256: sha256(body), bytes: size(body) });
  const document = {
    name: 'live-only',
    description: 'Live fixture.',
    commands: ['hyper skills'],
    markdown: '---\nname: live-only\n---\n# body\n',
    artifacts: [entry('scripts/seed.py', SCRIPT_BODY), entry('notes.txt', NOTES_BODY)],
  };
  /** Served bodies by artifact name. */
  const bodies: Record<string, Uint8Array> = {
    'scripts/seed.py': Buffer.from(SCRIPT_BODY, 'utf8'),
    'notes.txt': Buffer.from(NOTES_BODY, 'utf8'),
  };

  const artifactUrl = (name: string): string => `/agents/skills/live-only/artifacts/${name}`;

  function dispatchFetch(responder: (url: string) => Response | undefined) {
    const fetch = vi.fn(async (input: unknown) =>
      responder(typeof input === 'string' ? input : (input as { url: string }).url) ??
      new Response(JSON.stringify({ detail: 'no fixture' }), { status: 500 }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  /** The document and every served body, each with its transport digest. */
  function catalogFetch(doc: typeof document = document, served: Record<string, Uint8Array> = bodies) {
    return dispatchFetch((url) => {
      if (url.endsWith('/agents/skills/live')) return Response.json(doc);
      const match = Object.entries(served).find(([name]) => url.endsWith(artifactUrl(name)));
      if (match === undefined) return undefined;
      return new Response(Buffer.from(match[1]), {
        headers: { 'x-skills-artifact-sha256': sha256(match[1]) },
      });
    });
  }

  it.each([
    { artifact: 'scripts/seed.py', body: SCRIPT_BODY, mode: 0o755, label: 'executable (0755)' },
    { artifact: 'notes.txt', body: NOTES_BODY, mode: 0o644, label: 'as a plain file (0644)' },
  ])('fetches $artifact, verifies the manifest sha256, and writes it $label', async ({ artifact, body, mode }) => {
    catalogFetch();
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const dest = join(tmp, 'out', artifact);
      const { stdout } = await invoke(['get', 'live', artifact, '--dest', dest, '--json']);
      expect(JSON.parse(stdout)).toEqual({
        skill: 'live-only', artifact, sha256: sha256(body), bytes: size(body), path: dest,
      });
      expect(readFileSync(dest, 'utf8')).toBe(body);
      expect(statSync(dest).mode & 0o777).toBe(mode);
      expect(statSync(dirname(dest)).mode & 0o777).toBe(0o755);
      expect(readdirSync(dirname(dest)).filter((entry) => entry.includes('.tmp-'))).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stages under the default root when --dest is omitted, the root created owner-only', async () => {
    const fetch = catalogFetch();
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    const destRoot = join(tmp, 'hypercli-skills');
    try {
      const { stdout } = await invoke(['get', 'live', 'scripts/seed.py', '--json'], { destRoot });
      const expected = join(destRoot, 'live-only', 'scripts', 'seed.py');
      expect(JSON.parse(stdout)).toEqual({
        skill: 'live-only', artifact: 'scripts/seed.py', sha256: sha256(SCRIPT_BODY), bytes: size(SCRIPT_BODY), path: expected,
      });
      expect(readFileSync(expected, 'utf8')).toBe(SCRIPT_BODY);
      expect(fetch).toHaveBeenCalledWith(
        'https://skills.test/agents/skills/live-only/artifacts/scripts/seed.py',
        expect.anything(),
      );
      expect(statSync(destRoot).mode & 0o777).toBe(0o700);
      for (const dir of ['live-only', 'live-only/scripts']) {
        expect(statSync(join(destRoot, dir)).mode & 0o777).toBe(0o755);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('leaves the mode of a default root that already exists alone', async () => {
    catalogFetch();
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    const destRoot = join(tmp, 'hypercli-skills');
    mkdirSync(destRoot, { mode: 0o755 });
    try {
      await invoke(['get', 'live', 'scripts/seed.py'], { destRoot });
      expect(statSync(destRoot).mode & 0o777).toBe(0o755);
      expect(readFileSync(join(destRoot, 'live-only', 'scripts', 'seed.py'), 'utf8')).toBe(SCRIPT_BODY);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects relative or trailing-slash --dest values before any fetch', async () => {
    const fetch = catalogFetch();
    await expect(invoke(['get', 'live', 'scripts/seed.py', '--dest', 'relative/path.py'])).rejects.toBeInstanceOf(UsageError);
    await expect(invoke(['get', 'live', 'scripts/seed.py', '--dest', '/tmp/dir/'])).rejects.toBeInstanceOf(UsageError);
    expect(fetch).not.toHaveBeenCalled();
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

  it('writes the served bytes exactly: a byte-order mark and CRLF line endings survive', async () => {
    const served = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('#!/usr/bin/env python3\r\nprint(1)\r\n')]);
    catalogFetch({ ...document, artifacts: [entry('scripts/seed.py', served)] }, { 'scripts/seed.py': served });
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const dest = join(tmp, 'held', 'seed.py');
      await invoke(['get', 'live', 'scripts/seed.py', '--dest', dest]);
      expect(readFileSync(dest).equals(served)).toBe(true);
      // The byte-order mark precedes `#!`, so the file is not directly invokable.
      expect(statSync(dest).mode & 0o777).toBe(0o644);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('writes a body larger than 1 MiB when the manifest vouches for it (the cap is the backend\'s)', async () => {
    const served = Buffer.from(`#!/bin/sh\n${'#'.repeat(1024 * 1024)}\n`, 'utf8');
    catalogFetch({ ...document, artifacts: [entry('scripts/seed.py', served)] }, { 'scripts/seed.py': served });
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const dest = join(tmp, 'held', 'seed.py');
      const { stdout } = await invoke(['get', 'live', 'scripts/seed.py', '--dest', dest, '--json']);
      expect(JSON.parse(stdout).bytes).toBe(served.byteLength);
      expect(readFileSync(dest).equals(served)).toBe(true);
      expect(statSync(dest).mode & 0o777).toBe(0o755);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each([
    ['the manifest digest', { ...document, artifacts: [{ ...entry('scripts/seed.py', SCRIPT_BODY), sha256: '0'.repeat(64) }] }, 'failed verification'],
    ['the manifest byte count', { ...document, artifacts: [{ ...entry('scripts/seed.py', SCRIPT_BODY), bytes: SCRIPT_BODY.length + 1 }] }, 'failed verification'],
  ])('writes nothing when %s does not match the body', async (_, doc, message) => {
    catalogFetch(doc);
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const dest = join(tmp, 'held', 'seed.py');
      const err = (await invoke(['get', 'live', 'scripts/seed.py', '--dest', dest]).catch((e: unknown) => e)) as CliError;
      expect(err.message).toContain(message);
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('writes nothing when the transport digest header disagrees', async () => {
    dispatchFetch((url) => {
      if (url.endsWith('/agents/skills/live')) return Response.json(document);
      if (url.endsWith(artifactUrl('scripts/seed.py'))) {
        return new Response(Buffer.from(SCRIPT_BODY, 'utf8'), { headers: { 'x-skills-artifact-sha256': 'f'.repeat(64) } });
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

  it('verifies against the manifest alone when the transport digest header is absent', async () => {
    dispatchFetch((url) => {
      if (url.endsWith('/agents/skills/live')) return Response.json(document);
      if (url.endsWith(artifactUrl('scripts/seed.py'))) return new Response(Buffer.from(SCRIPT_BODY, 'utf8'));
      return undefined;
    });
    const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-get-'));
    try {
      const dest = join(tmp, 'seed.py');
      const { stdout } = await invoke(['get', 'live', 'scripts/seed.py', '--dest', dest, '--json']);
      expect(JSON.parse(stdout).sha256).toBe(sha256(SCRIPT_BODY));
      expect(readFileSync(dest, 'utf8')).toBe(SCRIPT_BODY);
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
