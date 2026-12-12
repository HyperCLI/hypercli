/**
 * Agent deployment webhook registrations API.
 *
 * Wire contract: agents/backend/agents/webhooks/registration_routes.py
 *   POST   /agents/deployments/{agent_id}/webhooks
 *   GET    /agents/deployments/{agent_id}/webhooks
 *   DELETE /agents/deployments/{agent_id}/webhooks/{webhook_id}
 */
import { resolveAgentsApiBase } from './agent-urls.js';
import { getAgentsApiBaseUrl } from './config.js';
import { requestWithRetry, responseAPIError } from './http.js';

export type WebhookKind = 'trigger' | 'chat';
export type WebhookState = 'active' | 'revoked';

export interface WebhooksAPIOptions {
  apiBase?: string;
  agentsApiBase?: string;
  timeout?: number;
}

export interface WebhookCreateOptions {
  kind: WebhookKind;
  provider?: string | null;
  label?: string | null;
  /** Optional destination session id for trigger webhooks (null = new session per delivery). */
  sessionId?: string | null;
  /** Forwarded as the `Idempotency-Key` request header, never placed in the JSON body. */
  idempotencyKey?: string;
}

/** Response from `POST /agents/deployments/{agent_id}/webhooks`. */
export interface WebhookRegistration {
  id: string;
  url: string;
  /** Display-once server-minted secret: present on fresh create, absent on idempotent replay. */
  secret?: string;
  state: WebhookState;
  kind: WebhookKind;
  provider: string | null;
  label: string | null;
  sessionId: string | null;
}

/** Metadata item returned inside `{"items": [...]}` from `GET /agents/deployments/{agent_id}/webhooks`. */
export interface Webhook {
  id: string;
  kind: WebhookKind;
  provider: string | null;
  label: string | null;
  sessionId: string | null;
  state: WebhookState;
  createdAt: string | null;
  updatedAt: string | null;
}

/** Receipt returned by `DELETE /agents/deployments/{agent_id}/webhooks/{webhook_id}`. */
export interface WebhookRevokeReceipt {
  id: string;
  state: WebhookState;
  kind: WebhookKind;
  provider: string | null;
  label: string | null;
  sessionId: string | null;
}

export function deriveWebhooksApiBase(agentsApiBase?: string): string {
  return resolveAgentsApiBase(agentsApiBase || getAgentsApiBaseUrl(), true).replace(/\/$/, '');
}

function encodeRef(value: string): string {
  return encodeURIComponent(value);
}

function asRecord(data: unknown, context: string): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${context} must be a JSON object.`);
  }
  return data as Record<string, unknown>;
}

function requireString(record: Record<string, unknown>, key: string, context: string): string {
  if (!(key in record) || typeof record[key] !== 'string' || record[key] === '') {
    throw new Error(`${context} missing required string field "${key}".`);
  }
  return record[key] as string;
}

function requireNullableString(record: Record<string, unknown>, key: string, context: string): string | null {
  if (!(key in record)) {
    throw new Error(`${context} missing required field "${key}".`);
  }
  const value = record[key];
  if (value !== null && typeof value !== 'string') {
    throw new Error(`${context} field "${key}" must be a string or null.`);
  }
  return value;
}

function requireKind(record: Record<string, unknown>, context: string): WebhookKind {
  const value = requireString(record, 'kind', context);
  if (value !== 'trigger' && value !== 'chat') {
    throw new Error(`${context} has invalid kind "${value}".`);
  }
  return value;
}

function requireState(record: Record<string, unknown>, context: string): WebhookState {
  const value = requireString(record, 'state', context);
  if (value !== 'active' && value !== 'revoked') {
    throw new Error(`${context} has invalid state "${value}".`);
  }
  return value;
}

function webhookRegistrationFromWire(data: unknown): WebhookRegistration {
  const context = 'Webhook registration response';
  const record = asRecord(data, context);
  const registration: WebhookRegistration = {
    id: requireString(record, 'id', context),
    url: requireString(record, 'url', context),
    state: requireState(record, context),
    kind: requireKind(record, context),
    provider: requireNullableString(record, 'provider', context),
    label: requireNullableString(record, 'label', context),
    sessionId: requireNullableString(record, 'sessionId', context),
  };
  if ('secret' in record) {
    if (typeof record.secret !== 'string' || record.secret.length === 0) {
      throw new Error(`${context} field "secret" must be a non-empty string when present.`);
    }
    registration.secret = record.secret;
  }
  return registration;
}

function webhookFromWire(data: unknown): Webhook {
  const context = 'Webhook list item';
  const record = asRecord(data, context);
  return {
    id: requireString(record, 'id', context),
    kind: requireKind(record, context),
    provider: requireNullableString(record, 'provider', context),
    label: requireNullableString(record, 'label', context),
    sessionId: requireNullableString(record, 'sessionId', context),
    state: requireState(record, context),
    createdAt: requireNullableString(record, 'createdAt', context),
    updatedAt: requireNullableString(record, 'updatedAt', context),
  };
}

function webhookRevokeReceiptFromWire(data: unknown): WebhookRevokeReceipt {
  const context = 'Webhook revoke response';
  const record = asRecord(data, context);
  return {
    id: requireString(record, 'id', context),
    state: requireState(record, context),
    kind: requireKind(record, context),
    provider: requireNullableString(record, 'provider', context),
    label: requireNullableString(record, 'label', context),
    sessionId: requireNullableString(record, 'sessionId', context),
  };
}

async function handleResponse<T = unknown>(response: Response, method: string, url: string): Promise<T> {
  if (response.status >= 400) {
    throw await responseAPIError(response, method, url);
  }
  const text = await response.text();
  if (!text) {
    throw new Error(`Webhook ${method} response was empty.`);
  }
  return JSON.parse(text) as T;
}

export class WebhooksAPI {
  private readonly apiBase: string;
  private readonly apiKey: string;
  private readonly timeout: number;

  constructor(apiKey: string, options: WebhooksAPIOptions = {}) {
    if (!apiKey) {
      throw new Error('API key required for webhooks');
    }
    this.apiKey = apiKey;
    this.apiBase = deriveWebhooksApiBase(options.apiBase || options.agentsApiBase);
    this.timeout = options.timeout ?? 30000;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
      ...(extra ?? {}),
    };
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const url = `${this.apiBase}${path}`;
    const response = await requestWithRetry({
      method,
      url,
      headers: this.headers(extraHeaders),
      body,
      retries: method === 'GET' ? 3 : 1,
      timeout: this.timeout,
    });
    return handleResponse<T>(response, method, url);
  }

  /** Register a deployment webhook (`POST /agents/deployments/{agent_id}/webhooks`). */
  async create(agentId: string, options: WebhookCreateOptions): Promise<WebhookRegistration> {
    // Allowlist strictly matches backend WebhookRegistration (extra="forbid"):
    // never forward a caller-supplied secret or unknown field.
    const payload: Record<string, unknown> = { kind: options.kind };
    if (options.provider !== undefined && options.provider !== null) {
      payload.provider = options.provider;
    }
    if (options.label !== undefined && options.label !== null) {
      payload.label = options.label;
    }
    if (options.sessionId !== undefined && options.sessionId !== null) {
      payload.sessionId = options.sessionId;
    }
    const extraHeaders = options.idempotencyKey !== undefined
      ? { 'Idempotency-Key': options.idempotencyKey }
      : undefined;
    const data = await this.request(
      'POST',
      `/deployments/${encodeRef(agentId)}/webhooks`,
      payload,
      extraHeaders,
    );
    return webhookRegistrationFromWire(data);
  }

  /** List metadata for all webhooks registered on a deployment (`GET /agents/deployments/{agent_id}/webhooks`). */
  async list(agentId: string): Promise<Webhook[]> {
    const data = await this.request('GET', `/deployments/${encodeRef(agentId)}/webhooks`);
    const record = asRecord(data, 'Webhooks list response');
    if (!Array.isArray(record.items)) {
      throw new Error('Webhooks list response must contain an items array.');
    }
    return record.items.map(webhookFromWire);
  }

  /** Revoke an active webhook registration (`DELETE /agents/deployments/{agent_id}/webhooks/{webhook_id}`). */
  async revoke(agentId: string, webhookId: string): Promise<WebhookRevokeReceipt> {
    const data = await this.request(
      'DELETE',
      `/deployments/${encodeRef(agentId)}/webhooks/${encodeRef(webhookId)}`,
    );
    return webhookRevokeReceiptFromWire(data);
  }
}
