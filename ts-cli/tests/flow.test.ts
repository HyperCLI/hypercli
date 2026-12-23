/**
 * Tests for `hyper flow` (src/commands/flow.ts).
 *
 * Mock seam: CommandContext.client is an injectable lazy factory — tests pass
 * a fake HyperCLI whose `renders` member is a bag of vi.fn()s, so SDK call
 * surfaces (method name, first arg, params payload) are assertable directly.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HyperCLI, Render } from '@hypercli.com/sdk';
import * as flow from '../src/commands/flow.js';
import { CliError, UsageError, exitCodeFor } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';

let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let stdoutChunks: string[];
let stderrChunks: string[];

const stdout = () => stdoutChunks.join('');
const stderr = () => stderrChunks.join('');

beforeEach(() => {
  stdoutChunks = [];
  stderrChunks = [];
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof stdoutSpy;
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof stderrSpy;
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
});

// ---------- fixtures ----------

function renderFixture(overrides: Partial<Render> = {}): Render {
  return {
    renderId: 'r_123',
    state: 'queued',
    template: null,
    renderType: 'text-to-image',
    tags: null,
    resultUrl: null,
    error: null,
    createdAt: 1770000000,
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

function fakeRenders(overrides: Partial<ReturnType<typeof baseRenders>> = {}) {
  return { ...baseRenders(), ...overrides };
}

function baseRenders() {
  return {
    catalog: vi.fn(async () => ({ qwen21: { templates: { sample: { inputs: {
      prompt: { type: 'STRING', writable: true },
      seed: { type: 'INT', writable: true },
      enabled: { type: 'BOOLEAN', writable: true },
      'images.image_5_1': { type: 'IMAGE', writable: true, media: true },
    } } } } })),
    submit: vi.fn(async (_family: string, _template: string, _inputs: Record<string, unknown>) => renderFixture()),
    status: vi.fn(async () => ({ renderId: 'r_123', state: 'running', progress: 0,
      resultFileId: 'file-123', resultUrl: 'https://cdn.example.com/out.png', error: 'details' })),
    flow: vi.fn(async (type: string, params: Record<string, unknown>) => {
      void type;
      void params;
      return renderFixture();
    }),
    list: vi.fn(async () => [
      renderFixture(),
      renderFixture({ renderId: 'r_456', state: 'completed', resultUrl: 'https://cdn.example.com/out.png' }),
    ]),
    get: vi.fn(async () =>
      renderFixture({ state: 'completed', resultUrl: 'https://cdn.example.com/out.png', completedAt: 1770000060 }),
    ),
    wait: vi.fn(async () =>
      renderFixture({ state: 'completed', resultUrl: 'https://cdn.example.com/out.png', resultFileId: 'file-456', completedAt: 1770000060 }),
    ),
    cancel: vi.fn(async () => ({ ok: true })),
  };
}

type FakeRenders = ReturnType<typeof fakeRenders>;

function fakeClient(renders: FakeRenders): HyperCLI {
  return { renders } as unknown as HyperCLI;
}

function makeCtx(client: HyperCLI, format: 'table' | 'json' = 'table'): CommandContext {
  return {
    client: vi.fn(async () => client),
    output: createOutput(format),
    format,
  };
}

// ---------- tests ----------

describe('hyper flow', () => {
  it('filters catalog and describes the server descriptor', async () => {
    const renders = fakeRenders();
    await flow.run(makeCtx(fakeClient(renders), 'json'), ['catalog', '--family', 'qwen21']);
    expect(Object.keys(JSON.parse(stdout()))).toEqual(['qwen21']);
    stdoutChunks = [];
    await flow.run(makeCtx(fakeClient(renders), 'json'), ['describe', 'qwen21', 'sample']);
    expect(JSON.parse(stdout()).inputs.prompt.type).toBe('STRING');
    await expect(flow.run(makeCtx(fakeClient(renders)), ['describe', 'qwen21', 'missing'])).rejects.toThrow(UsageError);
    await expect(flow.run(makeCtx(fakeClient(renders)), ['catalog', '--family', 'missing'])).rejects.toThrow(UsageError);
  });

  it.each(['failed', 'cancelled'])('wait retains the %s record and exits nonzero', async (state) => {
    const record = renderFixture({ state, error: 'terminal detail' });
    const renders = fakeRenders({ wait: vi.fn(async () => record) });
    const error = await flow.run(makeCtx(fakeClient(renders), 'json'), ['wait', 'r_123']).catch(e => e);
    expect(exitCodeFor(error)).toBe(1);
    expect(JSON.parse(stdout())).toEqual(record);
  });

  it('wait returns the file ID without disclosing signed links embedded in legacy fields', async () => {
    const signed = 'https://storage.example/file?X-Amz-Signature=fixture';
    const record = renderFixture({ state: 'completed', resultUrl: signed, resultFileId: 'f' });
    const renders = fakeRenders({ wait: vi.fn(async () => record) });
    await flow.run(makeCtx(fakeClient(renders), 'json'), ['wait', 'r_123']);
    expect(JSON.parse(stdout()).resultFileId).toBe('f');
    expect(stdout() + stderr()).not.toContain(signed);
  });
  it('submits upstream names with typed values and owned media bindings', async () => {
    const renders = fakeRenders();
    await flow.run(makeCtx(fakeClient(renders)), [
      'submit', 'qwen21', 'sample', '--input', 'prompt=42', '--input', 'seed=0',
      '--input', 'enabled=false', '--media', 'images.image_5_1=owned',
    ]);
    expect(renders.submit).toHaveBeenCalledWith('qwen21', 'sample', {
      prompt: '42', seed: 0, enabled: false, 'images.image_5_1': { file_id: 'owned' },
    });
  });
  it('(a) create merges typed flags first, then --param overrides (param wins)', async () => {
    const renders = fakeRenders();
    const ctx = makeCtx(fakeClient(renders));

    await flow.run(ctx, [
      'create', 'text-to-image',
      '--prompt', 'a cat',
      '--width', '512',
      '--param', 'width=1024',
      '--param', 'hd=true',
    ]);

    expect(renders.flow).toHaveBeenCalledTimes(1);
    const [type, params] = renders.flow.mock.calls[0];
    expect(type).toBe('text-to-image');
    expect(params).toEqual({ prompt: 'a cat', width: 1024, hd: true });
    expect(stdout()).toContain('r_123');
    expect(stdout()).toContain('hyper flow status r_123');
    expect(stderr()).toBe('');
  });

  it('(b) create rejects an unknown flow type with the candidate list', async () => {
    const renders = fakeRenders();
    const ctx = makeCtx(fakeClient(renders));

    const err: unknown = await flow.run(ctx, ['create', 'nope', '--param', 'prompt=x']).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(UsageError);
    expect(exitCodeFor(err)).toBe(2);
    const message = (err as Error).message;
    expect(message).toContain("'nope'");
    expect(message).toContain('text-to-image');
    expect(message).not.toContain('first-last-frame-video');
    expect(renders.flow).not.toHaveBeenCalled();
    expect(ctx.client).not.toHaveBeenCalled();
  });

  it('previews parameter shapes without exposing media or prompts', async () => {
    const renders = fakeRenders();
    const ctx = makeCtx(fakeClient(renders));

    await flow.run(ctx, ['create', 'text-to-image', '--prompt', 'a cat', '--dry-run',
      '--notify-url', 'https://private.test/link?token=SECRET', '--param', 'secret=123456', '--width', '512']);

    expect(ctx.client).not.toHaveBeenCalled();
    expect(renders.flow).not.toHaveBeenCalled();
    expect(JSON.parse(stdout())).toEqual({ type: 'text-to-image',
      params: { prompt: '[redacted]', notify_url: '[redacted]', secret: '[redacted]', width: 512 } });
    expect(stderr()).toBe('');
  });

  it.each(['image-to-video', 'image-to-image', 'speaking-video'])('checks %s media even in previews', async type => {
    const ctx = makeCtx(fakeClient(fakeRenders()));
    await expect(flow.run(ctx, ['create', type, '--prompt', 'x', '--dry-run'])).rejects.toThrow('--file-ids');
  });

  it('(d) speaking video uses owned media and is listed in help', async () => {
    const renders = fakeRenders();

    await flow.run(makeCtx(fakeClient(renders)), [
      'create', 'speaking-video',
      '--prompt', 'hi',
      '--file-ids', 'image', '--file-ids', 'audio',
      '--dry-run',
    ]);

    const resolved = JSON.parse(stdout());
    expect(resolved.type).toBe('speaking-video');
    expect(resolved.params.file_ids).toEqual(['[redacted]', '[redacted]']);
    expect(renders.flow).not.toHaveBeenCalled();

    stdoutChunks = [];
    await flow.run(makeCtx(fakeClient(renders)), ['--help']);
    const help = stdout();
    expect(help).toContain('text-to-image');
    expect(help).toContain('hyper files upload');
    expect(help).toContain('speaking-video');
    expect(help).not.toContain('hidream');
    expect(help).not.toContain('first-last-frame-video');
  });

  it.each([['--media', 'https://private.test/file'], ['--media', '/tmp/a'],
    ['--media', 'data:image/png;base64,xyz'], ['--input', '{"file_id":"id"}']])(
    'rejects unsupported catalog media via %s before submission', async (flag, source) => {
      const renders = fakeRenders();
      await expect(flow.run(makeCtx(fakeClient(renders)), ['submit', 'qwen21', 'sample',
        flag, `images.image_5_1=${source}`])).rejects.toThrow(UsageError);
      expect(renders.submit).not.toHaveBeenCalled();
    });

  it('does not echo an untrusted timeout state', async () => {
    const renders = fakeRenders({
      wait: vi.fn(async () => { throw new Error('did not complete within 1s SECRET'); }),
      get: vi.fn(async () => renderFixture({ state: 'https://example.test/SECRET' })),
    });
    await expect(flow.run(makeCtx(fakeClient(renders)), ['wait', 'r_123'])).rejects.toThrow('final state: unknown');
  });

  it('(e) wait maps an SDK timeout to CliError naming the final state', async () => {
    const renders = fakeRenders({
      wait: vi.fn(async () => {
        throw new Error(
          'Render r_123 did not complete within 1s (+1800s queue grace, +300s active grace); lastRender={"state":"running"}',
        );
      }),
      get: vi.fn(async () => renderFixture({ state: 'running' })),
    });
    const ctx = makeCtx(fakeClient(renders));

    const err: unknown = await flow.run(ctx, ['wait', 'r_123', '--timeout', '1']).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(CliError);
    expect(exitCodeFor(err)).toBe(1);
    expect((err as Error).message).toContain('did not complete within 1s');
    expect((err as Error).message).toContain('running');
    expect(stdout()).toBe('');
  });

  it('(e2) wait prints the final status line on success', async () => {
    const renders = fakeRenders();
    const ctx = makeCtx(fakeClient(renders));

    await flow.run(ctx, ['wait', 'r_123', '--timeout', '5']);

    expect(renders.wait).toHaveBeenCalledWith('r_123', { timeoutMs: 5000 });
    expect(stdout()).toContain('flow r_123 completed');
    expect(stdout()).toContain('result_file_id: file-456');
    expect(stdout()).toContain('https://cdn.example.com/out.png');
  });

  it('(f) status uses lightweight status and preserves zero progress', async () => {
    const renders = fakeRenders();
    const ctx = makeCtx(fakeClient(renders));

    await flow.run(ctx, ['status', 'r_123']);

    expect(renders.status).toHaveBeenCalledWith('r_123');
    expect(renders.get).not.toHaveBeenCalled();
    const out = stdout();
    expect(out).toContain('running');
    expect(out).toContain('progress  0');
    expect(out).toContain('file-123');
    expect(out).toContain('https://cdn.example.com/out.png');
    expect(out).toContain('details');
    expect(stderr()).toBe('');
  });

  it('(g) cancel without an interactive TTY refuses without --yes', async () => {
    const renders = fakeRenders();
    const ctx = makeCtx(fakeClient(renders));

    await expect(flow.run(ctx, ['cancel', 'r_123'])).rejects.toThrow(
      'refusing to cancel r_123 without confirmation',
    );
    expect(renders.cancel).not.toHaveBeenCalled();
  });

  it('(g) cancel proceeds with --yes', async () => {
    const renders = fakeRenders();
    const ctx = makeCtx(fakeClient(renders));

    await flow.run(ctx, ['cancel', 'r_123', '--yes']);

    expect(renders.cancel).toHaveBeenCalledWith('r_123');
    expect(stdout()).toContain('cancelled flow r_123');
    expect(stderr()).toBe('');
  });

  it('list renders a table and forwards --state to the SDK', async () => {
    const renders = fakeRenders();
    const ctx = makeCtx(fakeClient(renders));

    await flow.run(ctx, ['list', '--state', 'completed']);

    expect(renders.list).toHaveBeenCalledWith({ state: 'completed' });
    const out = stdout();
    expect(out).toContain('ID');
    expect(out).toContain('RESULTS');
    expect(out).toContain('r_123');
    expect(out).toContain('r_456');
  });
});
