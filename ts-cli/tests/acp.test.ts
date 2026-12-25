import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { CommandContext } from '../src/core/types.js';

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { run } from '../src/commands/acp.js';

const calls: { method?: string; url?: string; auth?: string; body: unknown }[] = [];
let reply: unknown;
let status: number;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
  res.writeHead(status, {'Content-Type':'application/json', Location:'/other'});
  res.end(JSON.stringify(reply));
});

beforeEach(async () => {
  calls.length = 0;
  status = 200;
  reply = {sessionId, text:'Shared `.outbox/test.bin`.', isError:false};
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  vi.stubEnv('HYPER_ACP_MCP_PORT', String((server.address() as AddressInfo).port));
  vi.stubEnv('HYPER_ACP_MCP_SERVER', '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>(done => server.close(() => done()));
});

const sessionId = '58387b0b-d4aa-43b3-875c-888750d43c57';
it.each([
  ['  product  ', 'runtime', 'product'],
  ['product', undefined, 'product'],
  [' \t ', ' runtime ', 'runtime'],
  [undefined, 'runtime', 'runtime'],
  ['same', 'same', 'same'],
])('uses the launch bearer for local publication (%s, %s)', async (product, runtime, expected) => {
  vi.stubEnv('HYPER_API_KEY', product);
  vi.stubEnv('HYPER_AGENTS_API_KEY', runtime);
  vi.stubEnv('HYPER_ACP_MCP_SERVER', '');
  await run({ output: { result: vi.fn() } } as unknown as CommandContext, ['attach', '--file', 'f', '--id', sessionId]);
  expect(calls).toEqual([{ method: 'POST', url: '/attach', auth: `Bearer ${expected}`, body: { path: resolve('f'), sessionId, overwrite: false } }]);
});

it('rejects blank credentials before creating a transport', async () => {
  vi.stubEnv('HYPER_API_KEY', '  ');
  vi.stubEnv('HYPER_AGENTS_API_KEY', '\t');
  await expect(run({} as CommandContext, ['attach', '--file', 'f', '--id', sessionId])).rejects.toThrow(/required for the local host/);
  expect(calls).toHaveLength(0);
});

it('does not hydrate a saved product key for the compiled local command', () => {
  const home = mkdtempSync(resolve(tmpdir(), 'acp-cli-'));
  try {
    writeFileSync(resolve(home, 'config'), 'HYPER_API_KEY=saved-key\n');
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL('../dist/index.js', import.meta.url)), '--json', 'acp', 'attach', '--file', 'f', '--id', sessionId,
    ], { encoding: 'utf8', env: { HOME: home, HYPER_HOME: home, HYPER_ACP_MCP_PORT: '0' } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('required for the local host');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it.each(['--id', '--session-id'])('uses explicit %s over the environment', async flag => {
  vi.stubEnv('HYPER_SESSION_ID', 'invalid');
  vi.stubEnv('HYPER_AGENTS_API_KEY', 'offline-test-key');
  vi.stubEnv('HYPER_ACP_MCP_SERVER', '');
  await run({ output: { result: vi.fn() } } as unknown as CommandContext, ['attach', '--file', 'f', flag, sessionId]);
  expect(calls[0]?.body).toMatchObject({sessionId});
});

it.each([
  ['--session-id', 'bad'], ['--id', `${sessionId}\n`], ['--id', sessionId, '--session-id', sessionId.replace('5', '6')],
  ['--session-id', sessionId, '--session-id', 'bad'],
])('rejects invalid or conflicting targets before publication: %j', async (...args) => {
  vi.stubEnv('HYPER_SESSION_ID', sessionId);
  vi.stubEnv('HYPER_AGENTS_API_KEY', 'offline-test-key');
  await expect(run({} as CommandContext, ['attach', '--file', 'f', ...args])).rejects.toThrow(/session/i);
  expect(calls).toHaveLength(0);
});

it('uses invocation context and forwards overwrite without reading the file', async () => {
  vi.stubEnv('HYPER_SESSION_ID', sessionId);
  vi.stubEnv('HYPER_API_KEY', 'offline-test-key');
  const result = vi.fn();
  const ctx = { output: { result } } as unknown as CommandContext;
  expect(await run(ctx, ['attach', '--file', 'test.bin', '--overwrite'])).toBe(0);
  expect(calls[0]?.body).toEqual({path:resolve('test.bin'), sessionId, overwrite:true});
  expect(result.mock.calls[0][0]).toEqual({content:[{type:'text',text:'Shared `.outbox/test.bin`.'}],isError:false});
});

it('preserves host refusals and suppresses reflected credentials', async () => {
  vi.stubEnv('HYPER_API_KEY', 'offline-test-key');
  reply = { sessionId, text: 'Bearer offline-test-key', isError: true };
  const result = vi.fn();
  const ctx = { output: { result } } as unknown as CommandContext;
  expect(await run(ctx, ['attach', '--file', 'f', '--id', sessionId])).toBe(1);
  expect(result.mock.calls[0][0]).toEqual({ content: [{ type: 'text', text: '[redacted]' }], isError: true });
  expect(calls).toHaveLength(1);
});

it('previews without keys, file access or HTTP', async () => {
  vi.stubEnv('HYPER_API_KEY', '');
  vi.stubEnv('HYPER_AGENTS_API_KEY', '');
  const result = vi.fn();
  await run({output:{result}} as unknown as CommandContext, ['attach','--file','absent','--id',sessionId,'--dry-run']);
  expect(result.mock.calls[0][0]).toMatchObject({executed:false,sessionId});
  expect(calls).toHaveLength(0);
});

it.each([200,307,500])('never replays or accepts a mismatched receipt (%s)', async code => {
  status = code;
  reply = {sessionId:'wrong',text:'Shared',isError:false};
  vi.stubEnv('HYPER_API_KEY', 'offline-test-key');
  await expect(run({} as CommandContext, ['attach','--file','f','--id',sessionId])).rejects.toThrow(/uncertain/);
  expect(calls).toHaveLength(1);
});

it('refuses missing session context without connecting', async () => {
  vi.stubEnv('HYPER_SESSION_ID', '');
  await expect(run({} as CommandContext, ['attach', '--file', 'test.bin'])).rejects.toThrow('HYPER_SESSION_ID');
  expect(calls).toHaveLength(0);
});
