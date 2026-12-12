import type { Jobs } from '../jobs.js';

const VLLM_METRICS_SCRIPT = "import sys, urllib.request; sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=10).read().decode('utf-8'))";

export async function fetchRawVllmMetrics(jobs: Jobs, jobId: string, port: number, timeout: number): Promise<string> {
  const endpoint = `http://127.0.0.1:${port}/metrics`;
  const result = await jobs.exec(jobId, ['python3', '-c', VLLM_METRICS_SCRIPT, endpoint], timeout);
  if (result.exitCode !== 0) throw new Error(`vLLM metrics exec exited ${result.exitCode}: ${result.stderr.trim()}`);
  return result.stdout;
}
