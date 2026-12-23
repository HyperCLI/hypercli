import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const id = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const uid = 'bbbbbbbb-1111-4111-8111-aaaaaaaaaaaa';
const next = 'cccccccc-1111-4111-8111-aaaaaaaaaaaa';
const receipt = { reset: true, invalidated_generation: 3, next_generation: 4 };
let home: string, file: string, base: string;
let server: ReturnType<typeof createServer>;
let requests: string[];
let roster: Record<string, unknown>[];
let fault: string;
let invalidatedAt: unknown;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'hyper-private-'));
  file = join(home, 'private-keys.json');
  requests = [];
  roster = [];
  fault = '';
  invalidatedAt = null;
  server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    let text = '';
    for await (const chunk of req) text += chunk;
    if (req.method === 'GET' && req.url === '/agents/keys') {
      const generations = roster.length ? [{ uid, generation: 3, invalidated_at: invalidatedAt }] : [];
      if (roster.length === 2) generations.push({ uid: next, generation: 4, invalidated_at: null });
      res.end(JSON.stringify({ key_sets: roster, generations }));
    } else if (req.method === 'POST' && (req.url === '/agents/keys/replace' ||
        (req.url === '/agents/keys/register' && fault === 'after-reset'))) {
      const { expected_generation_uid, admission_sig, ...row } = JSON.parse(text);
      if (!admission_sig || row.sig_sk || row.wrap_sk ||
          (req.url.endsWith('replace') && expected_generation_uid !== uid)) {
        res.writeHead(400).end('{}');
        return;
      }
      if (fault === 'conflict') return res.writeHead(409).end('{}');
      roster[0].revoked_at = invalidatedAt = '2026-01-01T00:00:00Z';
      roster.push({ ...row, key_set_id: next, kind: 'cli', generation_uid: next, revoked_at: null, p0: false });
      if (fault === 'lost') return res.destroy();
      res.end(JSON.stringify({ key_set_id: next, generation: 4, invalidated_generation: 3,
        p0: false, superseded: [] }));
    } else if (req.method === 'POST' && req.url === '/agents/keys/register') {
      const { admission_sig, ...row } = JSON.parse(text);
      if (!admission_sig || row.kind !== 'cli' || row.pairing_id || row.sig_sk || row.wrap_sk) {
        res.writeHead(400).end('{}');
        return;
      }
      roster = [{ ...row, key_set_id: id, generation_uid: uid, revoked_at: null }];
      if (fault === 'identity') roster[0].wrap_pk = 'different';
      res.end(JSON.stringify({ key_set_id: id, generation: fault === 'generation' ? 4 : 3,
        p0: false, superseded: [] }));
    } else if (req.method === 'POST' && req.url === '/agents/keys/reset' && text === '{}') {
      if (fault === 'refused') res.writeHead(409).end('{"detail":"mock refusal"}');
      else res.end(JSON.stringify(fault === 'invalid' ? { reset: true } : receipt));
    } else res.writeHead(404).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing mock address');
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
});

function cli(...args: string[]) {
  return new Promise<{ code: number | string | undefined; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], {
      cwd: root, env: { PATH: process.env.PATH, HOME: home, HYPER_HOME: home,
        HYPER_API_BASE: base, HYPER_AGENTS_API_BASE: base, HYPER_API_KEY: 'test-only' },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

it('dispatches only private, retaining all membership commands', async () => {
  const help = await cli('private', '--help');
  expect(help.code).toBe(0);
  for (const verb of ['create', 'reset', 'mint', 'register', 'show', 'wrap-first', 'pair',
    'authorize', 'admit', 'heal', 'revoke', 'rotate', 'open']) {
    expect(help.stdout).toContain(`hyper private ${verb}`);
  }
  expect(help.stdout).not.toContain('private-keys');
  expect((await cli('private-keys', '--help')).code).toBe(2);
  expect(requests).toEqual([]);
});

it('requires both replacement flags before touching custody or the registry', async () => {
  for (const flag of ['--replace', '--yes']) {
    const result = await cli('private', 'create', flag, '--json');
    expect(result.code).toBe(2);
    if (flag === '--replace') expect(result.stderr).toContain('--yes');
  }
  expect(requests).toEqual([]);
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
}, 15000);

it.each([true, false])('can create after refused replacement and separate reset, prior custody: %s', async hadKeys => {
  expect((await cli('private', 'create')).code).toBe(0);
  if (!hadKeys) await rm(file);
  fault = 'conflict';
  expect((await cli('private', 'create', '--replace', '--yes')).code).toBe(1);
  roster[0].revoked_at = invalidatedAt = '2026-01-01T00:00:00Z';
  fault = 'after-reset';
  requests = [];
  expect((await cli('private', 'create')).code).toBe(0);
  expect(requests.filter(r => r.startsWith('POST'))).toEqual(['POST /agents/keys/register']);
}, 15000);

it.each(['replace', 'lost', 'after-reset'])('installs only confirmed fresh custody: %s', async mode => {
  expect((await cli('private', 'create')).code).toBe(0);
  const original = await readFile(file, 'utf8');
  fault = mode;
  requests = [];
  const args = ['private', 'create', '--json'];
  if (mode === 'after-reset') roster[0].revoked_at = invalidatedAt = '2026-01-01T00:00:00Z';
  else args.push('--replace', '--yes');
  if (mode === 'lost') {
    expect((await cli(...args)).code).toBe(1);
    expect(await readFile(file, 'utf8')).toBe(original);
  }
  const result = await cli(...args);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ generation: 4, admitted: false, sig_kid: roster[1].sig_kid });
  expect(JSON.parse(await readFile(file, 'utf8')).sig_sk).not.toBe(JSON.parse(original).sig_sk);
  expect(requests.filter(r => r.startsWith('POST'))).toEqual([
    mode === 'after-reset' ? 'POST /agents/keys/register' : 'POST /agents/keys/replace']);
  await expect(stat(`${file}.pending`)).rejects.toMatchObject({ code: 'ENOENT' });
}, 15000);

it('creates once, confirms the active CLI identity and reuses it without session access', async () => {
  const first = await cli('private', 'create', '--json');
  expect(first.code, first.stderr).toBe(0);
  const original = await readFile(file, 'utf8');
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  const { sig_kid, wrap_kid } = JSON.parse(original).public;
  expect(JSON.parse(first.stdout)).toMatchObject({ registered: true, admitted: false,
    key_set_id: id, generation: 3, sig_kid, wrap_kid });
  expect(first.stdout + first.stderr).not.toMatch(/sig_sk|wrap_sk/);
  const again = await cli('--json', 'private', 'create');
  expect(JSON.parse(again.stdout)).toEqual(JSON.parse(first.stdout));
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(requests).toEqual(['GET /agents/keys', 'POST /agents/keys/register',
    'GET /agents/keys', 'GET /agents/keys']);
}, 15000);

it.each([undefined, false, 0, {}, '2026-01-01T00:00:00Z'])(
  'requires explicit live generation status on create and reuse: %j', async status => {
    invalidatedAt = status;
    expect.soft(await cli('private', 'create', '--json')).toMatchObject({ code: 1, stdout: '' });
    expect(requests).toEqual(['GET /agents/keys', 'POST /agents/keys/register', 'GET /agents/keys']);
    const original = await readFile(file, 'utf8');
    requests = [];
    expect(await cli('private', 'create', '--json')).toMatchObject({ code: 1, stdout: '' });
    expect(requests).toEqual(['GET /agents/keys']);
    expect(await readFile(file, 'utf8')).toBe(original);
  }, 15000);

it.each(['identity', 'generation'])('refuses unconfirmed create: %s', async mode => {
  fault = mode;
  expect(await cli('private', 'create', '--json')).toMatchObject({ code: 1, stdout: '' });
  expect(requests).toEqual(['GET /agents/keys', 'POST /agents/keys/register', 'GET /agents/keys']);
});

it('never replaces unreadable custody or re-registers revoked custody', async () => {
  expect((await cli('private', 'create')).code).toBe(0);
  roster[0].revoked_at = '2026-01-01';
  requests = [];
  expect(await cli('private', 'create')).toMatchObject({ code: 1, stdout: '' });
  expect(requests).toEqual(['GET /agents/keys']);
  await writeFile(file, 'broken');
  expect((await cli('private', 'create')).code).not.toBe(0);
  expect(await readFile(file, 'utf8')).toBe('broken');
  expect(requests).toEqual(['GET /agents/keys']);
}, 15000);

it('requires explicit consent and returns the account reset receipt without replacing custody', async () => {
  await writeFile(file, 'untouched');
  const denied = await cli('private', 'reset', '--json');
  expect(denied).toMatchObject({ code: 2, stdout: '' });
  expect(denied.stderr).toContain('private reset requires --yes');
  expect((await cli('private', 'reset', '--yes', 'extra')).code).toBe(2);
  expect(requests).toEqual([]);
  const result = await cli('private', 'reset', '--yes', '--json');
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(receipt);
  expect(requests).toEqual(['POST /agents/keys/reset']);
  expect(await readFile(file, 'utf8')).toBe('untouched');
}, 15000);

it.each(['refused', 'invalid'])('never reports success for a %s reset', async mode => {
  fault = mode;
  expect(await cli('private', 'reset', '--yes', '--json')).toMatchObject({ code: 1, stdout: '' });
  expect(requests).toEqual(['POST /agents/keys/reset']);
});
