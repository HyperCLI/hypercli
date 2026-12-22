import { deriveWebhooksApiBase } from './webhooks.js';

export type WebhookResult =
  | { requestId: string; state: 'queued' }
  | {
      requestId: string;
      state: 'completed' | 'failed' | 'cancelled';
      settledAt: string;
      usage: number | null;
      stopReason?: string;
      message?: string;
      error?: { code: string; message: string };
    };

export interface WebhookResultLookup {
  result: WebhookResult;
  retryAfterSeconds?: number;
}

export class WebhookResultError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterSeconds?: number) {
    super(message);
    this.name = 'WebhookResultError';
  }
}

function retrySeconds(response: Response, secret: string): number | undefined {
  const value = response.headers.get('retry-after')?.trim();
  if (!value || value.includes(secret) || !/^[0-9]{1,10}$/.test(value)) return;
  if (Number(value) <= 2147483647) return Number(value);
}

function canonicalId(id: string): string {
  const bare = id.startsWith('{') && id.endsWith('}') ? id.slice(1, -1) : id.replace(/^urn:uuid:/, '');
  const hex = bare.replaceAll('-', '');
  return /^[a-f0-9]{32}$/i.test(hex) ? hex.toLowerCase() : id;
}

function parseResult(body: unknown, id: string, secret: string): WebhookResult {
  const malformed = new WebhookResultError('malformed response body');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw malformed;
  const { requestId, state, settledAt, usage, message, stopReason, error } = body as Record<string, unknown>;
  if (typeof requestId !== 'string' || requestId.includes(secret) || canonicalId(requestId) !== canonicalId(id)) {
    throw new WebhookResultError('invalid response requestId');
  }
  if (state === 'queued') {
    if ([settledAt, usage, message, stopReason, error].some(v => v !== undefined)) throw malformed;
    return { requestId, state };
  }
  if (state !== 'completed' && state !== 'failed' && state !== 'cancelled') {
    throw new WebhookResultError('invalid response state');
  }
  if (typeof settledAt !== 'string' || !settledAt.trim() || settledAt.includes(secret) ||
      (usage !== null && (typeof usage !== 'number' || !Number.isSafeInteger(usage) || usage < 0))) {
    throw malformed;
  }
  // Only project known fields. Never pass an echoed credential to CLI output.
  const result: WebhookResult = { requestId, state, settledAt, usage };
  for (const [key, value] of [['message', message], ['stopReason', stopReason]] as const) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.includes(secret)) throw malformed;
    result[key] = value;
  }
  if (error !== undefined) {
    if (!error || typeof error !== 'object') throw malformed;
    const { code, message } = error as Record<string, unknown>;
    if (typeof code !== 'string' || typeof message !== 'string' ||
        code.includes(secret) || message.includes(secret)) throw malformed;
    result.error = { code, message };
  }
  return result;
}

/** One private receiver GET. No account client, redirects, retries or polling. */
export async function getWebhookResult(
  webhookId: string, requestId: string, secret: string, agentsApiBase?: string,
): Promise<WebhookResultLookup> {
  if (typeof secret !== 'string' || !/^[!-~]+$/.test(secret) ||
      [webhookId, requestId].some(id => typeof id !== 'string' || !id.trim() ||
        id === '.' || id === '..' || id.includes(secret))) {
    throw new WebhookResultError('invalid webhook lookup parameters');
  }
  let response: Response;
  try {
    const base = deriveWebhooksApiBase(agentsApiBase);
    const url = `${base}/webhooks/${encodeURIComponent(webhookId)}/results/${encodeURIComponent(requestId)}`;
    response = await fetch(url, {
      method: 'GET', redirect: 'manual', credentials: 'omit',
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json' },
    });
  } catch {
    throw new WebhookResultError('receiver request failed');
  }
  try {
    const status = response.status;
    if (status !== 200) {
      let detail = '[redacted]';
      if (status === 401) detail = 'Webhook secret verification failed';
      if (status === 404) {
        const body = await response.json().catch(() => null) as { detail?: unknown } | null;
        detail = body?.detail === 'Webhook endpoint not found' ? 'Webhook endpoint not found'
          : body?.detail === 'Webhook request not found' ? 'Webhook request not found' : 'not found';
      }
      const busy = status === 429 || status === 503;
      throw new WebhookResultError(busy ? 'backend busy' : detail, status,
        busy ? retrySeconds(response, secret) : undefined);
    }
    const result = parseResult(await response.json(), requestId, secret);
    return result.state === 'queued' ? { result, retryAfterSeconds: retrySeconds(response, secret) } : { result };
  } catch (error) {
    if (error instanceof WebhookResultError) throw error;
    throw new WebhookResultError('malformed response body');
  }
}
