/**
 * Jobs API - GPU job management
 */
import type { HTTPClient } from './http.js';
import WebSocket from 'ws';
import {
  openSocket,
  openWithFallback,
  productWsBase,
  requestJobTicket,
  socketTarget,
  type JobTicket,
  type JobTicketPurpose,
  type LegacyFallback,
  type SocketTarget,
} from './job-admission.js';
import {
  jobFromDict,
  jobListPageFromDict,
  jobMetricsFromDict,
  lifecycleEventFromDict,
  normalizeTags,
  type Job,
  type JobLifecycleEvent,
  type JobListPage,
  type JobMetrics,
} from './job-codecs.js';
export { TERMINAL_JOB_STATES } from './job-codecs.js';
import { GpuJob, VllmJob, vllmCommand, vllmRecipe } from './job/gpu.js';
import { fetchVllmTotals, type VllmTotals } from './job/vllm-totals.js';
export type { VllmTotals } from './job/vllm-totals.js';
import type {
  CreateVllmJobOptions,
  GpuJobLaunchOptions,
  VllmRecipeOptions,
} from './job/gpu.js';

export {
  buildNvtopGraph,
  DEFAULT_VLLM_IMAGE,
  GpuJob,
  gpuMetricHistory,
  jobDescriptor,
  NvidiaSmi,
  NVIDIA_SMI_ARGV,
  parseVllmMetrics,
  VllmJob,
  vllmArgv,
  vllmCommand,
  vllmRecipe,
} from './job/gpu.js';
export type {
  CreateGpuJobOptions,
  CreateVllmJobOptions,
  GpuJobLaunchOptions,
  GpuMetricSample,
  GpuStatusArtifactOptions,
  NvidiaSmiRow,
  NvtopGraph,
  NvtopGraphPoint,
  NvtopGraphSeries,
  VllmRecipe,
  VllmRecipeOptions,
  VllmStats,
  VllmStatusArtifactOptions,
} from './job/gpu.js';

function execArgv(command: unknown): string[] {
  if (!Array.isArray(command) || command.length === 0 || command.some((argument) => typeof argument !== 'string')) {
    throw new Error('exec command must be an argv list');
  }
  if (command[0].length === 0) {
    throw new Error('exec command executable must be nonempty');
  }
  if (command.some((argument) => argument.includes('\0'))) {
    throw new Error('exec command arguments must not contain NUL');
  }
  const encodedBytes = command.reduce(
    (total, argument) => total + new TextEncoder().encode(argument).byteLength,
    0,
  );
  if (encodedBytes > 65_536) {
    throw new Error('exec command exceeds 65536 UTF-8 bytes');
  }
  return [...command];
}

export type {
  GPUMetrics,
  Job,
  JobLifecycleEvent,
  JobListPage,
  JobMetrics,
  SystemMetrics,
} from './job-codecs.js';

export interface ExecResult {
  jobId: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ShellSessionOptions {
  /** Shell executable (default: '/bin/bash'). */
  shell?: string;
  /** Callback for stdout/stderr output data. */
  onOutput?: (data: string) => void;
  /** Callback when the shell closes (receives a reason string). */
  onClose?: (reason: string) => void;
}

/**
 * Ergonomic job shell session: wraps the raw shell WebSocket with a read loop,
 * output/close callbacks, send(), and resize(). Use Jobs.shellSession() to
 * connect; shellConnect() remains available when the raw WebSocket is needed.
 */
export class ShellSession {
  private closedFlag = false;

  constructor(
    private readonly ws: WebSocket,
    private readonly onOutput?: (data: string) => void,
    private readonly onClose?: (reason: string) => void,
  ) {
    ws.on('message', (data: WebSocket.RawData) => {
      if (this.closedFlag) return;
      const text = typeof data === 'string' ? data : Buffer.from(data as Buffer).toString('utf8');
      this.onOutput?.(text);
    });
    ws.on('close', (code: number, reason: Buffer) => {
      if (this.closedFlag) return;
      const reasonText = reason?.toString();
      this.closedFlag = true;
      this.onClose?.(reasonText || `code ${code}`);
    });
    ws.on('error', (error: Error) => {
      if (this.closedFlag) return;
      this.closedFlag = true;
      this.onClose?.(String(error?.message || error));
    });
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  /** Send stdin data to the shell. */
  send(data: string): void {
    if (this.closedFlag) return;
    this.ws.send(data);
  }

  /** Send terminal resize (xterm control sequence). */
  resize(cols: number, rows: number): void {
    if (this.closedFlag) return;
    this.ws.send(`\x1b[8;${rows};${cols}t`);
  }

  /** Close the shell session. */
  close(): void {
    this.closedFlag = true;
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

export interface CreateJobOptions {
  image: string;
  command?: string;
  gpuType?: string;
  gpuCount?: number;
  region?: string;
  constraints?: Record<string, string>;
  runtime?: number;
  interruptible?: boolean;
  env?: Record<string, string>;
  ports?: Record<string, number>;
  auth?: boolean;
  registryAuth?: {
    username: string;
    password: string;
  };
  tags?: Record<string, string> | string[];
  dockerfile?: string;
  dryRun?: boolean;
}

export interface ListJobsOptions {
  state?: string;
  tags?: Record<string, string> | string[];
  page?: number;
  pageSize?: number;
}

function execResultFromDict(data: any): ExecResult {
  return {
    jobId: data.job_id || '',
    stdout: data.stdout || '',
    stderr: data.stderr || '',
    exitCode: data.exit_code ?? -1,
  };
}

export class Jobs {
  constructor(private http: HTTPClient) {}

  /** Wrap an existing job without performing I/O. */
  gpu(job: Job, options: GpuJobLaunchOptions = {}): GpuJob {
    return new GpuJob(this, job, options);
  }

  /** Wrap an existing job as vLLM without performing I/O. */
  vllm(job: Job, recipe: VllmRecipeOptions, options: { dryRun?: boolean } = {}): VllmJob {
    return new VllmJob(this, job, recipe, options);
  }

  /** Create through the native Jobs transport and retain launch data for artifacts. */
  async createGpu(options: CreateJobOptions): Promise<GpuJob> {
    const job = await this.create(options);
    return new GpuJob(this, job, { command: options.command ?? '', dryRun: options.dryRun });
  }

  /** Build a shell-safe vLLM command, then use the native create/dryRun path. */
  async createVllm(options: CreateVllmJobOptions): Promise<VllmJob> {
    const recipe = vllmRecipe(options);
    const job = await this.create({
      image: recipe.image,
      command: vllmCommand(recipe),
      gpuType: recipe.gpuType,
      gpuCount: recipe.gpuCount,
      ...(recipe.region ? { region: recipe.region } : {}),
      constraints: options.constraints,
      runtime: recipe.runtimeSeconds,
      interruptible: recipe.interruptible,
      env: options.env,
      ports: options.ports,
      auth: options.auth,
      registryAuth: options.registryAuth,
      tags: options.tags,
      dockerfile: options.dockerfile,
      dryRun: options.dryRun,
    });
    return new VllmJob(this, job, recipe, { dryRun: options.dryRun });
  }

  private buildListParams(options: ListJobsOptions = {}): Record<string, string | number | string[]> {
    const params: Record<string, string | number | string[]> = {};
    if (options.state) {
      params.state = options.state;
    }
    const normalizedTags = normalizeTags(options.tags);
    if (normalizedTags && normalizedTags.length > 0) {
      params.tag = normalizedTags;
    }
    if (options.page !== undefined) {
      params.page = options.page;
    }
    if (options.pageSize !== undefined) {
      params.page_size = options.pageSize;
    }
    return params;
  }

  /**
   * List all jobs
   */
  async list(state?: string, tags?: Record<string, string> | string[]): Promise<Job[]>;
  async list(options?: ListJobsOptions): Promise<Job[]>;
  async list(stateOrOptions?: string | ListJobsOptions, tags?: Record<string, string> | string[]): Promise<Job[]> {
    let options: ListJobsOptions;
    if (typeof stateOrOptions === 'string') {
      options = { state: stateOrOptions, tags };
    } else if (stateOrOptions) {
      options = stateOrOptions;
    } else {
      options = tags ? { tags } : {};
    }
    return (await this.listPage(options)).jobs;
  }

  async listPage(options: ListJobsOptions = {}): Promise<JobListPage> {
    const data = await this.http.get('/api/jobs', this.buildListParams(options));
    if (typeof data === 'object' && data && Array.isArray(data.jobs)) {
      return jobListPageFromDict(data);
    }
    const jobs = (data || []).map(jobFromDict);
    return {
      jobs,
      totalCount: jobs.length,
      page: options.page ?? 1,
      pageSize: options.pageSize ?? (jobs.length || 50),
    };
  }

  /**
   * Get job details
   */
  async get(jobId: string): Promise<Job> {
    const data = await this.http.get(`/api/jobs/${jobId}`);
    return jobFromDict(data);
  }

  /**
   * Create a new job
   */
  async create(options: CreateJobOptions): Promise<Job> {
    const {
      image,
      command,
      gpuType = 'l40s',
      gpuCount = 1,
      region,
      constraints,
      runtime,
      interruptible = true,
      env,
      ports,
      auth,
      registryAuth,
      tags,
      dockerfile,
      dryRun = false,
    } = options;

    const payload: any = {
      docker_image: image,
      gpu_type: gpuType,
      gpu_count: gpuCount,
      interruptible,
      command: command ? Buffer.from(command).toString('base64') : '',
    };

    if (region) payload.region = region;
    if (constraints) payload.constraints = constraints;
    if (runtime) payload.runtime = runtime;
    if (env) payload.env_vars = env;
    if (ports) payload.ports = ports;
    if (auth) payload.auth = auth;
    if (registryAuth) payload.registry_auth = registryAuth;
    const normalizedTags = normalizeTags(tags);
    if (normalizedTags) payload.tags = normalizedTags;
    if (dockerfile) payload.dockerfile = dockerfile;
    if (dryRun) payload.dry_run = true;

    const data = await this.http.post('/api/jobs', payload);
    return jobFromDict(data);
  }

  /**
   * Cancel a job
   */
  async cancel(jobId: string): Promise<any> {
    return await this.http.delete(`/api/jobs/${jobId}`);
  }

  /**
   * Extend job runtime
   */
  async extend(jobId: string, runtime: number): Promise<Job> {
    const data = await this.http.patch(`/api/jobs/${jobId}`, { runtime });
    return jobFromDict(data);
  }

  /**
   * Get job logs
   */
  async logs(jobId: string): Promise<string> {
    const data = await this.http.get(`/api/jobs/${jobId}/logs`);
    return data.logs || '';
  }

  /**
   * Get job GPU metrics
   */
  async metrics(jobId: string): Promise<JobMetrics> {
    const stream = this.metricsStream(jobId, { interval: 60 });
    const result = await stream.next();
    await stream.return(undefined).catch(() => undefined);
    if (result.done) throw new Error('metrics stream closed before first snapshot');
    return result.value;
  }

  async *metricsStream(
    jobId: string,
    options: { interval?: number } = {},
  ): AsyncGenerator<JobMetrics> {
    const interval = options.interval ?? 5;
    const metricsPath = (id: string) => `/orchestra/ws/metrics/jobs/${encodeURIComponent(id)}`;
    const withInterval = (dial: SocketTarget): SocketTarget => {
      const url = new URL(dial.url);
      url.searchParams.set('interval', String(interval));
      return { ...dial, url: url.toString() };
    };
    const target = await socketTarget(jobId, 'metrics', {
      issuer: this,
      wsBase: productWsBase(this.http),
      ticketPath: metricsPath(jobId),
      legacyPath: metricsPath,
    });
    const ws = await this.openJobSocket(
      target,
      { jobId, purpose: 'metrics', legacyPath: metricsPath },
      withInterval,
    );

    const queue: JobMetrics[] = [];
    let done = false;
    let pending: ((value: IteratorResult<JobMetrics>) => void) | null = null;
    let rejectPending: ((error: Error) => void) | null = null;
    let failed: Error | null = null;

    ws.on('message', (data: Buffer) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed?.event === 'metrics_error') {
          throw new Error(String(parsed.detail || 'metrics stream failed'));
        }
        if (parsed?.event !== 'metrics_snapshot') return;
        const metrics = jobMetricsFromDict(parsed.data || {});
        if (pending) {
          pending({ done: false, value: metrics });
          pending = null;
          rejectPending = null;
        } else {
          queue.push(metrics);
        }
      } catch (error) {
        failed = error instanceof Error ? error : new Error('invalid metrics frame');
        done = true;
        if (rejectPending) {
          rejectPending(failed);
          pending = null;
          rejectPending = null;
        }
      }
    });
    ws.on('close', () => {
      done = true;
      if (pending) {
        pending({ done: true, value: undefined });
        pending = null;
        rejectPending = null;
      }
    });
    ws.on('error', (error: Error) => {
      failed = error;
      done = true;
      if (rejectPending) {
        rejectPending(error);
        pending = null;
        rejectPending = null;
      }
    });

    try {
      while (!done || queue.length > 0) {
        if (failed) throw failed;
        const metrics = queue.shift();
        if (metrics) {
          yield metrics;
          continue;
        }
        const result = await new Promise<IteratorResult<JobMetrics>>((resolve, reject) => {
          pending = resolve;
          rejectPending = reject;
        });
        if (result.done) break;
        yield result.value;
      }
    } finally {
      ws.close();
    }
  }

  /**
   * Get job auth token
   */
  async token(jobId: string): Promise<string> {
    const data = await this.http.get(`/api/jobs/${jobId}/token`);
    return data.token || '';
  }

  /**
   * Mint a short-lived admission ticket for one job client socket. `purpose`
   * is `logs`, `lifecycle`, `metrics` or `shell`; a shell ticket names the
   * shell to run. Present it to Director as
   * `Sec-WebSocket-Protocol: job-ticket, <ticket>` on `wsUrl`. The streaming
   * helpers do this per dial themselves.
   */
  async ticket(jobId: string, purpose: JobTicketPurpose, shell?: string): Promise<JobTicket> {
    return requestJobTicket(this.http, jobId, purpose, shell);
  }

  /**
   * Open a job socket and wait for `open`. A ticketed dial refused at the
   * handshake is retried once with the legacy job_key, so a Director that
   * predates tickets (or lacks its keys) still admits while it issues keys.
   */
  private async openJobSocket(
    target: SocketTarget,
    fallback: Omit<LegacyFallback, 'issuer' | 'wsBase'>,
    prepare: (dial: SocketTarget) => SocketTarget = (dial) => dial,
  ): Promise<WebSocket> {
    return openWithFallback(
      (dial) => new Promise<WebSocket>((resolve, reject) => {
        const ws = openSocket(WebSocket, prepare(dial));
        const onError = (error: Error) => reject(error);
        ws.once('error', onError);
        ws.once('open', () => {
          ws.off('error', onError);
          resolve(ws);
        });
      }),
      target,
      { ...fallback, issuer: this, wsBase: productWsBase(this.http) },
    );
  }

  /** Fetch one model's cumulative counters from the running job's vLLM server. */
  vllmTotals(jobId: string, model: string, port = 8000, timeout = 30): Promise<VllmTotals> {
    return fetchVllmTotals(this, jobId, model, port, timeout);
  }

  /**
   * Execute a command non-interactively on a running job container.
   */
  async exec(jobId: string, command: string[], timeout: number = 30): Promise<ExecResult> {
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300) {
      throw new Error('timeout must be an integer from 1 through 300');
    }
    const data = await this.http.post(`/api/jobs/${jobId}/exec`, {
      command: execArgv(command),
      timeout,
    });
    return execResultFromDict(data);
  }

  /**
   * Connect to a job shell and return an ergonomic ShellSession wrapper with
   * output/close callbacks, a read loop, and resize support. Use shellConnect()
   * when the raw WebSocket is needed instead.
   */
  async shellSession(jobId: string, options: ShellSessionOptions = {}): Promise<ShellSession> {
    const ws = await this.shellConnect(jobId, options.shell ?? '/bin/bash');
    return new ShellSession(ws, options.onOutput, options.onClose);
  }

  /**
   * Connect to a job shell via director WebSocket proxy.
   */
  async shellConnect(jobId: string, shell: string = '/bin/bash'): Promise<WebSocket> {
    // Admission mints a ticket naming the shell for this dial; a deployment
    // without tickets, or one that refuses the ticket, is dialed with the
    // job's job_key as before.
    const legacyPath = (jobKey: string) =>
      `/orchestra/ws/shell/${jobId}?token=${encodeURIComponent(jobKey)}&shell=${encodeURIComponent(shell)}`;
    const target = await socketTarget(jobId, 'shell', {
      issuer: this,
      wsBase: productWsBase(this.http),
      shell,
      ticketPath: `/orchestra/ws/shell/${jobId}`,
      legacyPath,
    });
    return this.openJobSocket(target, { jobId, purpose: 'shell', legacyPath });
  }

  /**
   * Stream job-scoped lifecycle events. Treat events as wakeups; call get()
   * when an authoritative job snapshot is required.
   */
  async *lifecycleStream(jobId: string): AsyncGenerator<JobLifecycleEvent> {
    const lifecyclePath = (id: string) => `/orchestra/ws/lifecycle/${encodeURIComponent(id)}`;
    const target = await socketTarget(jobId, 'lifecycle', {
      issuer: this,
      wsBase: productWsBase(this.http),
      ticketPath: lifecyclePath(jobId),
      legacyPath: lifecyclePath,
    });
    const ws = await this.openJobSocket(target, { jobId, purpose: 'lifecycle', legacyPath: lifecyclePath });

    const queue: JobLifecycleEvent[] = [];
    let done = false;
    let pending: ((value: IteratorResult<JobLifecycleEvent>) => void) | null = null;
    let rejectPending: ((error: Error) => void) | null = null;
    let failed: Error | null = null;

    ws.on('message', (data: Buffer) => {
      try {
        const parsed = JSON.parse(data.toString());
        const event = lifecycleEventFromDict(parsed);
        if (pending) {
          pending({ done: false, value: event });
          pending = null;
          rejectPending = null;
        } else {
          queue.push(event);
        }
      } catch {
        // Ignore malformed frames.
      }
    });
    ws.on('close', () => {
      done = true;
      if (pending) {
        pending({ done: true, value: undefined });
        pending = null;
        rejectPending = null;
      }
    });
    ws.on('error', (error: Error) => {
      failed = error;
      done = true;
      if (rejectPending) {
        rejectPending(error);
        pending = null;
        rejectPending = null;
      }
    });

    try {
      while (!done || queue.length > 0) {
        if (failed) throw failed;
        const event = queue.shift();
        if (event) {
          yield event;
          continue;
        }
        const result = await new Promise<IteratorResult<JobLifecycleEvent>>((resolve, reject) => {
          pending = resolve;
          rejectPending = reject;
        });
        if (result.done) break;
        yield result.value;
      }
    } finally {
      ws.close();
    }
  }
}

// Utility functions for finding jobs

/**
 * Check if string looks like a UUID (job ID)
 */
export function isUuid(s: string): boolean {
  return s.includes('-') && s.length > 30;
}

/**
 * Find job by UUID via direct API call
 */
export async function findById(jobs: Jobs, jobId: string): Promise<Job | null> {
  try {
    return await jobs.get(jobId);
  } catch {
    return null;
  }
}

/**
 * Find job by hostname (exact or prefix match)
 */
export function findByHostname(jobList: Job[], hostname: string): Job | null {
  for (const job of jobList) {
    if (job.hostname && (job.hostname === hostname || job.hostname.startsWith(hostname))) {
      return job;
    }
  }
  return null;
}

/**
 * Find job by IP address (extracted from hostname)
 */
export async function findByIp(jobList: Job[], ip: string): Promise<Job | null> {
  const dns = await import('dns').then(m => m.promises);

  for (const job of jobList) {
    if (!job.hostname) continue;

    try {
      const addresses = await dns.resolve4(job.hostname);
      if (addresses.includes(ip)) {
        return job;
      }
    } catch {
      continue;
    }
  }

  return null;
}

/**
 * Find a job by UUID, hostname, or IP address
 */
export async function findJob(
  jobs: Jobs,
  identifier: string,
  state?: string
): Promise<Job | null> {
  // Try UUID first (direct API call)
  if (isUuid(identifier)) {
    return await findById(jobs, identifier);
  }

  // Get job list for hostname/IP search
  const jobList = await jobs.list(state);

  // Try hostname match
  const byHostname = findByHostname(jobList, identifier);
  if (byHostname) {
    return byHostname;
  }

  // Try IP match (slower, requires DNS lookup)
  return await findByIp(jobList, identifier);
}
