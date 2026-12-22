import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HTTPClient, requestWithRetry } from '../src/http.js';

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hypercli-http-trace-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function traceLines(path: string): Array<Record<string, any>> {
  return readFileSync(path, 'utf-8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

it.each([false, true])('appends redacted JSONL traces (singleTransmission=%s)', async (singleTransmission) => {
  const dir = scratch();
  const traceFile = join(dir, 'logs/http.jsonl');
  vi.stubEnv('HYPER_HTTP_TRACE_FILE', traceFile);
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-1' },
  }));
  vi.stubGlobal('fetch', fetchMock);

  const http = new HTTPClient('https://api.test.hypercli.dev/agents', 'hyper_api_fixture', 1000);
  await http.post('/deployments/de-1/env', {
    api_key: 'super', registryAuth: 'docker', launch_config: { nested_token: 'x', image: 'nginx' },
  }, { singleTransmission });

  const lines = traceLines(traceFile);
  expect(lines).toHaveLength(1);
  const event = lines[0];
  expect(event.method).toBe('POST');
  expect(event.url).toBe('https://api.test.hypercli.dev/agents/deployments/de-1/env');
  expect(event.operation).toBe('/deployments/de-1/env');
  expect(event.outcome).toBe('success');
  expect(event.error).toBeNull();
  expect(event.duration_ms).toBeGreaterThanOrEqual(0);
  expect(typeof event.timestamp_unix_ms).toBe('number');
  expect(typeof event.pid).toBe('number');
  // Secrets are recursively redacted; bearer credentials never appear.
  expect(event.request.api_key).toBe('<redacted>');
  expect(event.request.registryAuth).toBe('<redacted>');
  expect(event.request.launch_config.nested_token).toBe('<redacted>');
  expect(event.request.launch_config.image).toBe('nginx');
  expect(event.response.status).toBe(200);
  expect(event.response.headers).toEqual({ 'content-type': 'application/json', 'x-request-id': 'req-1' });
  expect(event.response.body).toBe('<omitted: may contain secrets>');
  expect(JSON.stringify(event)).not.toContain('hyper_api_fixture');
  if (process.platform !== 'win32') {
    expect(statSync(traceFile).mode & 0o777).toBe(0o600);
  }
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('records one line per logical request, not per retry attempt', async () => {
  const dir = scratch();
  const traceFile = join(dir, 'trace.jsonl');
  vi.stubEnv('HYPER_HTTP_TRACE_FILE', traceFile);
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('busy', { status: 503 }))
    .mockResolvedValueOnce(new Response('busy', { status: 503 }))
    .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 })));

  const http = new HTTPClient('https://api.test.hypercli.dev', 'hyper_api_fixture', 1000);
  await http.get('/status', undefined, { retries: 3, retryStatuses: [503] });

  const lines = traceLines(traceFile);
  expect(lines).toHaveLength(1);
  expect(lines[0].outcome).toBe('success');
  expect(lines[0].response.status).toBe(200);
  expect(lines[0].request).toBeNull();
});

it('classifies http_error, decode_error and transport_error outcomes', async () => {
  const dir = scratch();
  const traceFile = join(dir, 'trace.jsonl');
  vi.stubEnv('HYPER_HTTP_TRACE_FILE', traceFile);

  const http = new HTTPClient('https://api.test.hypercli.dev', 'hyper_api_fixture', 1000);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('nope', { status: 404 })));
  await expect(http.get('/missing')).rejects.toMatchObject({ statusCode: 404 });

  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('<html>not json</html>', {
    status: 200, headers: { 'Content-Type': 'text/html' },
  })));
  await expect(http.get('/bad-json')).rejects.toBeInstanceOf(Error);

  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')));
  await expect(http.get('/unreachable')).rejects.toThrow();

  const lines = traceLines(traceFile);
  expect(lines.map(line => line.outcome)).toEqual(['http_error', 'decode_error', 'transport_error']);
  expect(lines[0].error).toBe('HTTP 404');
  expect(lines[0].response.status).toBeNull();
  expect(lines[2].error).toBe('TypeError');
});

it('marks opaque multipart bodies and their uploads', async () => {
  const dir = scratch();
  const traceFile = join(dir, 'trace.jsonl');
  vi.stubEnv('HYPER_HTTP_TRACE_FILE', traceFile);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'f' }), { status: 200 })));

  const http = new HTTPClient('https://api.test.hypercli.dev', 'hyper_api_fixture', 1000);
  await http.postMultipart('/api/files/multi', { file: { filename: 'a.png', content: Buffer.from([1, 2, 3]), contentType: 'image/png' } });

  const lines = traceLines(traceFile);
  expect(lines).toHaveLength(1);
  expect(lines[0].request).toBe('<opaque non-JSON body>');
  expect(lines[0].operation).toBe('/api/files/multi');
});

it('discovers the trace path from the config file and stays silent when unset', async () => {
  const dir = scratch();
  const home = join(dir, 'home');
  mkdirSync(join(home, '.hypercli'), { recursive: true });
  writeFileSync(join(home, '.hypercli', 'config'), `HYPER_HTTP_TRACE_FILE=${join(dir, 'from-config.jsonl')}\n`);
  const originalHome = process.env.HOME;
  const originalHyperHome = process.env.HYPER_HOME;
  process.env.HOME = home;
  delete process.env.HYPER_HOME;
  vi.unstubAllEnvs();
  const fetchMock = vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);

  try {
    const http = new HTTPClient('https://api.test.hypercli.dev', 'hyper_api_fixture', 1000);
    await http.get('/status');
    expect(traceLines(join(dir, 'from-config.jsonl'))).toHaveLength(1);
    process.env.HOME = originalHome;
    const silent = new HTTPClient('https://api.test.hypercli.dev', 'hyper_api_fixture', 1000);
    await silent.get('/status');
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalHyperHome !== undefined) process.env.HYPER_HOME = originalHyperHome;
  }
  expect(existsSync(join(dir, 'silent.jsonl'))).toBe(false);
});

it('never lets trace I/O problems fail the request', async () => {
  const dir = scratch();
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'occupied'); // A file where the trace directory would go.
  vi.stubEnv('HYPER_HTTP_TRACE_FILE', join(blocker, 'logs', 'trace.jsonl'));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 })));
  const http = new HTTPClient('https://api.test.hypercli.dev', 'hyper_api_fixture', 1000);
  await expect(http.get('/status')).resolves.toEqual({ ok: true });
});

it('requestWithRetry without a trace option stays silent', async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  await requestWithRetry({ method: 'GET', url: 'https://api.test.hypercli.dev/status' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(process.env.HYPER_HTTP_TRACE_FILE).toBeUndefined();
});
