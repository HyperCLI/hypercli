import {
  JobLaunchArtifact,
  JobStatusArtifact,
  VllmRecipeArtifact,
  VllmStatusArtifact,
  type GpuMetricHistorySample,
  type JobDescriptor,
  type JobStatusArtifactInput,
  type JobStatusMetrics,
  type RecipeStep,
  type VllmJobStatus,
  type VllmRecipeArtifactInput,
} from '../artifacts.js';
import type { GPUMetrics, Job, JobMetrics } from '../job-codecs.js';
import type { CreateJobOptions, Jobs } from '../jobs.js';

export const DEFAULT_VLLM_IMAGE = 'vllm/vllm-openai:v0.35.0';
export const NVIDIA_SMI_ARGV = Object.freeze([
  'nvidia-smi',
  '--query-gpu=index,name,temperature.gpu,utilization.gpu,utilization.memory,memory.total,memory.used,memory.free,power.draw',
  '--format=csv,noheader,nounits',
] as const);

export interface GpuJobLaunchOptions {
  readonly command?: string;
  readonly dryRun?: boolean;
}

export type CreateGpuJobOptions = CreateJobOptions;

export interface VllmRecipeOptions {
  readonly image?: string;
  readonly model: string;
  readonly servedName?: string;
  readonly port?: number;
  readonly gpuType?: string;
  readonly gpuCount?: number;
  readonly region?: string;
  readonly runtimeSeconds?: number;
  /** Existing Jobs.create spelling; runtimeSeconds is the artifact wire field. */
  readonly runtime?: number;
  readonly interruptible?: boolean;
  readonly args?: readonly string[];
  readonly steps?: readonly RecipeStep[];
}

export type VllmRecipe = Omit<VllmRecipeArtifactInput, 'job'>;

export interface CreateVllmJobOptions extends
  Omit<CreateJobOptions, 'image' | 'command' | 'gpuType' | 'gpuCount' | 'region' | 'runtime' | 'interruptible'>,
  VllmRecipeOptions {}

function nonblank(value: unknown, fallback: string | undefined, field: string): string {
  const result = value ?? fallback;
  if (typeof result !== 'string' || result.trim().length === 0) throw new TypeError(`${field} must be a nonblank string`);
  return result;
}

function positiveInteger(value: unknown, fallback: number, field: string, maximum?: number): number {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || (result as number) < 1 || (maximum !== undefined && (result as number) > maximum)) {
    throw new TypeError(`${field} must be an integer from 1${maximum === undefined ? '' : ` through ${maximum}`}`);
  }
  return result as number;
}

function defaultVllmSteps(): RecipeStep[] {
  return [
    { type: 'hypercli.job-launch', title: 'Launch the GPU job' },
    { type: 'hypercli.vllm-recipe', title: 'Serve the model with vLLM' },
    { type: 'hypercli.job-status', title: 'Inspect captured job metrics' },
  ];
}

/** Construct credential-free recipe data. Environment and registry auth never enter this value. */
export function vllmRecipe(options: VllmRecipeOptions): VllmRecipe {
  if (!options || typeof options !== 'object') throw new TypeError('vLLM recipe options must be an object');
  const args = options.args ?? [];
  if (!Array.isArray(args) || args.some(argument => typeof argument !== 'string' || argument.includes('\0'))) {
    throw new TypeError('vLLM args must be NUL-free strings');
  }
  const steps = options.steps ?? defaultVllmSteps();
  if (!Array.isArray(steps)) throw new TypeError('vLLM steps must be an array');
  if (options.region !== undefined && typeof options.region !== 'string') throw new TypeError('region must be a string');
  if (options.interruptible !== undefined && typeof options.interruptible !== 'boolean') {
    throw new TypeError('interruptible must be boolean');
  }
  if (options.runtimeSeconds !== undefined && options.runtime !== undefined && options.runtimeSeconds !== options.runtime) {
    throw new TypeError('runtime and runtimeSeconds must match when both are supplied');
  }
  const model = nonblank(options.model, undefined, 'model');
  return {
    image: nonblank(options.image, DEFAULT_VLLM_IMAGE, 'image'),
    model,
    servedName: nonblank(options.servedName, model, 'servedName'),
    port: positiveInteger(options.port, 8000, 'port', 65535),
    gpuType: nonblank(options.gpuType, 'l40s', 'gpuType'),
    gpuCount: positiveInteger(options.gpuCount, 1, 'gpuCount'),
    region: options.region ?? '',
    runtimeSeconds: positiveInteger(options.runtimeSeconds ?? options.runtime, 3600, 'runtimeSeconds'),
    interruptible: options.interruptible ?? true,
    args: [...args],
    steps: steps.map(step => ({ ...step })),
  };
}

/** Exact vLLM argv; no shell is involved in its construction. */
export function vllmArgv(options: VllmRecipeOptions): string[] {
  const recipe = vllmRecipe(options);
  return [
    'vllm', 'serve', recipe.model,
    '--host', '0.0.0.0',
    '--port', String(recipe.port),
    '--served-model-name', recipe.servedName,
    '--tensor-parallel-size', String(recipe.gpuCount),
    ...recipe.args,
  ];
}

function posixQuote(argument: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(argument)) return argument;
  return `'${argument.replace(/'/g, `'"'"'`)}'`;
}

/** Serialize exact argv for Jobs.create's Docker command-string transport. */
export function vllmCommand(options: VllmRecipeOptions): string {
  return vllmArgv(options).map(posixQuote).join(' ');
}

function timestamp(value: unknown, field: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  let milliseconds: number;
  if (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))) {
    const numeric = Number(value);
    milliseconds = Math.abs(numeric) < 100_000_000_000 ? numeric * 1000 : numeric;
  } else if (typeof value === 'string') {
    milliseconds = Date.parse(value);
  } else if (value instanceof Date) {
    milliseconds = value.getTime();
  } else {
    throw new TypeError(`${field} must be a timestamp`);
  }
  if (!Number.isFinite(milliseconds)) throw new TypeError(`${field} must be a valid timestamp`);
  return new Date(milliseconds).toISOString();
}

/** Project a codec Job without jobKey, constraints, tags, tokens, or creation credentials. */
export function jobDescriptor(job: Job): JobDescriptor {
  return {
    jobId: job.jobId,
    state: job.state,
    image: job.dockerImage,
    gpuType: job.gpuType,
    gpuCount: job.gpuCount,
    region: job.region,
    runtimeSeconds: job.runtime,
    elapsedSeconds: job.elapsed,
    timeLeftSeconds: job.timeLeft,
    pricePerHour: job.pricePerHour,
    interruptible: job.interruptible,
    ...(job.hostname !== null ? { hostname: job.hostname } : {}),
    ...(job.createdAt !== null ? { createdAt: timestamp(job.createdAt, 'createdAt') } : {}),
    ...(job.startedAt !== null ? { startedAt: timestamp(job.startedAt, 'startedAt') } : {}),
  };
}

export interface NvidiaSmiRow extends GPUMetrics {
  /** nvidia-smi utilization.memory, distinct from used/total memory percentage. */
  readonly memoryUtilization: number;
  readonly memoryFree: number;
}

function parseCsv(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let closedQuote = false;
  let touched = false;

  const endField = () => {
    row.push(field);
    field = '';
    closedQuote = false;
  };
  const endRow = () => {
    endField();
    if (row.some(value => value.trim().length > 0)) rows.push(row);
    row = [];
    touched = false;
  };

  for (let index = 0; index < raw.length; index++) {
    const character = raw[index];
    touched = true;
    if (quoted) {
      if (character === '"') {
        if (raw[index + 1] === '"') {
          field += '"';
          index++;
        } else {
          quoted = false;
          closedQuote = true;
        }
      } else field += character;
      continue;
    }
    if (closedQuote) {
      if (character === ',') endField();
      else if (character === '\n') endRow();
      else if (character === '\r') {
        if (raw[index + 1] === '\n') index++;
        endRow();
      } else throw new TypeError('nvidia-smi CSV has content after a closing quote');
      continue;
    }
    if (character === '"') {
      if (field.trim().length !== 0) throw new TypeError('nvidia-smi CSV has an unexpected quote');
      field = '';
      quoted = true;
    } else if (character === ',') endField();
    else if (character === '\n') endRow();
    else if (character === '\r') {
      if (raw[index + 1] === '\n') index++;
      endRow();
    } else field += character;
  }
  if (quoted) throw new TypeError('nvidia-smi CSV has an unterminated quote');
  if (touched) endRow();
  return rows;
}

function smiNumber(value: string | undefined, field: string): number {
  if (value === undefined || value.trim().length === 0) throw new TypeError(`nvidia-smi ${field} is missing`);
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed)) throw new TypeError(`nvidia-smi ${field} is not finite`);
  return parsed;
}

/** Raw nvidia-smi CSV plus parsed rows from the exact query above. */
export class NvidiaSmi {
  readonly raw: string;
  readonly rows: readonly NvidiaSmiRow[];

  constructor(raw: string) {
    if (typeof raw !== 'string') throw new TypeError('nvidia-smi raw output must be a string');
    this.raw = raw;
    this.rows = Object.freeze(parseCsv(raw).map(columns => {
      if (columns.length !== 9) throw new TypeError('nvidia-smi CSV rows must contain exactly 9 fields');
      const name = columns[1].trim();
      if (!name) throw new TypeError('nvidia-smi GPU name must be nonblank');
      const index = smiNumber(columns[0], 'index');
      if (!Number.isInteger(index) || index < 0) throw new TypeError('nvidia-smi index must be a nonnegative integer');
      return Object.freeze({
        index,
        name,
        temperature: smiNumber(columns[2], 'temperature'),
        utilization: smiNumber(columns[3], 'utilization'),
        memoryUtilization: smiNumber(columns[4], 'memory utilization'),
        memoryTotal: smiNumber(columns[5], 'memory total'),
        memoryUsed: smiNumber(columns[6], 'memory used'),
        memoryFree: smiNumber(columns[7], 'memory free'),
        powerDraw: smiNumber(columns[8], 'power draw'),
      });
    }));
    Object.freeze(this);
  }
}

export interface GpuMetricSample {
  readonly at: string;
  readonly gpus: readonly GPUMetrics[];
}

export interface NvtopGraphPoint {
  readonly at: string;
  readonly utilization: number;
  /** Used memory / total memory; omitted when total memory was not observed. */
  readonly memoryPercent?: number;
  readonly powerDraw: number;
}

export interface NvtopGraphSeries {
  readonly index: number;
  readonly name: string;
  /** Sparse observed points: missing GPUs and intervals are never interpolated. */
  readonly points: readonly NvtopGraphPoint[];
}

export interface NvtopGraph {
  readonly gpus: readonly NvtopGraphSeries[];
}

function sortedSamples(samples: readonly GpuMetricSample[]): readonly GpuMetricSample[] {
  if (!Array.isArray(samples)) throw new TypeError('GPU samples must be an array');
  return samples.map((sample, order) => {
    const at = Date.parse(sample.at);
    if (!Number.isFinite(at)) throw new TypeError('GPU sample at must be an RFC 3339 timestamp');
    if (!Array.isArray(sample.gpus)) throw new TypeError('GPU sample gpus must be an array');
    return { sample, at, order };
  }).sort((left, right) => left.at - right.at || left.order - right.order).map(({ sample }) => sample);
}

function graphPoint(at: string, gpu: GPUMetrics): NvtopGraphPoint {
  for (const [field, value] of Object.entries({
    utilization: gpu.utilization, memoryUsed: gpu.memoryUsed, memoryTotal: gpu.memoryTotal, powerDraw: gpu.powerDraw,
  })) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`GPU ${field} must be finite`);
  }
  if (!Number.isInteger(gpu.index) || gpu.index < 0) throw new TypeError('GPU index must be a nonnegative integer');
  return {
    at,
    utilization: gpu.utilization,
    ...(gpu.memoryTotal > 0 ? { memoryPercent: gpu.memoryUsed / gpu.memoryTotal * 100 } : {}),
    powerDraw: gpu.powerDraw,
  };
}

/** Build sparse, time-ordered per-GPU series suitable for nvtop-style charts. */
export function buildNvtopGraph(samples: readonly GpuMetricSample[]): NvtopGraph {
  const series = new Map<number, { index: number; name: string; points: NvtopGraphPoint[] }>();
  for (const sample of sortedSamples(samples)) {
    for (const gpu of sample.gpus) {
      const point = graphPoint(sample.at, gpu);
      const current = series.get(gpu.index) ?? { index: gpu.index, name: gpu.name, points: [] };
      current.name = gpu.name;
      current.points.push(point);
      series.set(gpu.index, current);
    }
  }
  return {
    gpus: [...series.values()].sort((left, right) => left.index - right.index).map(gpu => ({
      index: gpu.index,
      name: gpu.name,
      points: gpu.points.map(point => ({ ...point })),
    })),
  };
}

/** Artifact history retains only rows with an honestly derivable used-memory percentage. */
export function gpuMetricHistory(samples: readonly GpuMetricSample[]): GpuMetricHistorySample[] {
  return sortedSamples(samples).map(sample => ({
    at: sample.at,
    gpus: sample.gpus.flatMap(gpu => {
      const point = graphPoint(sample.at, gpu);
      return point.memoryPercent === undefined ? [] : [{
        index: gpu.index,
        utilization: point.utilization,
        memoryPercent: point.memoryPercent,
        powerDraw: point.powerDraw,
      }];
    }),
  }));
}

export interface GpuStatusArtifactOptions {
  readonly capturedAt?: string;
  readonly metrics?: JobMetrics;
  readonly nvidiaSmi?: NvidiaSmi;
  readonly history?: readonly GpuMetricSample[];
}

const TERMINAL_STATES = new Set(['succeeded', 'failed', 'terminated', 'canceled', 'cancelled', 'completed']);

/** Small operational facade over Jobs; all transport remains in the supplied Jobs instance. */
export class GpuJob {
  public job: Job;
  private readonly launchCommand?: string;
  private readonly launchDryRun: boolean;

  constructor(
    public readonly jobs: Jobs,
    job: Job,
    options: GpuJobLaunchOptions = {},
  ) {
    this.job = job;
    this.launchCommand = options.command;
    this.launchDryRun = options.dryRun ?? false;
  }

  get jobId(): string { return this.job.jobId; }
  get descriptor(): JobDescriptor { return jobDescriptor(this.job); }

  async refresh(): Promise<this> {
    this.job = await this.jobs.get(this.jobId);
    return this;
  }

  async metrics(): Promise<JobMetrics> {
    return await this.jobs.metrics(this.jobId);
  }

  async logs(): Promise<string> {
    return await this.jobs.logs(this.jobId);
  }

  metricsStream(options: { interval?: number } = {}): AsyncGenerator<JobMetrics> {
    return this.jobs.metricsStream(this.jobId, options);
  }

  async nvidiaSmi(timeout = 30): Promise<NvidiaSmi> {
    const result = await this.jobs.exec(this.jobId, [...NVIDIA_SMI_ARGV], timeout);
    if (result.exitCode !== 0) throw new Error(`nvidia-smi exited ${result.exitCode}: ${result.stderr.trim()}`);
    return new NvidiaSmi(result.stdout);
  }

  async extend(runtimeSeconds: number): Promise<this> {
    this.job = await this.jobs.extend(this.jobId, runtimeSeconds);
    return this;
  }

  async cancel(): Promise<unknown> {
    return await this.jobs.cancel(this.jobId);
  }

  launchArtifact(command = this.launchCommand, dryRun = this.launchDryRun): JobLaunchArtifact {
    if (command === undefined) throw new Error('launch command is unknown for an existing job; supply it explicitly');
    return new JobLaunchArtifact({ job: this.descriptor, command, dryRun });
  }

  protected statusData(options: GpuStatusArtifactOptions): Omit<JobStatusArtifactInput, 'vllm'> {
    const history = options.history === undefined ? undefined : gpuMetricHistory(options.history);
    const latestSample = options.history === undefined || options.history.length === 0
      ? undefined
      : sortedSamples(options.history)[options.history.length - 1];
    const smiMetrics = options.nvidiaSmi?.rows.map(({
      index, name, utilization, memoryUsed, memoryTotal, temperature, powerDraw,
    }) => ({ index, name, utilization, memoryUsed, memoryTotal, temperature, powerDraw }));
    let metrics: JobStatusMetrics | undefined;
    if (options.metrics !== undefined || options.nvidiaSmi !== undefined || history !== undefined) {
      metrics = {
        gpus: options.metrics?.gpus ?? smiMetrics ?? latestSample?.gpus ?? [],
        ...(options.metrics?.system ? { system: options.metrics.system } : {}),
        ...(options.nvidiaSmi !== undefined ? { smiRaw: options.nvidiaSmi.raw } : {}),
        ...(history !== undefined ? { history } : {}),
      };
    }
    const state = this.job.state.toLowerCase();
    const terminal = TERMINAL_STATES.has(state);
    const dryRun = state === 'dry_run';
    return {
      job: this.descriptor,
      capturedAt: options.capturedAt ?? new Date().toISOString(),
      ...(metrics !== undefined ? { metrics } : {}),
      canCancel: !terminal && !dryRun,
      canExtend: state === 'running',
      canViewLogs: !dryRun,
    };
  }

  /** Pure constructor from already observed data; call refresh/metrics/nvidiaSmi separately to capture it. */
  statusArtifact(options: GpuStatusArtifactOptions = {}): JobStatusArtifact {
    return new JobStatusArtifact(this.statusData(options));
  }
}

export type VllmStats = VllmJobStatus;

export interface VllmStatusArtifactOptions extends GpuStatusArtifactOptions {
  readonly vllm?: VllmJobStatus & { readonly fetchedAt?: string };
}

function artifactVllmStatus(
  { fetchedAt: _fetchedAt, ...status }: NonNullable<VllmStatusArtifactOptions['vllm']>,
): VllmJobStatus {
  return status;
}

interface PrometheusSample {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

function prometheusLabels(input: string): Record<string, string> | null {
  const labels: Record<string, string> = {};
  let index = 0;
  while (index < input.length) {
    while (/\s/.test(input[index] ?? '')) index++;
    const name = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(input.slice(index))?.[0];
    if (!name) return null;
    index += name.length;
    while (/\s/.test(input[index] ?? '')) index++;
    if (input[index] !== '=') return null;
    index++;
    while (/\s/.test(input[index] ?? '')) index++;
    if (input[index] !== '"') return null;
    index++;
    let value = '';
    let closed = false;
    while (index < input.length) {
      const character = input[index++];
      if (character === '"') {
        closed = true;
        break;
      }
      if (character === '\\') {
        const escaped = input[index++];
        if (escaped === 'n') value += '\n';
        else if (escaped === '\\' || escaped === '"') value += escaped;
        else return null;
      } else value += character;
    }
    if (!closed || Object.hasOwn(labels, name)) return null;
    labels[name] = value;
    while (/\s/.test(input[index] ?? '')) index++;
    if (index === input.length) break;
    if (input[index] !== ',') return null;
    index++;
  }
  return labels;
}

function prometheusSample(line: string): PrometheusSample | null {
  const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+([^\s]+)(?:\s+[+-]?\d+(?:\.\d+)?)?$/.exec(line.trim());
  if (!match) return null;
  const value = Number(match[3]);
  if (!Number.isFinite(value)) return null;
  const labels = prometheusLabels(match[2] ?? '');
  return labels === null ? null : { name: match[1], labels, value };
}

function oneMetric(samples: readonly PrometheusSample[], name: string): number | undefined {
  const matching = samples.filter(sample => sample.name === name);
  if (matching.length === 0) return undefined;
  if (matching.some(sample => sample.value !== matching[0].value)) {
    throw new Error(`${name} has multiple different values for the selected model`);
  }
  return matching[0].value;
}

/** Parse only exact vLLM metrics for model_name, preserving absence rather than manufacturing zero. */
export function parseVllmMetrics(raw: string, model: string): VllmStats {
  if (typeof raw !== 'string') throw new TypeError('raw vLLM metrics must be a string');
  const selectedModel = nonblank(model, undefined, 'model');
  const samples = raw.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#')).map(prometheusSample)
    .filter((sample): sample is PrometheusSample => sample !== null)
    .filter(sample => sample.labels.model_name === selectedModel);
  const running = oneMetric(samples, 'vllm:num_requests_running');
  const waiting = oneMetric(samples, 'vllm:num_requests_waiting');
  const kvCacheUsage = oneMetric(samples, 'vllm:kv_cache_usage_perc');
  const promptTokens = oneMetric(samples, 'vllm:prompt_tokens_total');
  const generationTokens = oneMetric(samples, 'vllm:generation_tokens_total');
  const requests = samples.filter(sample => sample.name === 'vllm:request_success_total');
  return {
    model: selectedModel,
    ...(running !== undefined ? { running } : {}),
    ...(waiting !== undefined ? { waiting } : {}),
    ...(kvCacheUsage !== undefined ? { kvCacheUsagePercent: kvCacheUsage * 100 } : {}),
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(generationTokens !== undefined ? { generationTokens } : {}),
    ...(requests.length > 0 ? { successfulRequests: requests.reduce((total, sample) => total + sample.value, 0) } : {}),
  };
}

const VLLM_METRICS_SCRIPT = "import sys, urllib.request; sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=10).read().decode('utf-8'))";

export class VllmJob extends GpuJob {
  readonly recipe: VllmRecipe;

  constructor(jobs: Jobs, job: Job, recipe: VllmRecipeOptions, options: { dryRun?: boolean } = {}) {
    const constructed = vllmRecipe(recipe);
    super(jobs, job, { command: vllmCommand(constructed), dryRun: options.dryRun });
    this.recipe = constructed;
  }

  static recipe(options: VllmRecipeOptions): VllmRecipe {
    return vllmRecipe(options);
  }

  async rawMetrics(timeout = 30): Promise<string> {
    const endpoint = `http://127.0.0.1:${this.recipe.port}/metrics`;
    const result = await this.jobs.exec(this.jobId, ['python3', '-c', VLLM_METRICS_SCRIPT, endpoint], timeout);
    if (result.exitCode !== 0) throw new Error(`vLLM metrics exec exited ${result.exitCode}: ${result.stderr.trim()}`);
    return result.stdout;
  }

  parseStats(raw: string): VllmStats {
    return parseVllmMetrics(raw, this.recipe.servedName);
  }

  async stats(): Promise<VllmStats & { readonly fetchedAt: string }> {
    const raw = await this.rawMetrics();
    const fetchedAt = new Date().toISOString();
    return { ...this.parseStats(raw), fetchedAt };
  }

  recipeArtifact(): VllmRecipeArtifact {
    return new VllmRecipeArtifact({ job: this.descriptor, ...this.recipe });
  }

  override statusArtifact(options: VllmStatusArtifactOptions = {}): JobStatusArtifact {
    return new JobStatusArtifact({
      ...this.statusData(options),
      ...(options.vllm !== undefined ? { vllm: artifactVllmStatus(options.vllm) } : {}),
    });
  }

  /** Focused scheduler/usage artifact; the detailed JobStatusArtifact remains available separately. */
  vllmStatusArtifact(options: VllmStatusArtifactOptions = {}): VllmStatusArtifact {
    const status = this.statusData(options);
    const gpus = options.metrics?.gpus ?? options.nvidiaSmi?.rows;
    const gpuUtilizationPercent = gpus !== undefined && gpus.length > 0
      ? gpus.reduce((total, gpu) => total + gpu.utilization, 0) / gpus.length
      : undefined;
    const memoryObserved = gpus?.filter(gpu => gpu.memoryTotal > 0);
    const gpuMemoryPercent = memoryObserved !== undefined && memoryObserved.length > 0
      ? memoryObserved.reduce((total, gpu) => total + gpu.memoryUsed / gpu.memoryTotal * 100, 0) / memoryObserved.length
      : undefined;
    return new VllmStatusArtifact({
      job: status.job,
      capturedAt: status.capturedAt,
      vllm: artifactVllmStatus(options.vllm ?? { model: this.recipe.servedName }),
      ...(gpuUtilizationPercent !== undefined ? { gpuUtilizationPercent } : {}),
      ...(gpuMemoryPercent !== undefined ? { gpuMemoryPercent } : {}),
      canCancel: status.canCancel,
      canExtend: status.canExtend,
      canViewLogs: status.canViewLogs,
    });
  }
}
