import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AvailableGPU, HyperCLI, Job } from '@hypercli.com/sdk';
import * as jobs from '../src/commands/jobs.js';
import { exitCodeFor, printError } from '../src/core/errors.js';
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

const ID_A = 'abc10000-0000-0000-0000-000000000001';
const ID_B = 'abc20000-0000-0000-0000-000000000002';
const ID_FULL = '11111111-2222-3333-4444-555555555555';

function jobFixture(overrides: Partial<Job> = {}): Job {
  return {
    jobId: ID_FULL,
    jobKey: 'key',
    state: 'running',
    gpuType: 'l40s',
    gpuCount: 1,
    region: 'us',
    constraints: null,
    interruptible: true,
    pricePerHour: 0.8,
    pricePerSecond: 0.0002,
    dockerImage: 'nvidia/cuda:12.6.3',
    runtime: 3600,
    elapsed: 10,
    timeLeft: 3590,
    hostname: null,
    coldBoot: false,
    createdAt: 1_700_000_000,
    startedAt: 1_700_000_005,
    completedAt: null,
    tags: null,
    ...overrides,
  };
}

function gpuFixture(overrides: Partial<AvailableGPU> = {}): AvailableGPU {
  return {
    gpuType: 'l40s',
    gpuName: 'L40S',
    gpuCount: 1,
    cpuCores: 16,
    memoryGb: 128,
    storageGb: 200,
    region: 'us',
    regionName: 'US',
    country: 'US',
    priceSpot: 0.8,
    priceOnDemand: 1.2,
    ...overrides,
  };
}

interface FakeHandlers {
  list?: () => Promise<Job[]>;
  get?: (id: string) => Promise<Job>;
  create?: (options: unknown) => Promise<Job>;
  token?: (id: string) => Promise<string>;
  cancel?: (id: string) => Promise<unknown>;
  extend?: (id: string, runtime: number) => Promise<Job>;
  logs?: (id: string) => Promise<string>;
  exec?: (id: string, command: string[], timeout: number) => Promise<unknown>;
  listAvailable?: (gpu?: string, region?: string) => Promise<AvailableGPU[]>;
  capacity?: (gpu?: string) => Promise<unknown>;
}

function fakeClient(handlers: FakeHandlers = {}): HyperCLI {
  return {
    jobs: {
      list: handlers.list ?? (async () => []),
      get: handlers.get ?? (async () => jobFixture()),
      create: handlers.create ?? (async () => jobFixture()),
      token: handlers.token ?? (async () => 'test-job-token'),
      cancel: handlers.cancel ?? (async () => ({})),
      extend: handlers.extend ?? (async () => jobFixture()),
      logs: handlers.logs ?? (async () => ''),
      exec: handlers.exec ?? (async () => ({ jobId: '', stdout: '', stderr: '', exitCode: 0 })),
    },
    instances: {
      listAvailable: handlers.listAvailable ?? (async () => []),
      capacity: handlers.capacity ?? (async () => ({})),
    },
  } as unknown as HyperCLI;
}

function makeCtx(client: HyperCLI, format: 'table' | 'json'): CommandContext {
  return {
    client: vi.fn(async () => client),
    output: createOutput(format),
    format,
  };
}

describe('hyper jobs', () => {
  it('gpus renders the catalog table with price and availability', async () => {
    const client = fakeClient({
      listAvailable: async () => [
        gpuFixture(),
        gpuFixture({ gpuType: 'h100', gpuName: 'H100', gpuCount: 8, region: 'eu', priceSpot: null, priceOnDemand: null }),
      ],
      capacity: async () => ({ idle: { l40s: { us: 3 } } }),
    });
    const ctx = makeCtx(client, 'table');

    await jobs.run(ctx, ['gpus']);

    const out = stdout();
    expect(out).toContain('GPU_TYPE');
    expect(out).toContain('REGION');
    expect(out).toContain('PRICE/HR');
    expect(out).toContain('AVAILABLE');
    expect(out).toContain('l40s');
    expect(out).toContain('h100 x8');
    expect(out).toContain('$0.80');
    expect(out).toMatch(/l40s\s+us\s+128\s+\$0\.80\s+3/);
    expect(stderr()).toContain('2 GPU configurations');
  });

  it('gpus --json prints the raw catalog records', async () => {
    const client = fakeClient({ listAvailable: async () => [gpuFixture()] });
    const ctx = makeCtx(client, 'json');

    await jobs.run(ctx, ['gpus', '--json']);

    const payload = JSON.parse(stdout());
    expect(payload).toHaveLength(1);
    expect(payload[0].gpuType).toBe('l40s');
    expect(payload[0].priceSpot).toBe(0.8);
  });

  it('create --dry-run prints the resolved payload and calls nothing', async () => {
    const create = vi.fn(async () => jobFixture());
    const client = fakeClient({ create });
    const ctx = makeCtx(client, 'table');

    await jobs.run(ctx, [
      'create', '--image', 'img:1', '--gpu', 'h100', '--count', '2',
      '--env', 'A=B', '--name', 'train', '--dry-run', '--', 'echo', 'hi',
    ]);

    expect(ctx.client).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    const out = stdout();
    expect(out).toContain('"image": "img:1"');
    expect(out).toContain('"command": "echo hi"');
    expect(out).toContain('"gpuType": "h100"');
    expect(out).toContain('"A": "B"');
    expect(out).toContain('"name": "train"');
  });

  it('create submits CreateJobOptions built from flags', async () => {
    const create = vi.fn(async () => jobFixture());
    const client = fakeClient({ create });
    const ctx = makeCtx(client, 'json');

    await jobs.run(ctx, [
      'create', '--image', 'img:1', '--gpu', 'h100', '--count', '2', '--region', 'us',
      '--runtime', '120', '--env', 'A=B', '--name', 'train', '--json', '--', 'python', 'train.py',
    ]);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      image: 'img:1',
      command: 'python train.py',
      gpuType: 'h100',
      gpuCount: 2,
      region: 'us',
      runtime: 120,
      env: { A: 'B' },
      tags: { name: 'train' },
    });
    expect(JSON.parse(stdout()).jobId).toBe(ID_FULL);
  });

  it('create forwards on-demand, port, and load-balancer auth options', async () => {
    const create = vi.fn(async () => jobFixture());
    const ctx = makeCtx(fakeClient({ create }), 'json');

    await jobs.run(ctx, [
      'create', '--image', 'img:1', '--on-demand',
      '--port', 'lb=8000', '--port', '2222/tcp=2222', '--auth', '--json', '--', 'serve',
    ]);

    expect(create).toHaveBeenCalledWith({
      image: 'img:1',
      command: 'serve',
      interruptible: false,
      ports: { lb: 8000, '2222/tcp': 2222 },
      auth: true,
    });
  });

  it('create shell-quotes argv so JSON, spaces, quotes, and empty arguments survive', async () => {
    const create = vi.fn(async () => jobFixture());
    const ctx = makeCtx(fakeClient({ create }), 'json');

    await jobs.run(ctx, [
      'create', '--image', 'img:1', '--json', '--',
      'vllm', 'serve', '--kv-transfer-config',
      '{"kv_connector":"SimpleCPUOffloadConnector","kv_role":"kv_both"}',
      'two words', "it's", '',
    ]);

    expect(create).toHaveBeenCalledWith({
      image: 'img:1',
      command: `vllm serve --kv-transfer-config '{"kv_connector":"SimpleCPUOffloadConnector","kv_role":"kv_both"}' 'two words' 'it'"'"'s' ''`,
    });
  });

  it('create rejects invalid ports and auth without a load balancer before client access', async () => {
    const ctx = makeCtx(fakeClient(), 'table');

    for (const port of ['8000', '=8000', 'lb=', 'lb=0', 'lb=65536', 'lb=nope']) {
      await expect(jobs.run(ctx, [
        'create', '--image', 'img:1', '--port', port, '--', 'serve',
      ])).rejects.toThrow('--port');
    }
    await expect(jobs.run(ctx, [
      'create', '--image', 'img:1', '--auth', '--', 'serve',
    ])).rejects.toThrow('--auth requires --port lb=PORT');
    await expect(jobs.run(ctx, [
      'create', '--image', 'img:1', '--port', '8000/tcp=8000', '--auth', '--', 'serve',
    ])).rejects.toThrow('--auth requires --port lb=PORT');
    expect(ctx.client).not.toHaveBeenCalled();
  });

  it('token prints only the service token for command substitution', async () => {
    const token = vi.fn(async () => 'service-token');
    const ctx = makeCtx(fakeClient({ token }), 'table');

    await jobs.run(ctx, ['token', ID_FULL]);

    expect(token).toHaveBeenCalledWith(ID_FULL);
    expect(stdout()).toBe('service-token\n');
    expect(stderr()).toBe('');
  });

  it('token --json returns a named field and rejects an empty token', async () => {
    const ctx = makeCtx(fakeClient({ token: async () => 'service-token' }), 'json');
    await jobs.run(ctx, ['token', ID_FULL, '--json']);
    expect(JSON.parse(stdout())).toEqual({ token: 'service-token' });

    const emptyCtx = makeCtx(fakeClient({ token: async () => '' }), 'table');
    await expect(jobs.run(emptyCtx, ['token', ID_FULL])).rejects.toThrow('empty service token');
  });

  it('create -f reads the Dockerfile and submits it base64-encoded', async () => {
    const create = vi.fn(async () => jobFixture());
    const ctx = makeCtx(fakeClient({ create }), 'json');
    const df = path.join(os.tmpdir(), `hypercli-dockerfile-test-${process.pid}`);
    fs.writeFileSync(df, 'FROM img:1\nRUN echo built\n');

    try {
      await jobs.run(ctx, [
        'create', '--image', 'img:1', '--gpu', 'h100', '-f', df, '--json', '--', 'serve',
      ]);
    } finally {
      fs.unlinkSync(df);
    }

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      image: 'img:1',
      command: 'serve',
      dockerfile: Buffer.from('FROM img:1\nRUN echo built\n').toString('base64'),
    }));
  });

  it('Dockerfile dry-run encodes locally and empty files fail before client access', async () => {
    const ctx = makeCtx(fakeClient(), 'json');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyper-dockerfile-'));
    const df = path.join(dir, 'Dockerfile');
    try {
      fs.writeFileSync(df, 'FROM scratch\n');
      await jobs.run(ctx, ['create', '--image', 'build', '--dockerfile', df, '--dry-run', '--', 'true']);
      expect(JSON.parse(stdout()).dockerfile).toBe(Buffer.from('FROM scratch\n').toString('base64'));
      fs.writeFileSync(df, '');
      await expect(jobs.run(ctx, ['create', '--image', 'build', '-f', df, '--', 'true']))
        .rejects.toThrow('Dockerfile must not be empty');
      fs.unlinkSync(df);
      await expect(jobs.run(ctx, ['create', '--image', 'build', '-f', df, '--', 'true']))
        .rejects.toThrow('ENOENT');
      expect(ctx.client).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("create without '--' is a UsageError (exit 2) showing an example", async () => {
    const client = fakeClient();
    const ctx = makeCtx(client, 'table');

    const err: unknown = await jobs.run(ctx, ['create', '--image', 'img:1']).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeTruthy();
    expect(exitCodeFor(err)).toBe(2);
    printError(err);
    expect(stderr()).toContain('-- CMD');
    expect(stderr()).toMatch(/example: hyper jobs create/);
    expect(stdout()).toBe('');
    expect(ctx.client).not.toHaveBeenCalled();
  });

  it('logs --tail N prints only the last N lines', async () => {
    const logs = vi.fn(async () => 'line1\nline2\nline3\n');
    const client = fakeClient({ logs });
    const ctx = makeCtx(client, 'table');

    await jobs.run(ctx, ['logs', ID_FULL, '--tail', '2']);

    expect(logs).toHaveBeenCalledWith(ID_FULL);
    expect(stdout()).toBe('line2\nline3\n');
    expect(stdout()).not.toContain('line1');
  });

  it('cancel skips confirmation under --json and proceeds', async () => {
    const cancel = vi.fn(async () => ({}));
    const client = fakeClient({ cancel });
    const ctx = makeCtx(client, 'json');

    await jobs.run(ctx, ['cancel', ID_FULL, '--json']);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(ID_FULL);
    expect(JSON.parse(stdout())).toEqual({ id: ID_FULL, canceled: true });
  });

  it('prefix resolution: ambiguous prefix errors with candidates', async () => {
    const list = vi.fn(async () => [
      jobFixture({ jobId: ID_A }),
      jobFixture({ jobId: ID_B }),
    ]);
    const client = fakeClient({ list });
    const ctx = makeCtx(client, 'table');

    const err: unknown = await jobs.run(ctx, ['get', 'abc']).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeTruthy();
    expect(exitCodeFor(err)).toBe(1);
    printError(err);
    const message = (err as Error).message;
    expect(message).toMatch(/ambiguous id prefix 'abc'/);
    expect(message).toContain(ID_A);
    expect(message).toContain(ID_B);
  });

  it('prefix resolution: unambiguous prefix resolves against the listing', async () => {
    const get = vi.fn(async () => jobFixture({ jobId: ID_A }));
    const client = fakeClient({ list: async () => [jobFixture({ jobId: ID_A })], get });
    const ctx = makeCtx(client, 'table');

    await jobs.run(ctx, ['get', 'abc10']);

    expect(get).toHaveBeenCalledWith(ID_A);
    expect(stdout()).toContain(ID_A);
  });

  it('list renders the table and reports state counts on stderr', async () => {
    const client = fakeClient({
      list: async () => [
        jobFixture({ jobId: ID_A, state: 'running' }),
        jobFixture({ jobId: ID_B, state: 'queued', tags: ['name=train'] }),
      ],
    });
    const ctx = makeCtx(client, 'table');

    await jobs.run(ctx, ['list']);

    const out = stdout();
    expect(out).toContain('ID');
    expect(out).toContain('STATE');
    expect(out).toContain(ID_A);
    expect(out).toContain('l40s x1');
    expect(out).toContain('train');
    expect(stderr()).toContain('2 jobs: running=1 queued=1');
  });

  it('mocks every subcommand with stable, nonduplicated human output', async () => {
    const cases: Array<[string, string[], FakeHandlers?]> = [
      ['gpus', ['gpus'], {
        listAvailable: async () => [gpuFixture()],
        capacity: async () => ({ idle: { l40s: { us: 3 } } }),
      }],
      ['create', [
        'create', '--image', 'img:1', '--gpu', 'b200', '--count', '8',
        '--port', 'lb=8000', '--auth', '--', 'serve',
      ], {
        create: async () => jobFixture({
          dockerImage: 'img:1', gpuType: 'b200', gpuCount: 8, hostname: 'job.example.com',
        }),
      }],
      ['create-dry-run', [
        'create', '--image', 'img:1', '--on-demand', '--port', 'lb=8000', '--auth',
        '--dry-run', '--', 'vllm', 'serve', '--kv-transfer-config', '{"kv_role":"kv_both"}',
      ]],
      ['list', ['list'], { list: async () => [jobFixture({ tags: ['name=train'] })] }],
      ['get', ['get', ID_FULL], {
        get: async () => jobFixture({ hostname: 'job.example.com', pricePerHour: 0 }),
      }],
      ['token', ['token', ID_FULL], { token: async () => 'service-token' }],
      ['logs', ['logs', ID_FULL, '--tail', '1'], { logs: async () => 'line1\nline2\n' }],
      ['cancel', ['cancel', ID_FULL, '--yes']],
      ['extend', ['extend', ID_FULL, '--seconds', '7200'], {
        extend: async () => jobFixture({ runtime: 7200, timeLeft: 7190 }),
      }],
      ['exec', ['exec', ID_FULL, '--', 'nvidia-smi'], {
        exec: async () => ({ jobId: ID_FULL, stdout: 'GPU 0\n', stderr: 'warning\n', exitCode: 0 }),
      }],
      ['exec-silent', ['exec', ID_FULL, '--', 'true'], {
        exec: async () => ({ jobId: ID_FULL, stdout: '', stderr: '', exitCode: 0 }),
      }],
      ['help', ['--help']],
    ];
    const rendered: Record<string, { stdout: string; stderr: string; exitCode: number }> = {};

    for (const [label, argv, handlers = {}] of cases) {
      stdoutChunks = [];
      stderrChunks = [];
      const result = await jobs.run(makeCtx(fakeClient(handlers), 'table'), argv);
      rendered[label] = { stdout: stdout(), stderr: stderr(), exitCode: result ?? 0 };
    }

    expect(rendered.cancel).toEqual({ stdout: `Canceled ${ID_FULL}\n`, stderr: '', exitCode: 0 });
    expect(`${rendered.cancel.stdout}${rendered.cancel.stderr}`.match(/canceled/gi)).toHaveLength(1);
    expect(rendered.create.stderr).toBe('');
    expect(rendered.extend.stderr).toBe('');
    expect(rendered.get.stdout).toContain('$0.00');
    expect(rendered.get.stdout).not.toMatch(/^\s*(name|completed_at|tags)\s*$/m);
    expect(rendered['exec-silent']).toEqual({ stdout: '', stderr: '', exitCode: 0 });
    expect(rendered).toMatchSnapshot();
  });

  it('--help prints help without touching the API', async () => {
    const client = fakeClient();
    const ctx = makeCtx(client, 'table');

    await jobs.run(ctx, ['--help']);

    expect(ctx.client).not.toHaveBeenCalled();
    expect(stdout()).toContain('hyper jobs');
    expect(stdout()).toContain('Create options:');
    expect(stdout()).toContain('--on-demand');
    expect(stdout()).toContain('--port, -p NAME=PORT');
  });

  it('lists exec in group help and in its own --help', async () => {
    const ctx = makeCtx(fakeClient(), 'table');

    await jobs.run(ctx, ['exec', '--help']);

    expect(ctx.client).not.toHaveBeenCalled();
    expect(stdout()).toContain('hyper jobs exec <id> [--timeout SEC] -- CMD...');
  });

  it('suggests exec for a near miss', async () => {
    const ctx = makeCtx(fakeClient(), 'table');

    await expect(jobs.run(ctx, ['exe'])).rejects.toThrow(/did you mean 'exec'/);
  });
});
