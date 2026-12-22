import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { HyperCLI } from '../src/client.js';
import type { Job } from '../src/jobs.js';
import { BaseJob } from '../src/job/base.js';
import { ComfyUIJob } from '../src/job/comfyui.js';
import { GradioJob } from '../src/job/gradio.js';

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const token = vi.fn(async (_id: string) => 'job-token');
  const client = { apiKey: 'account', jobs: { token } } as unknown as HyperCLI;
  const job = { jobId: 'id', hostname: 'worker.test', state: 'running' } as Job;
  const seen: [string, string | null][] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    seen.push([url, new Headers(init.headers).get('authorization')]);
    return Response.json({});
  });
  return { client, job, token, seen };
}

it('omits platform credentials from generic health', async () => {
  const { client, job, seen, token } = setup();
  expect(await new BaseJob(client, job).checkHealth()).toBe(true);
  expect(seen).toEqual([['http://worker.test/', null]]);
  expect(token).not.toHaveBeenCalled();
});

it.each(['https', 'HTTPS', 'HtTpS', 'http', 'HtTp'])('download credentials follow the %s scheme', async scheme => {
  const { client, job, seen, token } = setup();
  const worker = new ComfyUIJob(client, job, undefined, true, true);
  const origin = `${scheme}://worker.test`;
  vi.spyOn(worker, 'baseUrl', 'get').mockReturnValue(origin);
  const outputDir = mkdtempSync(join(tmpdir(), 'comfy-download-'));
  try {
    await worker.downloadOutput('fixture.png', { outputDir });
    const secure = scheme.toLowerCase() === 'https';
    expect(seen).toEqual([
      [`${origin}/view?filename=fixture.png&type=output`, secure ? 'Bearer job-token' : null],
    ]);
    expect(token).toHaveBeenCalledTimes(secure ? 1 : 0);
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
});

it.each([ComfyUIJob, GradioJob])('$name limits bearer credentials to authenticated LB requests', async Wrapper => {
  const { client, job, seen, token } = setup();
  const worker = new Wrapper(client, job);
  async function check(url: string, bearer: string | null = null) {
    expect(await worker.checkHealth()).toBe(true);
    expect(seen.pop()).toEqual([url + Wrapper.HEALTH_ENDPOINT, bearer]);
    if (worker instanceof ComfyUIJob) {
      await worker.getObjectInfo(true);
      expect(seen.pop()).toEqual([url + '/object_info', bearer]);
    }
  }
  const direct = `http://worker.test:${worker instanceof ComfyUIJob ? 8188 : 7860}`;
  await check(direct);
  worker.useAuth = true;
  await check(direct);
  worker.useAuth = false;
  worker.useLb = true;
  await check('https://worker.test');
  expect(token).not.toHaveBeenCalled();
  worker.useAuth = true;
  expect(() => worker.authHeaders).toThrow('Job token not loaded');
  expect(token).not.toHaveBeenCalled();
  if (worker instanceof ComfyUIJob) {
    await worker.getObjectInfo(true);
    expect(seen.pop()).toEqual(['https://worker.test/object_info', 'Bearer job-token']);
  } else {
    await worker.jobToken();
  }
  await check('https://worker.test', 'Bearer job-token');
  worker.useLb = false;
  await check(direct);
  expect(token).toHaveBeenCalledExactlyOnceWith('id');
});

it('does not reuse manager credentials when a later request uses the direct port', async () => {
  const { client, job, token } = setup();
  const worker = new ComfyUIJob(client, job, undefined, true, true);
  const seen: [string, string | null][] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    seen.push([url, new Headers(init.headers).get('authorization')]);
    worker.useLb = false;
    return Response.json({});
  });
  expect(await worker.installNode('fixture')).toBe(true);
  expect(seen).toEqual([
    ['https://worker.test/manager/queue/install', 'Bearer job-token'],
    ['http://worker.test:8188/manager/queue/start', null],
  ]);
  expect(token).toHaveBeenCalledExactlyOnceWith('id');
});
