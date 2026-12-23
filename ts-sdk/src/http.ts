/**
 * HTTP client utilities with retry logic
 */
import { getNodeRequire } from '#config-require';
import { APIError } from './errors.js';
import { appendHttpTrace, redactTraceValue, resolveHttpTraceFilePath, traceResponseHeaders } from './http-trace.js';

export interface RequestOptions {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: any;
  params?: Record<string, string | number | Array<string | number>>;
  /** Total SDK attempts. Defaults to three for GET/HEAD and one otherwise. */
  retries?: number;
  backoff?: number;
  timeout?: number;
  signal?: AbortSignal;
  retryStatuses?: readonly number[];
  rawBody?: boolean;
  /** One JSON mutation or raw byte POST attempt, no redirects. Node also suppresses HTTP 421 replay. */
  singleTransmission?: boolean;
  /** Optional fetch redirect policy; omitted preserves the existing fetch default. */
  redirect?: RequestInit['redirect'];
  cache?: 'no-store';
  /** Optional JSONL trace sink; set by HTTPClient from HYPER_HTTP_TRACE_FILE. */
  trace?: { path: string; operation?: string };
}

export type RequestOverrides = Pick<RequestOptions, 'retries' | 'backoff' | 'timeout' | 'signal' | 'retryStatuses' | 'redirect' | 'headers'>;
type JsonOverrides = RequestOverrides & { expectedStatus?: number };
type MutationOverrides = JsonOverrides & Pick<RequestOptions, 'singleTransmission'> & { trace?: false };

function mutationBody(payload: string | Uint8Array | undefined): RequestInit & { duplex?: 'half' } {
  if (!getNodeRequire()) return { body: payload as RequestInit['body'] };
  // Fetch may replay a null or reusable body after 421. A stream has no
  // replay source, even when DELETE sends zero bytes.
  return {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        if (payload !== undefined) {
          controller.enqueue(typeof payload === 'string' ? new TextEncoder().encode(payload) : payload);
        }
        controller.close();
      },
    }),
    duplex: 'half',
  };
}

const TRANSPORT_TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function requestTimeoutError(timeout?: number, cause?: unknown): Error {
  const duration = timeout === undefined
    ? ""
    : ` after ${timeout % 1000 === 0 ? `${timeout / 1000} seconds` : `${timeout}ms`}`;
  const error = new Error(`Request timed out${duration}`);
  error.name = 'TimeoutError';
  if (cause !== undefined) Object.assign(error, { cause });
  return error;
}

function hasTransportTimeout(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5; depth++) {
    if (!current || typeof current !== 'object') return false;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && TRANSPORT_TIMEOUT_CODES.has(candidate.code)) return true;
    current = candidate.cause;
  }
  return false;
}

function waitForBackoff(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Request cancelled'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abortWait);
      resolve();
    }, delayMs);
    const abortWait = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortWait);
      reject(signal?.reason ?? new Error('Request cancelled'));
    };
    signal?.addEventListener('abort', abortWait, { once: true });
  });
}

type ResponseCheck = { validateResponse?: (value: unknown) => void };

async function requestWithRetryHandled<T>(
  options: RequestOptions & ResponseCheck,
  handle: (response: Response, method?: string) => Promise<T>,
): Promise<T> {
  const {
    method,
    url,
    headers = {},
    body,
    params,
    backoff = 1.0,
    timeout = 30000,
    signal,
    retryStatuses = [],
    rawBody = false,
    singleTransmission = false,
    trace,
  } = options;
  const read = ['GET', 'HEAD'].includes(method.toUpperCase());
  const retries = singleTransmission ? 1 : options.retries ?? (read ? 3 : 1);
  const redirect = singleTransmission ? 'error' : options.redirect;
  if (singleTransmission && (rawBody
    ? method !== 'POST' || !(body instanceof Uint8Array)
    : !['POST', 'PATCH', 'DELETE'].includes(method))) {
    throw new TypeError('singleTransmission requires a Uint8Array POST or JSON POST, PATCH or DELETE');
  }

  // Build URL with query params
  let finalUrl = url;
  if (params) {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) {
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item !== undefined && item !== null) {
              searchParams.append(key, String(item));
            }
          }
          continue;
        }
        searchParams.append(key, String(value));
      }
    }
    const queryString = searchParams.toString();
    if (queryString) {
      finalUrl = `${url}${url.includes('?') ? '&' : '?'}${queryString}`;
    }
  }

  const startedAt = Date.now();
  const tracedBody = () => (body === undefined ? null : rawBody ? '<opaque non-JSON body>' : redactTraceValue(body));
  const record = (outcome: string, response: { status: number; headers: Record<string, string> } | null, error?: unknown) => {
    if (!trace) return;
    appendHttpTrace(trace.path, {
      timestamp_unix_ms: Date.now(),
      pid: typeof process !== 'undefined' && process?.pid ? process.pid : null,
      operation: trace.operation ?? url,
      method,
      url: finalUrl,
      request: tracedBody(),
      response: response
        ? { status: response.status, headers: response.headers, body: '<omitted: may contain secrets>' }
        : { status: null, headers: {}, body: '<omitted: may contain secrets>' },
      duration_ms: Date.now() - startedAt,
      outcome,
      ...(error === undefined ? { error: null } : {
        error: error instanceof APIError ? `HTTP ${error.statusCode}` : (error as Error)?.name ?? 'Error',
      }),
    });
  };

  let lastError: Error | undefined;
  let phase: 'send' | 'handle' = 'send';

  try {
    for (let attempt = 0; attempt < retries; attempt++) {
      const controller = new AbortController();
      let abortSource: 'external' | 'timeout' | null = null;
      const abortRequest = () => {
        if (abortSource !== null) return;
        abortSource = 'external';
        controller.abort(signal?.reason);
      };
      const timeoutError = requestTimeoutError(timeout);
      const timeoutId = setTimeout(() => {
        if (abortSource !== null) return;
        abortSource = 'timeout';
        controller.abort(timeoutError);
      }, timeout);
      let responseReceived = false;
      let retry = false;
      try {
        if (signal?.aborted) abortRequest();
        signal?.addEventListener('abort', abortRequest, { once: true });

        const payload = rawBody ? body : JSON.stringify(body);
        const response = await fetch(finalUrl, {
          method,
          headers,
          ...(singleTransmission ? mutationBody(payload) : { body: payload }),
          signal: controller.signal,
          ...(options.cache === undefined ? {} : { cache: options.cache }),
          ...(redirect === undefined ? {} : { redirect }),
        });
        responseReceived = true;
        if (retryStatuses.includes(response.status) && attempt < retries - 1) {
          void response.body?.cancel().catch(() => undefined);
          retry = true;
        } else {
          phase = 'handle';
          const result = await handle(response, method);
          options.validateResponse?.(result);
          record('success', { status: response.status, headers: traceResponseHeaders(response) });
          return result;
        }
      } catch (error: any) {
        const transportTimedOut = hasTransportTimeout(error);
        const requestError = abortSource === 'timeout'
          ? timeoutError
          : transportTimedOut
            ? requestTimeoutError(undefined, error)
            : error;
        lastError = requestError;

        if (abortSource === 'external') throw signal?.reason ?? error;

        // Check if it's a transient error (network, timeout, etc.)
        const isTransient = !responseReceived && (
          abortSource === 'timeout' ||
          transportTimedOut ||
          error.name === 'AbortError' ||
          error.cause?.code === 'ECONNREFUSED' ||
          error.cause?.code === 'ECONNRESET' ||
          error.cause?.code === 'ETIMEDOUT'
        );

        if (isTransient && attempt < retries - 1) {
          retry = true;
        } else {
          throw requestError;
        }
      } finally {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', abortRequest);
      }

      if (retry) {
        await waitForBackoff(backoff * (attempt + 1) * 1000, signal);
      }
    }

    throw lastError || new Error('Request failed');
  } catch (error) {
    // One trace line per logical request: transport failures while sending,
    // HTTP-level failures and body-decode failures while handling.
    if (phase === 'handle') {
      record(error instanceof APIError ? 'http_error' : 'decode_error', null, error);
    } else {
      record('transport_error', null, error);
    }
    throw error;
  }
}

/**
 * Make an HTTP request with retry logic for transient errors
 */
export async function requestWithRetry(options: RequestOptions): Promise<Response> {
  return requestWithRetryHandled(options, async (response) => response);
}

export async function responseAPIError(
  response: Response,
  method?: string,
  requestUrl?: string,
): Promise<APIError> {
  const fallback = response.statusText || 'Request failed';
  const url = response.url || requestUrl || undefined;
  const retryAfter = response.headers.get('retry-after')?.trim();
  const retryAfterSeconds = retryAfter !== undefined && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
  let text: string;
  try {
    text = await response.text();
  } catch {
    return new APIError(response.status, fallback, method, url, '', retryAfterSeconds);
  }
  let detail = text || fallback;
  if (text) {
    try {
      const payload = JSON.parse(text) as { detail?: unknown };
      if (payload.detail !== undefined && payload.detail !== null) {
        detail = typeof payload.detail === 'string'
          ? payload.detail
          : JSON.stringify(payload.detail);
      }
    } catch {
      // Plain-text error bodies are valid API responses.
    }
  }
  return new APIError(response.status, detail, method, url, text, retryAfterSeconds);
}

/**
 * Handle API response, raise on error
 */
async function handleResponse<T = any>(response: Response, method?: string, expectedStatus?: number): Promise<T> {
  if (response.status < 200 || response.status >= 300) {
    throw await responseAPIError(response, method);
  }

  if (expectedStatus !== undefined && response.status !== expectedStatus) {
    throw new TypeError(`Expected HTTP ${expectedStatus}, received ${response.status}`);
  }
  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

async function handleBytesResponse(response: Response, method?: string): Promise<Uint8Array> {
  if (response.status >= 400) {
    throw await responseAPIError(response, method);
  }

  return new Uint8Array(await response.arrayBuffer());
}

/**
 * HTTP Client for making authenticated requests to the API
 */
export class HTTPClient {
  private baseUrl: string;
  private apiKey: string;
  readonly timeout: number;
  /** One HYPER_HTTP_TRACE_FILE discovery per client; '' disables tracing. */
  private traceFile?: string;

  constructor(baseUrl: string, apiKey: string, timeout: number = 30000) {
    this.baseUrl = baseUrl.replace(/\/$/, ''); // Remove trailing slash
    this.apiKey = apiKey;
    this.timeout = timeout;
  }

  get base(): string {
    return this.baseUrl;
  }

  get credential(): string {
    return this.apiKey;
  }

  private traceOf(operation: string): { path: string; operation: string } | undefined {
    if (this.traceFile === undefined) this.traceFile = resolveHttpTraceFilePath() ?? '';
    return this.traceFile ? { path: this.traceFile, operation } : undefined;
  }

  private get headers(): Record<string, string> {
    return {
      'Authorization': `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  async get<T = any>(
    path: string,
    params?: Record<string, string | number | Array<string | number>>,
    options: JsonOverrides & Pick<RequestOptions, 'cache'> & ResponseCheck & { trace?: false } = {},
  ): Promise<T> {
    return requestWithRetryHandled({
      method: 'GET',
      validateResponse: options.validateResponse,
      url: `${this.baseUrl}${path}`,
      trace: options.trace === false ? undefined : this.traceOf(path),
      headers: this.headers,
      params,
      cache: options.cache,
      timeout: options.timeout ?? this.timeout,
      retries: options.retries,
      backoff: options.backoff,
      signal: options.signal,
      retryStatuses: options.retryStatuses,
      redirect: options.redirect,
    }, (response, method) => handleResponse<T>(response, method, options.expectedStatus));
  }

  /** Inspect the authenticated redirect without sending credentials to the target. */
  async getRedirectLocation(path: string): Promise<string> {
    return requestWithRetryHandled({
      method: 'GET', url: `${this.baseUrl}${path}`, trace: this.traceOf(path), headers: this.headers,
      timeout: this.timeout, redirect: 'manual',
    }, async response => {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
        throw new APIError(response.status, 'Expected a download redirect');
      }
      if (!URL.canParse(location) || !['https:', 'http:'].includes(new URL(location).protocol)) {
        throw new Error('Invalid storage download URL');
      }
      return location;
    });
  }

  /** Consume a streamed response while the request deadline remains active. */
  async getStream<T>(path: string, consume: (response: Response) => Promise<T>, options: RequestOverrides = {}): Promise<T> {
    return requestWithRetryHandled({
      method: 'GET', url: `${this.baseUrl}${path}`, trace: this.traceOf(path), headers: this.headers,
      timeout: options.timeout ?? this.timeout, signal: options.signal,
      retries: 1, redirect: 'error',
    }, async response => {
      if (!response.ok) throw await responseAPIError(response, 'GET');
      return consume(response);
    });
  }

  async getWithHeaders<T = any>(
    path: string,
    params?: Record<string, string | number | Array<string | number>>,
    headers?: Record<string, string>,
  ): Promise<T> {
    return requestWithRetryHandled({
      method: 'GET',
      url: `${this.baseUrl}${path}`,
      trace: this.traceOf(path),
      headers: { ...this.headers, ...(headers ?? {}) },
      params,
      timeout: this.timeout,
    }, handleResponse<T>);
  }

  private async mutate<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body: any, options: MutationOverrides & ResponseCheck): Promise<T> {
    return requestWithRetryHandled({
      method,
      validateResponse: options.validateResponse,
      singleTransmission: options.singleTransmission,
      url: `${this.baseUrl}${path}`,
      trace: options.trace === false ? undefined : this.traceOf(path),
      headers: { ...this.headers, ...options.headers },
      body,
      timeout: options.timeout ?? this.timeout,
      retries: options.retries,
      backoff: options.backoff,
      signal: options.signal,
      retryStatuses: options.retryStatuses,
      redirect: options.redirect,
    }, (response, method) => handleResponse<T>(response, method, options.expectedStatus));
  }

  async post<T = any>(path: string, body?: any, options: MutationOverrides = {}): Promise<T> {
    return this.mutate<T>('POST', path, body, options);
  }

  /** A bodyless mutation whose sole acknowledgement is an empty HTTP 202. */
  async postAccepted(path: string): Promise<void> {
    return requestWithRetryHandled({
      method: 'POST', url: `${this.baseUrl}${path}`, headers: this.headers,
      trace: this.traceOf(path), timeout: this.timeout, singleTransmission: true,
    }, async response => {
      if (!response.ok) throw await responseAPIError(response, 'POST');
      const bytes = await response.arrayBuffer();
      if (response.status !== 202 || bytes.byteLength !== 0) throw new TypeError('Expected empty HTTP 202');
    });
  }

  async postBytes(path: string, body?: any, options: RequestOverrides = {}): Promise<Uint8Array> {
    return requestWithRetryHandled({
      method: 'POST',
      url: `${this.baseUrl}${path}`,
      trace: this.traceOf(path),
      headers: this.headers,
      body,
      timeout: options.timeout ?? this.timeout,
      retries: options.retries,
      backoff: options.backoff,
      signal: options.signal,
      retryStatuses: options.retryStatuses,
      redirect: options.redirect,
    }, handleBytesResponse);
  }

  async postRaw<T = any>(
    path: string,
    body: any,
    contentType: string,
    options: JsonOverrides & Pick<RequestOptions, 'singleTransmission'> & ResponseCheck = {},
  ): Promise<T> {
    return requestWithRetryHandled({
      method: 'POST',
      validateResponse: options.validateResponse,
      singleTransmission: options.singleTransmission,
      url: `${this.baseUrl}${path}`,
      trace: this.traceOf(path),
      headers: {
        'Authorization': `Bearer ${this.apiKey}`,
        'Content-Type': contentType,
      },
      body,
      rawBody: true,
      timeout: options.timeout ?? this.timeout,
      retries: options.retries,
      backoff: options.backoff,
      signal: options.signal,
      retryStatuses: options.retryStatuses,
      redirect: options.redirect,
    }, (response, method) => handleResponse<T>(response, method, options.expectedStatus));
  }

  async patch<T = any>(path: string, body?: any, options: MutationOverrides = {}): Promise<T> {
    return this.mutate<T>('PATCH', path, body, options);
  }

  async put<T = any>(path: string, body?: any): Promise<T> {
    return requestWithRetryHandled({
      method: 'PUT',
      url: `${this.baseUrl}${path}`,
      trace: this.traceOf(path),
      headers: this.headers,
      body,
      timeout: this.timeout,
    }, handleResponse<T>);
  }

  async delete<T = any>(path: string, body?: any, options: MutationOverrides & ResponseCheck = {}): Promise<T> {
    return this.mutate<T>('DELETE', path, body, options);
  }

  /**
   * POST with multipart form data for file uploads
   */
  async postMultipart<T = any>(
    path: string,
    files: Record<string, { filename: string; content: Buffer; contentType: string }>,
    params?: Record<string, string>
  ): Promise<T> {
    const formData = new FormData();

    for (const [fieldName, file] of Object.entries(files)) {
      const blob = new Blob([file.content as unknown as NonNullable<ConstructorParameters<typeof Blob>[0]>[number]], { type: file.contentType });
      formData.append(fieldName, blob, file.filename);
    }

    // Build URL with params
    let url = `${this.baseUrl}${path}`;
    if (params) {
      const searchParams = new URLSearchParams(params);
      const queryString = searchParams.toString();
      if (queryString) {
        url = `${url}?${queryString}`;
      }
    }

    // Don't set Content-Type for multipart - fetch will set it with boundary
    const headers = {
      'Authorization': `Bearer ${this.apiKey}`,
    };

    return requestWithRetryHandled({
      method: 'POST',
      url,
      trace: this.traceOf(path),
      headers,
      body: formData as any,
      rawBody: true,
      timeout: this.timeout,
    }, handleResponse<T>);
  }

  /**
   * POST multipart form data: string fields plus Blobs under one or more
   * field names (repeated entries allowed). The browser/undici fetch sets the
   * multipart boundary itself, so no Content-Type is provided.
   */
  async postForm<T = any>(
    path: string,
    fields: Record<string, string>,
    files: Array<{ field: string; filename: string; blob: Blob }>,
    options: RequestOverrides = {}
  ): Promise<T> {
    const formData = new FormData();
    for (const [name, value] of Object.entries(fields)) {
      formData.append(name, value);
    }
    for (const file of files) {
      formData.append(file.field, file.blob, file.filename);
    }

    return requestWithRetryHandled({
      method: 'POST',
      url: `${this.baseUrl}${path}`,
      trace: this.traceOf(path),
      headers: {
        'Authorization': `Bearer ${this.apiKey}`,
      },
      body: formData as any,
      rawBody: true,
      timeout: options.timeout ?? this.timeout,
      retries: options.retries,
      backoff: options.backoff,
      signal: options.signal,
      retryStatuses: options.retryStatuses,
      redirect: options.redirect,
    }, handleResponse<T>);
  }

}
