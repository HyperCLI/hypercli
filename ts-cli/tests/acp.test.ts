import { afterEach, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { CommandContext } from '../src/core/types.js';

const mock = vi.hoisted(() => ({ callTool: vi.fn(), connect: vi.fn(), close: vi.fn(async () => {}), transport: vi.fn() }));
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({ Client: class {
  callTool = mock.callTool; connect = mock.connect; close = mock.close;
} }));
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({ StreamableHTTPClientTransport: class {
  constructor(...args: unknown[]) { mock.transport(...args); }
  close = mock.close;
} }));
import { run } from '../src/commands/acp.js';

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

const sessionId = '58387b0b-d4aa-43b3-875c-888750d43c57';
it.each([
  ['  product  ', 'runtime', 'product'],
  ['product', undefined, 'product'],
  [' \t ', ' runtime ', 'runtime'],
  [undefined, 'runtime', 'runtime'],
  ['same', 'same', 'same'],
])('uses the launch bearer for local MCP (%s, %s)', async (product, runtime, expected) => {
  vi.stubEnv('HYPER_API_KEY', product);
  vi.stubEnv('HYPER_AGENTS_API_KEY', runtime);
  vi.stubEnv('HYPER_ACP_MCP_PORT', '18522');
  vi.stubEnv('HYPER_ACP_MCP_SERVER', '');
  mock.callTool.mockResolvedValue({ content: [] });
  await run({ output: { result: vi.fn() } } as unknown as CommandContext, ['attach', '--file', 'f', '--id', sessionId]);
  expect(mock.transport).toHaveBeenCalledWith(new URL('http://127.0.0.1:18522/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${expected}` } },
  });
});

it('rejects blank credentials before creating a transport', async () => {
  vi.stubEnv('HYPER_API_KEY', '  ');
  vi.stubEnv('HYPER_AGENTS_API_KEY', '\t');
  await expect(run({} as CommandContext, ['attach', '--file', 'f', '--id', sessionId])).rejects.toThrow(/required for the local host/);
  expect(mock.transport).not.toHaveBeenCalled();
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
  mock.callTool.mockResolvedValue({ content: [] });
  await run({ output: { result: vi.fn() } } as unknown as CommandContext, ['attach', '--file', 'f', flag, sessionId]);
  expect(mock.callTool.mock.calls[0][0].arguments.sessionId).toBe(sessionId);
});

it.each([
  ['--session-id', 'bad'], ['--id', `${sessionId}\n`], ['--id', sessionId, '--session-id', sessionId.replace('5', '6')],
  ['--session-id', sessionId, '--session-id', 'bad'],
])('rejects invalid or conflicting targets before MCP: %j', async (...args) => {
  vi.stubEnv('HYPER_SESSION_ID', sessionId);
  vi.stubEnv('HYPER_AGENTS_API_KEY', 'offline-test-key');
  await expect(run({} as CommandContext, ['attach', '--file', 'f', ...args])).rejects.toThrow(/session/i);
  expect(mock.connect).not.toHaveBeenCalled();
});

it('uses invocation session ENV and the identical MCP operation without reading file bytes', async () => {
  vi.stubEnv('HYPER_SESSION_ID', '58387b0b-d4aa-43b3-875c-888750d43c57');
  vi.stubEnv('HYPER_AGENTS_API_KEY', 'offline-test-key');
  vi.stubEnv('HYPER_ACP_MCP_PORT', '18521');
  vi.stubEnv('HYPER_ACP_MCP_SERVER', '');
  const receipt = { content: [{ type: 'text', text: '{"ok":true,"persisted":false}' }] };
  mock.callTool.mockResolvedValue(receipt);
  const result = vi.fn();
  const ctx = { output: { result }, client: vi.fn() } as unknown as CommandContext;
  expect(await run(ctx, ['attach', '--file', 'test.bin'])).toBe(0);
  expect(mock.callTool).toHaveBeenCalledWith({ name: 'attach_file', arguments: {
    path: resolve('test.bin'), sessionId: '58387b0b-d4aa-43b3-875c-888750d43c57',
  } }, undefined, { timeout: 90000 });
  expect(result).toHaveBeenCalledWith(receipt, JSON.stringify(receipt, null, 2));
  expect(ctx.client).not.toHaveBeenCalled();
});

it('refuses missing session context without connecting', async () => {
  vi.stubEnv('HYPER_SESSION_ID', '');
  await expect(run({} as CommandContext, ['attach', '--file', 'test.bin'])).rejects.toThrow('HYPER_SESSION_ID');
  expect(mock.connect).not.toHaveBeenCalled();
});
