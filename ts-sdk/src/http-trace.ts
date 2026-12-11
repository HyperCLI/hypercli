/**
 * Optional JSONL request tracing for `HYPER_HTTP_TRACE_FILE`.
 *
 * Traces are Node-only: the config discovery and the 0600 appender both bail
 * out in browser bundles. Recorded payloads recursively redact secret-looking
 * request fields, omit authorization headers entirely, and never record
 * response bodies — upstream failure bodies can echo launch secrets.
 */
import { getNodeRequire } from '#config-require';
import { getConfigValue } from './config.js';

const SECRET_KEY_NEEDLES = ['key', 'token', 'secret', 'password', 'authorization', 'credential', 'auth', 'nsec'];

function isSecretKey(key: string): boolean {
  const normalized = (key.toLowerCase().match(/[a-z0-9]/g) ?? []).join('');
  return SECRET_KEY_NEEDLES.some(needle => normalized.includes(needle));
}

/** Recursively replace secret-looking object fields with a redaction marker. */
export function redactTraceValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactTraceValue);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const redacted: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      redacted[key] = isSecretKey(key) ? '<redacted>' : redactTraceValue(entry);
    }
    return redacted;
  }
  return value;
}

/** Resolve the trace file once per value change: env first, then the config file. */
export function resolveHttpTraceFilePath(): string | undefined {
  const value = getConfigValue('HYPER_HTTP_TRACE_FILE')?.trim();
  return value || undefined;
}

/** Append one JSONL event with mode-0600 semantics; tracing never fails a request. */
export function appendHttpTrace(filePath: string, event: Record<string, unknown>): void {
  const req = getNodeRequire();
  if (!req) return;
  try {
    const fs = req('fs') as typeof import('fs');
    const { dirname } = req('path') as typeof import('path');
    const directory = dirname(filePath);
    fs.mkdirSync(directory, { recursive: true });
    try { fs.chmodSync(directory, 0o700); } catch { /* platform modes */ }
    fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`, { encoding: 'utf-8', mode: 0o600 });
    try { fs.chmodSync(filePath, 0o600); } catch { /* platform modes */ }
  } catch {
    // Trace I/O problems never surface through the traced request.
  }
}

/** Safe response headers for traces; everything else stays unrecorded. */
export function traceResponseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ['content-type', 'content-length', 'x-request-id', 'traceparent']) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
}
