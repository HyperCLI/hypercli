import { afterEach, expect, it, vi } from 'vitest';
import { HostRuntime } from '@hypercli.com/sdk/hosts';
import { run } from '../src/commands/host.js';
import type { CommandContext } from '../src/core/types.js';
import { collectExecStdin } from '../src/core/exec-stdin.js';

vi.mock('../src/core/exec-stdin.js', () => ({ collectExecStdin: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each([
  ['ws://remote.invalid/ws?x#fragment', 'requires WSS'],
  ['wss://user:password@relay.invalid/ws?x#fragment', 'Invalid host relay configuration'],
])('does not relax relay validation for %s', async (url, message) => {
  vi.stubEnv('HYPER_AGENTS_API_KEY', 'runtime');
  vi.stubEnv('HYPER_HOST_RUNTIME_PROOF', 'proof');
  vi.stubEnv('HYPER_ACP_WS_URL', url);
  const ctx: CommandContext = { format: 'json', output: { result: vi.fn(), info: vi.fn() },
    client: () => { throw new Error('unexpected product API call'); } };
  await expect(run(ctx, ['exec', 'publication'])).rejects.toThrow(message);
});

it('retains the SDK rejection for an unnormalized relay base', async () => {
  const runtime = new HostRuntime({ baseUrl: 'ws://localhost/ws?x#fragment', bearer: 'key', proof: 'proof' });
  await expect(runtime.exec({ exposure: 'publication' })).rejects.toThrow('Invalid host relay configuration');
});

it.each([[0, 0], [7, 7], [-15, 143], [256, 1], [-200, 1]])(
  'preserves signed exec status %i in JSON and returns shell status %i',
  async (exitCode, status) => {
    vi.stubEnv('HYPER_AGENTS_API_KEY', 'runtime');
    vi.stubEnv('HYPER_HOST_RUNTIME_PROOF', 'proof');
    vi.stubEnv('HYPER_ACP_WS_URL', 'ws://localhost/ws');
    const exec = vi.spyOn(HostRuntime.prototype, 'exec').mockResolvedValue({
      stdout: Buffer.from([255]), stderr: Buffer.alloc(0), exitCode,
    });
    const result = vi.fn();
    const ctx: CommandContext = { format: 'json', output: { result, info: vi.fn() },
      client: () => { throw new Error('unexpected product API call'); } };
    expect(await run(ctx, ['exec', 'publication'])).toBe(status);
    expect(exec).toHaveBeenLastCalledWith({ exposure: 'publication', stdin: undefined });
    expect(result).toHaveBeenCalledWith({ exitCode, stdoutBase64: '/w==', stderrBase64: '' });
    vi.mocked(collectExecStdin).mockResolvedValue(Buffer.alloc(0));
    expect(await run(ctx, ['exec', 'publication', '--stdin'])).toBe(status);
    expect(exec).toHaveBeenLastCalledWith({ exposure: 'publication', stdin: Buffer.alloc(0) });
  },
);
