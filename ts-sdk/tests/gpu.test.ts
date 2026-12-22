import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HTTPClient } from '../src/http.js';
import type { Job, JobMetrics } from '../src/job-codecs.js';
import {
  buildNvtopGraph,
  DEFAULT_VLLM_IMAGE,
  GpuJob,
  gpuMetricHistory,
  Jobs,
  jobDescriptor,
  NvidiaSmi,
  NVIDIA_SMI_ARGV,
  parseVllmMetrics,
  VllmJob,
  vllmArgv,
  vllmCommand,
  vllmRecipe,
} from '../src/jobs.js';
import * as root from '../src/index.js';

const fixture = readFileSync(new URL('./fixtures/vllm-metrics.txt', import.meta.url), 'utf8');
const at = '2026-12-11T00:00:00Z';

function fakeJob(overrides: Partial<Job> = {}): Job {
  return {
    jobId: 'job-1',
    state: 'running',
    gpuType: 'l40s',
    gpuCount: 1,
    region: 'us',
    constraints: null,
    interruptible: true,
    pricePerHour: 1.25,
    pricePerSecond: 1.25 / 3600,
    dockerImage: 'vllm/vllm-openai:v0.32.0',
    runtime: 3600,
    elapsed: 60,
    timeLeft: 3540,
    hostname: 'job-1.hypercli.app',
    coldBoot: false,
    createdAt: Date.parse('2026-12-10T23:58:00Z') / 1000,
    startedAt: Date.parse('2026-12-10T23:59:00Z') / 1000,
    completedAt: null,
    tags: ['private=tag'],
    ...overrides,
  };
}

function gpuMetric(index = 0) {
  return {
    index,
    name: `L40S ${index}`,
    utilization: 40 + index,
    memoryUsed: 1024,
    memoryTotal: 4096,
    temperature: 55,
    powerDraw: 120,
  };
}

describe('GpuJob', () => {
  afterEach(() => vi.restoreAllMocks());

  it('wraps an existing Jobs instance and delegates refresh, logs, and native metrics', async () => {
    const jobs = new Jobs({} as HTTPClient);
    const updated = fakeJob({ state: 'future_backend_state', elapsed: 61 });
    const get = vi.spyOn(jobs, 'get').mockResolvedValue(updated);
    const snapshot: JobMetrics = { gpus: [gpuMetric()], system: null };
    const metrics = vi.spyOn(jobs, 'metrics').mockResolvedValue(snapshot);
    const logs = vi.spyOn(jobs, 'logs').mockResolvedValue('literal logs');
    async function* oneSnapshot() { yield snapshot; }
    const metricsStream = vi.spyOn(jobs, 'metricsStream').mockReturnValue(oneSnapshot());
    const cancel = vi.spyOn(jobs, 'cancel');
    const extend = vi.spyOn(jobs, 'extend');
    const wrapped = jobs.gpu(fakeJob(), { command: 'echo exact', dryRun: false });

    expect(wrapped).toBeInstanceOf(GpuJob);
    expect(wrapped.jobs).toBe(jobs);
    expect(typeof wrapped.cancel).toBe('function');
    expect(typeof wrapped.extend).toBe('function');
    expect(cancel).not.toHaveBeenCalled();
    expect(extend).not.toHaveBeenCalled();
    expect(await wrapped.metrics()).toBe(snapshot);
    expect(metrics).toHaveBeenCalledWith('job-1');
    expect(await wrapped.logs()).toBe('literal logs');
    expect(logs).toHaveBeenCalledWith('job-1');
    expect(await wrapped.metricsStream({ interval: 9 }).next()).toEqual({ done: false, value: snapshot });
    expect(metricsStream).toHaveBeenCalledWith('job-1', { interval: 9 });
    expect(await wrapped.refresh()).toBe(wrapped);
    expect(wrapped.job).toBe(updated);
    expect(get).toHaveBeenCalledWith('job-1');
  });

  it('uses exact nvidia-smi argv and preserves raw CSV alongside parsed rows', async () => {
    const raw = '0, "NVIDIA L40S, rev ""A""", 55, 42, 17, 46068, 1024, 45044, 120.5\r\n';
    const post = vi.fn().mockResolvedValue({ job_id: 'job-1', stdout: raw, stderr: '', exit_code: 0 });
    const jobs = new Jobs({ post, timeout: 30000 } as unknown as HTTPClient);

    const result = await jobs.gpu(fakeJob()).nvidiaSmi(9);

    expect(post).toHaveBeenCalledWith('/api/jobs/job-1/exec', {
      command: [...NVIDIA_SMI_ARGV],
      timeout: 9,
    }, { timeout: 30000 });
    expect(NVIDIA_SMI_ARGV).toEqual([
      'nvidia-smi',
      '--query-gpu=index,name,temperature.gpu,utilization.gpu,utilization.memory,memory.total,memory.used,memory.free,power.draw',
      '--format=csv,noheader,nounits',
    ]);
    expect(result).toBeInstanceOf(NvidiaSmi);
    expect(result.raw).toBe(raw);
    expect(result.rows).toEqual([{
      index: 0,
      name: 'NVIDIA L40S, rev "A"',
      temperature: 55,
      utilization: 42,
      memoryUtilization: 17,
      memoryTotal: 46068,
      memoryUsed: 1024,
      memoryFree: 45044,
      powerDraw: 120.5,
    }]);
  });

  it('rejects malformed SMI values instead of converting missing fields to zero', () => {
    expect(() => new NvidiaSmi('0, L40S, 55, , 17, 4096, 1024, 3072, 120\n')).toThrow('utilization is missing');
    expect(() => new NvidiaSmi('0, L40S, 55, 42, 17, 4096, 1024, 3072\n')).toThrow('exactly 9 fields');
    expect(() => new NvidiaSmi('0, "unterminated, 55, 42, 17, 4096, 1024, 3072, 120\n')).toThrow('unterminated quote');
  });

  it('projects descriptors with RFC 3339 timestamps and without authority or creation fields', () => {
    const descriptor = jobDescriptor(fakeJob());
    expect(descriptor).toEqual({
      jobId: 'job-1', state: 'running', image: 'vllm/vllm-openai:v0.32.0', gpuType: 'l40s', gpuCount: 1,
      region: 'us', runtimeSeconds: 3600, elapsedSeconds: 60, timeLeftSeconds: 3540, pricePerHour: 1.25,
      interruptible: true, hostname: 'job-1.hypercli.app', createdAt: '2026-12-10T23:58:00.000Z',
      startedAt: '2026-12-10T23:59:00.000Z',
    });
    expect(JSON.stringify(descriptor)).not.toContain('jobKey');
    expect(JSON.stringify(descriptor)).not.toContain('private=tag');
    expect(JSON.stringify(descriptor)).not.toContain('constraints');
  });

  it('builds launch and status artifacts from current data without implicit network calls', () => {
    const http = { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() };
    const jobs = new Jobs(http as unknown as HTTPClient);
    const wrapped = jobs.gpu(fakeJob(), { command: 'echo exact', dryRun: true });
    const smi = new NvidiaSmi('0, L40S, 55, 42, 17, 4096, 1024, 3072, 120\n');
    const metrics: JobMetrics = { gpus: [gpuMetric()], system: null };

    const launch = wrapped.launchArtifact();
    const status = wrapped.statusArtifact({
      capturedAt: at,
      metrics,
      nvidiaSmi: smi,
      history: [{ at, gpus: metrics.gpus }],
    });

    expect(launch.toJSON().data).toMatchObject({ command: 'echo exact', dryRun: true, job: { jobId: 'job-1' } });
    expect(status.toJSON().data).toMatchObject({
      capturedAt: at,
      metrics: { gpus: metrics.gpus, smiRaw: smi.raw, history: [{ at, gpus: [{ memoryPercent: 25 }] }] },
      canCancel: true,
      canExtend: true,
      canViewLogs: true,
    });
    expect(status.toJSON().data.metrics).not.toHaveProperty('system');
    expect(http.get).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();
    expect(http.patch).not.toHaveBeenCalled();
    expect(http.delete).not.toHaveBeenCalled();
  });

  it('builds an SMI-only status artifact with closed GPU metric rows and separate raw CSV', () => {
    const jobs = new Jobs({} as HTTPClient);
    const smi = new NvidiaSmi('0, L40S, 55, 42, 17, 4096, 1024, 3072, 120\n');
    const status = jobs.gpu(fakeJob()).statusArtifact({ capturedAt: at, nvidiaSmi: smi });

    expect(status.data.metrics?.gpus).toEqual([{
      index: 0,
      name: 'L40S',
      utilization: 42,
      memoryUsed: 1024,
      memoryTotal: 4096,
      temperature: 55,
      powerDraw: 120,
    }]);
    expect(status.data.metrics?.gpus[0]).not.toHaveProperty('memoryUtilization');
    expect(status.data.metrics?.gpus[0]).not.toHaveProperty('memoryFree');
    expect(status.data.metrics?.smiRaw).toBe(smi.raw);
  });

  it('keeps action hints presentational and forward-open for unknown states', () => {
    const jobs = new Jobs({} as HTTPClient);
    const future = jobs.gpu(fakeJob({ state: 'future_backend_state' })).statusArtifact({ capturedAt: at });
    expect(future.toJSON().data).toMatchObject({ canCancel: true, canExtend: false, canViewLogs: true });
    const terminal = jobs.gpu(fakeJob({ state: 'terminated' })).statusArtifact({ capturedAt: at });
    expect(terminal.toJSON().data).toMatchObject({ canCancel: false, canExtend: false });
    const dryRun = jobs.gpu(fakeJob({ state: 'dry_run' })).statusArtifact({ capturedAt: at });
    expect(dryRun.toJSON().data).toMatchObject({ canCancel: false, canExtend: false, canViewLogs: false });
  });

  it('creates general GPU jobs through create and retains the exact launch command', async () => {
    const post = vi.fn().mockResolvedValue({
      job_id: 'dry-run', state: 'dry_run', docker_image: 'ubuntu', gpu_type: 'l40s',
      gpu_count: 1, region: 'us', runtime: 60, interruptible: false, price_per_hour: 1,
    });
    const jobs = new Jobs({ post } as unknown as HTTPClient);

    const wrapped = await jobs.createGpu({ image: 'ubuntu', command: 'echo two words', runtime: 60, interruptible: false, dryRun: true });

    expect(post).toHaveBeenCalledTimes(1);
    expect(wrapped.launchArtifact().toJSON().data).toMatchObject({
      job: { jobId: 'dry-run', state: 'dry_run', image: 'ubuntu', runtimeSeconds: 60 },
      command: 'echo two words', dryRun: true,
    });

    const imageDefault = await jobs.createGpu({ image: 'ubuntu', dryRun: true });
    expect(imageDefault.launchArtifact().toJSON().data).toHaveProperty('command', '');
  });
});

describe('vLLM jobs and exact metrics', () => {
  afterEach(() => vi.restoreAllMocks());

  it('constructs exact argv and POSIX-safe command text without shell execution', () => {
    const options = {
      image: 'registry.example/vllm:test', model: 'org/model;$(touch /tmp/nope)', servedName: 'served name',
      port: 9000, gpuType: 'h200', gpuCount: 2, region: 'br', runtimeSeconds: 7200, interruptible: false,
      args: ['--note', "a'b", '--empty', ''],
    };

    expect(vllmArgv(options)).toEqual([
      'vllm', 'serve', 'org/model;$(touch /tmp/nope)',
      '--host', '0.0.0.0', '--port', '9000', '--served-model-name', 'served name',
      '--tensor-parallel-size', '2', '--note', "a'b", '--empty', '',
    ]);
    expect(vllmCommand(options)).toBe(
      `vllm serve 'org/model;$(touch /tmp/nope)' --host 0.0.0.0 --port 9000 ` +
      `--served-model-name 'served name' --tensor-parallel-size 2 --note 'a'"'"'b' --empty ''`,
    );
    expect(vllmRecipe(options)).toMatchObject({
      image: 'registry.example/vllm:test', model: options.model, servedName: 'served name', port: 9000,
      gpuType: 'h200', gpuCount: 2, region: 'br', runtimeSeconds: 7200, interruptible: false,
    });
    expect(vllmRecipe({ model: 'org/default' })).toMatchObject({
      image: DEFAULT_VLLM_IMAGE, servedName: 'org/default', port: 8000, gpuType: 'l40s', gpuCount: 1,
      region: '', runtimeSeconds: 3600, interruptible: true,
    });
    expect(vllmRecipe({ model: 'org/default', runtime: 60 }).runtimeSeconds).toBe(60);
    expect(() => vllmRecipe({ model: 'org/default', runtime: 60, runtimeSeconds: 61 })).toThrow('must match');
  });

  it('forwards server-side dryRun through create without exec, refresh, or artifact credentials', async () => {
    const post = vi.fn().mockResolvedValue({
      job_id: 'dry-run', state: 'dry_run', docker_image: 'registry.example/vllm:test',
      gpu_type: 'h200', gpu_count: 2, region: 'br', runtime: 7200, interruptible: false, price_per_hour: 2,
    });
    const get = vi.fn();
    const jobs = new Jobs({ post, get, timeout: 30000 } as unknown as HTTPClient);
    const options = {
      image: 'registry.example/vllm:test', model: 'org/model;$(touch /tmp/nope)', servedName: 'served name',
      port: 9000, gpuType: 'h200' as const, gpuCount: 2, region: 'br', runtimeSeconds: 7200, interruptible: false,
      args: ['--note', "a'b", '--empty', ''], dryRun: true,
      env: { HF_TOKEN: 'synthetic-environment-secret' },
      registryAuth: { username: 'synthetic-user', password: 'synthetic-registry-secret' },
      ports: { lb: 9000 },
    };

    const wrapped = await jobs.createVllm(options);

    expect(post).toHaveBeenCalledTimes(1);
    const [path, payload] = post.mock.calls[0];
    expect(path).toBe('/api/jobs');
    expect(payload).toMatchObject({
      docker_image: options.image, gpu_type: 'h200', gpu_count: 2, region: 'br', runtime: 7200,
      interruptible: false, dry_run: true, env_vars: options.env, registry_auth: options.registryAuth, ports: options.ports,
    });
    expect(Buffer.from(payload.command, 'base64').toString('utf8')).toBe(vllmCommand(options));
    expect(get).not.toHaveBeenCalled();
    expect(post.mock.calls.map(([url]) => url)).not.toContain('/api/jobs/dry-run/exec');
    expect(wrapped).toBeInstanceOf(VllmJob);
    expect(wrapped.launchArtifact().toJSON().data).toMatchObject({ dryRun: true, command: vllmCommand(options) });
    for (const artifact of [wrapped.recipeArtifact(), wrapped.launchArtifact(), wrapped.statusArtifact({ capturedAt: at })]) {
      const serialized = JSON.stringify(artifact);
      expect(serialized).not.toContain('synthetic-environment-secret');
      expect(serialized).not.toContain('synthetic-registry-secret');
      expect(serialized).not.toContain('dry-run-secret');
      expect(serialized).not.toContain('HF_TOKEN');
      expect(serialized).not.toContain('registryAuth');
    }
  });

  it('performs no network for dry-run wrapping, recipes, and artifact constructors', () => {
    const http = { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() };
    const jobs = new Jobs(http as unknown as HTTPClient);
    const wrapped = jobs.vllm(fakeJob({ state: 'dry_run' }), { model: 'org/model', servedName: 'glm-53' }, { dryRun: true });

    expect(wrapped.recipeArtifact().toJSON().data).toMatchObject({ model: 'org/model', servedName: 'glm-53' });
    expect(wrapped.launchArtifact().toJSON().data).toHaveProperty('dryRun', true);
    expect(wrapped.statusArtifact({ capturedAt: at }).toJSON().data).toMatchObject({ canCancel: false, canViewLogs: false });
    for (const method of Object.values(http)) expect(method).not.toHaveBeenCalled();
  });

  it('uses python3 urllib via exact exec argv against the configured loopback port', async () => {
    const post = vi.fn().mockResolvedValue({ job_id: 'job-1', stdout: fixture, stderr: '', exit_code: 0 });
    const jobs = new Jobs({ post, timeout: 20000 } as unknown as HTTPClient);
    const wrapped = jobs.vllm(fakeJob(), { model: 'zai-org/GLM-5.3', servedName: 'glm-53', port: 8123 });

    await expect(wrapped.rawMetrics(17)).resolves.toBe(fixture);

    expect(post).toHaveBeenCalledWith('/api/jobs/job-1/exec', {
      command: [
        'python3', '-c',
        "import sys, urllib.request; sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=10).read().decode('utf-8'))",
        'http://127.0.0.1:8123/metrics',
      ],
      timeout: 17,
    }, { timeout: 27000 });
  });

  it('parses the actual capture, converts KV fraction to percent, and sums finished reasons', () => {
    const stats = parseVllmMetrics(fixture, 'glm-53');
    expect(stats.model).toBe('glm-53');
    expect(stats.running).toBe(2);
    expect(stats.waiting).toBe(0);
    expect(stats.kvCacheUsagePercent).toBeCloseTo(1.52698, 5);
    expect(stats.promptTokens).toBe(207883661);
    expect(stats.generationTokens).toBe(940394);
    expect(stats.successfulRequests).toBe(1531);
    expect(stats).not.toHaveProperty('latency');
    expect(stats).not.toHaveProperty('timeToFirstToken');
  });

  it('does not confuse _created or other metrics and leaves absent values absent', () => {
    const raw = [
      'vllm:num_requests_running{engine="0",model_name="glm-53"} 0',
      'vllm:num_requests_running_created{engine="0",model_name="glm-53"} 99',
      'vllm:prompt_tokens_by_source_total{engine="0",model_name="glm-53",source="local_compute"} 50',
      'vllm:request_success_total{engine="0",finished_reason="stop",model_name="other"} 500',
    ].join('\n');
    expect(parseVllmMetrics(raw, 'glm-53')).toEqual({ model: 'glm-53', running: 0 });
  });

  it('dates the stats receipt while keeping both artifact captures independent', async () => {
    const jobs = new Jobs({} as HTTPClient);
    const wrapped = jobs.vllm(fakeJob(), { model: 'zai-org/GLM-5.3', servedName: 'glm-53' });
    const receipt = '2026-12-10T23:59:00.123Z';
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(at));
      const rawMetrics = vi.spyOn(wrapped, 'rawMetrics').mockImplementation(async () => {
        vi.setSystemTime(new Date(receipt));
        return fixture;
      });
      const stats = await wrapped.stats();
      const parsed = wrapped.parseStats(fixture);
      expect(parsed).not.toHaveProperty('fetchedAt');
      expect(stats).toEqual({ ...parsed, fetchedAt: receipt });
      const options = { capturedAt: at, vllm: stats };
      const input = {
        ...options, job: wrapped.descriptor, canCancel: true, canExtend: true, canViewLogs: true,
      };
      for (const artifact of [
        wrapped.statusArtifact(options), wrapped.vllmStatusArtifact(options),
        new root.JobStatusArtifact(input), new root.VllmStatusArtifact(input),
      ]) {
        expect(artifact.data.capturedAt).toBe(at);
        expect(artifact.data.vllm).toEqual(parsed);
        expect(artifact.toJSON().data.vllm).toEqual(parsed);
        expect(root.Artifact.fromJSON(artifact.toJSON()).toJSON()).toEqual(artifact.toJSON());
      }
      expect(stats.fetchedAt).toBe(receipt);
      expect(rawMetrics).toHaveBeenCalledTimes(1);
      rawMetrics.mockResolvedValueOnce('no matching samples');
      await expect(wrapped.stats()).resolves.toEqual({ model: 'glm-53', fetchedAt: receipt });
      rawMetrics.mockRejectedValueOnce(new Error('exec failed'));
      await expect(wrapped.stats()).rejects.toThrow('exec failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('builds focused vLLM status with observed mean GPU utilization and no zero-filled absence', () => {
    const jobs = new Jobs({} as HTTPClient);
    const wrapped = jobs.vllm(fakeJob(), { model: 'zai-org/GLM-5.3', servedName: 'glm-53' });
    const focused = wrapped.vllmStatusArtifact({
      capturedAt: at,
      metrics: { gpus: [gpuMetric(0), { ...gpuMetric(1), utilization: 80 }], system: null },
      vllm: { model: 'glm-53', running: 0, waiting: 0, promptTokens: 120, generationTokens: 30 },
    });
    expect(focused.data).toMatchObject({
      gpuUtilizationPercent: 60,
      gpuMemoryPercent: 25,
      vllm: { running: 0, waiting: 0, promptTokens: 120, generationTokens: 30 },
      canCancel: true,
      canExtend: true,
    });
    expect(focused.data).not.toHaveProperty('metrics');

    const absent = wrapped.vllmStatusArtifact({ capturedAt: at });
    expect(absent.data.vllm).toEqual({ model: 'glm-53' });
    expect(absent.data).not.toHaveProperty('gpuUtilizationPercent');
    expect(absent.data).not.toHaveProperty('gpuMemoryPercent');
  });
});

describe('nvtop-style graph samples', () => {
  it('sorts observed samples, groups by GPU, and never interpolates missing data', () => {
    const later = '2026-12-11T00:00:10Z';
    const latest = '2026-12-11T00:00:20Z';
    const graph = buildNvtopGraph([
      { at: later, gpus: [gpuMetric(0), { ...gpuMetric(1), name: 'H200', utilization: 70 }] },
      { at: at, gpus: [{ ...gpuMetric(0), memoryTotal: 0, utilization: 10 }] },
      { at: latest, gpus: [{ ...gpuMetric(1), name: 'H200', utilization: 80 }] },
    ]);

    expect(graph.gpus.map(gpu => gpu.index)).toEqual([0, 1]);
    expect(graph.gpus[0].points).toEqual([
      { at, utilization: 10, powerDraw: 120 },
      { at: later, utilization: 40, memoryPercent: 25, powerDraw: 120 },
    ]);
    expect(graph.gpus[1].points).toEqual([
      { at: later, utilization: 70, memoryPercent: 25, powerDraw: 120 },
      { at: latest, utilization: 80, memoryPercent: 25, powerDraw: 120 },
    ]);
    expect(graph.gpus[1].points.some(point => point.at === at)).toBe(false);
    expect(gpuMetricHistory([{ at: at, gpus: [{ ...gpuMetric(0), memoryTotal: 0 }] }])).toEqual([{ at, gpus: [] }]);
    expect(buildNvtopGraph([])).toEqual({ gpus: [] });
  });
});

describe('public GPU exports', () => {
  it('exports the native wrappers and helpers from the root entry', () => {
    expect(root.GpuJob).toBe(GpuJob);
    expect(root.VllmJob).toBe(VllmJob);
    expect(root.NvidiaSmi).toBe(NvidiaSmi);
    expect(root.parseVllmMetrics).toBe(parseVllmMetrics);
    expect(root.buildNvtopGraph).toBe(buildNvtopGraph);
    expect(root.vllmRecipe).toBe(vllmRecipe);
  });
});
