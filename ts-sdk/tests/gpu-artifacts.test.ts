import { describe, expect, it } from 'vitest';
import {
  Artifact,
  ARTIFACT_REGISTRY,
  JobLaunchArtifact,
  JobStatusArtifact,
  parseArtifact,
  parseArtifactData,
  VllmRecipeArtifact,
  VllmStatusArtifact,
  type JobDescriptor,
  type JobLaunchArtifactInput,
  type JobStatusArtifactInput,
  type VllmRecipeArtifactInput,
} from '../src/artifacts.js';
import * as root from '../src/index.js';
import * as browser from '../src/browser.js';

const at = '2026-12-11T00:00:00Z';
const descriptor: JobDescriptor = {
  jobId: 'job-1', state: 'running', image: 'vllm/vllm-openai:v0.32.0', gpuType: 'l40s', gpuCount: 1,
  region: 'us', runtimeSeconds: 3600, elapsedSeconds: 60, timeLeftSeconds: 3540, pricePerHour: 1.25,
  interruptible: true, hostname: 'job-1.hypercli.app', createdAt: '2026-12-10T23:58:00Z', startedAt: '2026-12-10T23:59:00Z',
};

const launchInput = (): JobLaunchArtifactInput => ({
  job: descriptor,
  command: 'vllm serve org/example --host 0.0.0.0 --port 8000 --served-model-name example --tensor-parallel-size 1',
  dryRun: true,
});

const recipeInput = (): VllmRecipeArtifactInput => ({
  job: descriptor,
  image: 'vllm/vllm-openai:v0.32.0',
  model: 'org/example',
  servedName: 'example',
  port: 8000,
  gpuType: 'l40s',
  gpuCount: 1,
  region: 'us',
  runtimeSeconds: 3600,
  interruptible: true,
  args: ['--max-model-len', '8192'],
  steps: [
    { type: 'hypercli.job-launch', title: 'Launch the GPU job' },
    { type: 'hypercli.vllm-recipe', title: 'Serve the model with vLLM', description: 'Exact argv', role: 'presentation' },
  ],
});

const statusInput = (): JobStatusArtifactInput => ({
  job: descriptor,
  capturedAt: at,
  metrics: {
    gpus: [{ index: 0, name: 'L40S', utilization: 42, memoryUsed: 1024, memoryTotal: 4096, temperature: 55, powerDraw: 120 }],
    system: { cpuPercent: 12, cpuCores: 4, cpuUnixPercent: 48, memoryUsed: 2048, memoryLimit: 8192 },
    smiRaw: '0, L40S, 55, 42, 17, 4096, 1024, 3072, 120\n',
    history: [{ at, gpus: [{ index: 0, utilization: 42, memoryPercent: 25, powerDraw: 120 }] }],
  },
  vllm: {
    model: 'example', running: 2, waiting: 0, kvCacheUsagePercent: 1.52698,
    promptTokens: 207883661, generationTokens: 940394, successfulRequests: 1531,
  },
  canCancel: true,
  canExtend: true,
  canViewLogs: true,
});

const vllmStatusInput = () => ({
  job: descriptor,
  capturedAt: at,
  vllm: statusInput().vllm!,
  gpuUtilizationPercent: 42,
  gpuMemoryPercent: 25,
  canCancel: true,
  canExtend: true,
  canViewLogs: true,
});

const models = [
  ['hypercli.job-launch', JobLaunchArtifact, launchInput],
  ['hypercli.vllm-recipe', VllmRecipeArtifact, recipeInput],
  ['hypercli.job-status', JobStatusArtifact, statusInput],
  ['hypercli.vllm-status', VllmStatusArtifact, vllmStatusInput],
] as const;

describe('GPU artifact models', () => {
  it.each(models)('constructs, registers, and round-trips %s exactly', (type, Model, input) => {
    const value = input();
    const authored = new Model(value as never);
    const expected = { v: 1, data: { type, ...value } };

    expect(authored.toJSON()).toEqual(expected);
    expect(Object.keys(authored.toJSON().data)).toEqual(['type', ...Object.keys(value)]);
    expect(JSON.parse(JSON.stringify(authored))).toEqual(expected);
    expect(Artifact.fromJSON(expected)).toBeInstanceOf(Model);
    expect(Artifact.fromJSON(expected).toJSON()).toEqual(expected);
    expect(parseArtifact(expected)).toBeInstanceOf(Model);
    expect(parseArtifact(expected)?.toJSON()).toEqual(expected);
    expect(parseArtifactData(expected.data)).toBeInstanceOf(Model);
    expect(ARTIFACT_REGISTRY[type].fromData(value as never)).toBeInstanceOf(Model);
    expect(ARTIFACT_REGISTRY[type].authoring).toBe('direct');
  });

  it.each(models)('has an exact constructor-validated direct example for %s', (type, Model) => {
    const registration = ARTIFACT_REGISTRY[type];
    expect(registration.example).toBeDefined();
    expect(registration.example?.data.type).toBe(type);
    const parsed = Artifact.fromJSON(registration.example);
    expect(parsed).toBeInstanceOf(Model);
    expect(parsed.toJSON()).toEqual(registration.example);
    expect(JSON.stringify(registration.example)).not.toMatch(/jobKey|registryAuth|HF_TOKEN|registry_auth/);
  });

  it('keeps recipe job optional and preserves exact args', () => {
    const { job: _job, ...withoutJob } = recipeInput();
    const recipe = new VllmRecipeArtifact(withoutJob);
    expect(recipe.toJSON().data).not.toHaveProperty('job');
    expect(recipe.toJSON().data.args).toEqual(['--max-model-len', '8192']);
  });

  it('accepts forward-open job state and sparse vLLM observations without zero filling', () => {
    const input = {
      ...statusInput(),
      job: { ...descriptor, state: 'future_backend_state' },
      vllm: { model: 'example', waiting: 0 },
    };
    delete (input as Partial<JobStatusArtifactInput>).metrics;
    const status = new JobStatusArtifact(input);

    expect(status.toJSON().data.job).toHaveProperty('state', 'future_backend_state');
    expect(status.toJSON().data).not.toHaveProperty('metrics');
    expect(status.toJSON().data.vllm).toEqual({ model: 'example', waiting: 0 });
    expect(status.toJSON().data.vllm).not.toHaveProperty('running');
    expect(status.toJSON().data.vllm).not.toHaveProperty('promptTokens');
    expect(status.toJSON().data.vllm).not.toHaveProperty('successfulRequests');
  });

  it('preserves zero-valued native metrics and derives no unspecified latency fields', () => {
    const input = statusInput();
    const metrics = input.metrics;
    if (!metrics) throw new Error('Expected status fixture metrics');
    const status = new JobStatusArtifact({
      ...input,
      metrics: {
        ...metrics,
        gpus: [{ index: 0, name: '', utilization: 0, memoryUsed: 0, memoryTotal: 0, temperature: 0, powerDraw: 0 }],
        history: [{ at, gpus: [{ index: 0, utilization: 0, memoryPercent: 0, powerDraw: 0 }] }],
      },
      vllm: { model: 'example', running: 0, waiting: 0, promptTokens: 0, generationTokens: 0, successfulRequests: 0 },
    });
    expect(status.toJSON().data.metrics?.gpus[0]).toMatchObject({ utilization: 0, memoryUsed: 0, memoryTotal: 0 });
    expect(status.toJSON().data.metrics?.history?.[0].gpus[0].memoryPercent).toBe(0);
    expect(status.toJSON().data.vllm).toMatchObject({ running: 0, promptTokens: 0, successfulRequests: 0 });
    expect(status.toJSON().data.vllm).not.toHaveProperty('latency');
  });

  it.each([JobStatusArtifact, VllmStatusArtifact])('keeps receipt metadata local to typed authoring: %s', Model => {
    const input = { job: descriptor, capturedAt: at, canCancel: true, canExtend: true, canViewLogs: true };
    const vllm = { model: 'example', running: 0, fetchedAt: at };
    expect(new Model({ ...input, vllm }).data.vllm).toEqual({ model: 'example', running: 0 });
    const unexpected = { ...vllm, extra: true };
    expect(() => new Model({ ...input, vllm: unexpected })).toThrow(/unknown fields/);
    const malformed = { ...vllm, fetchedAt: 'not a timestamp' };
    expect(() => new Model({ ...input, vllm: malformed })).toThrow(/timestamp/);

    const raw = { ...input, vllm };
    const envelope = { v: 1, data: { type: Model.dataType, ...raw } };
    expect(() => ARTIFACT_REGISTRY[Model.dataType].fromData(raw)).toThrow(/unknown fields/);
    expect(() => Artifact.fromJSON(envelope)).toThrow(/unknown fields/);
    for (const parsed of [parseArtifact(envelope), parseArtifactData(envelope.data)]) {
      expect(parsed?.constructor).toBe(Artifact);
      expect(parsed?.toJSON()).toEqual(envelope);
    }
  });

  it.each([
    { ...launchInput(), jobKey: 'no' },
    { ...launchInput(), env: { HF_TOKEN: 'no' } },
    { ...launchInput(), registryAuth: { username: 'no', password: 'no' } },
    { ...launchInput(), job: { ...descriptor, jobKey: 'no' } },
    { ...launchInput(), job: { ...descriptor, createdAt: 'yesterday' } },
    { ...launchInput(), command: 'bad\0command' },
  ])('rejects launch credentials, job keys, invalid times, and NUL: %j', input => {
    expect(() => new JobLaunchArtifact(input as never)).toThrow(TypeError);
  });

  it.each([
    { ...recipeInput(), env: { HF_TOKEN: 'no' } },
    { ...recipeInput(), registryAuth: { username: 'no', password: 'no' } },
    { ...recipeInput(), port: 0 },
    { ...recipeInput(), port: 65536 },
    { ...recipeInput(), gpuCount: 0 },
    { ...recipeInput(), runtimeSeconds: 0 },
    { ...recipeInput(), args: ['bad\0arg'] },
    { ...recipeInput(), steps: [] },
    { ...recipeInput(), steps: [{ type: 'step', title: 'Title', token: 'no' }] },
  ])('validates closed recipe inputs: %j', input => {
    expect(() => new VllmRecipeArtifact(input as never)).toThrow(TypeError);
  });

  it.each([
    { ...statusInput(), capturedAt: 'not-a-time' },
    { ...statusInput(), canCancel: 'yes' },
    { ...statusInput(), metrics: { gpus: [], token: 'no' } },
    { ...statusInput(), metrics: { gpus: [{ index: 0 }] } },
    { ...statusInput(), metrics: { gpus: [], history: [{ at: 'invalid', gpus: [] }] } },
    { ...statusInput(), vllm: { model: 'example', running: -1 } },
    { ...statusInput(), vllm: { model: 'example', successfulRequests: 1.5 } },
    { ...statusInput(), vllm: { model: 'example', unexpected: 'rejected' } },
  ])('validates nested status data and action hints: %j', input => {
    expect(() => new JobStatusArtifact(input as never)).toThrow(TypeError);
  });

});

describe('GPU artifact public entries', () => {
  it.each(models)('exports %s models from root and browser', (_type, Model) => {
    expect((root as unknown as Record<string, unknown>)[Model.name]).toBe(Model);
    expect((browser as unknown as Record<string, unknown>)[Model.name]).toBe(Model);
  });

});
