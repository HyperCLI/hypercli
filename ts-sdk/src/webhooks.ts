/**
 * Webhooks API - agent webhook registrations (triggers; chat connectors).
 *
 * Wire contract: docs/agents/future/CONNECTORS.md D2/D7 (registration row
 * `webhooks`: id uuid pk, agent_id, kind chat|trigger, provider, secret_hash,
 * state active|revoked). The registration CRUD is deployment-scoped, riding
 * the same per-deployment collection register has always used (the py-sdk
 * and rs-sdk siblings pin the same routes):
 *
 *   GET    {agents}/deployments/{agent_id}/webhooks                (list, metadata only)
 *   POST   {agents}/deployments/{agent_id}/webhooks                -> {id, url, secret, state}
 *   DELETE {agents}/deployments/{agent_id}/webhooks/{webhook_id}   (revoke)
 *
 * The FLAT {agents}/webhooks family is the public intake lane — the receiver
 * the mono deploys plus the results route GET
 * {agents}/webhooks/{uuid}/results/{requestId}. Results is secret-auth and
 * deliberately NOT mirrored here: it authenticates with the display-once
 * webhook secret, never with the account key, so the SDK surface carries
 * none of the public family's routes (CLI-only wrapper in ts-cli dials
 * results directly from the agents base).
 */

import { requestWithRetry, responseAPIError } from './http.js';
import { getAgentsApiBaseUrl } from './config.js';
import { resolveAgentsApiBase } from './agent-urls.js';

/** A webhook target: the string "trigger", or a chat-provider object. */
export type WebhookKind =
  | 'trigger'
  | { provider: string };

/** Registration record (CONNECTORS.md D2); never carries the secret. */
export interface Webhook {
  id: string;
  agentId: string;
  kind: 'chat' | 'trigger';
  provider: string | null;
  label: string | null;
  state: 'active' | 'revoked';
  url: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** Register receipt: the registration plus the display-once secret. */
export interface WebhookRegistration extends Webhook {
  /**
   * Shared secret returned once at registration (per D1 only a sha256 is
   * stored). Absent from every later response — clients must persist it.
   */
  secret: string | null;
}

export interface WebhookRegisterOptions {
  agentId: string;
  /** "trigger" or a chat-provider object, e.g. { provider: 'telegram' }. */
  kind: WebhookKind;
  label?: string;
  /** Caller-chosen secret; omitted lets the backend mint one. */
  secret?: string;
}

function webhookFromDict(data: any): Webhook {
  const rawKind = data?.kind;
  let kind: 'chat' | 'trigger';
  if (rawKind === 'trigger') kind = 'trigger';
  else if (rawKind === 'chat' || (rawKind && typeof rawKind === 'object') ||
    (typeof rawKind === 'string' && rawKind !== '')) kind = 'chat';
  else kind = 'trigger';
  return {
    id: String(data?.id || ''),
    agentId: String(data?.agent_id || data?.agentId || ''),
    kind,
    provider: typeof data?.provider === 'string' && data.provider !== ''
      ? data.provider
      : null,
    label: data?.label ?? data?.params?.label ?? null,
    state: data?.state === 'revoked' ? 'revoked' : 'active',
    url: data?.url ?? null,
    createdAt: data?.created_at ?? data?.createdAt ?? null,
    updatedAt: data?.updated_at ?? data?.updatedAt ?? null,
  };
}

function webhookRegistrationFromDict(data: any): WebhookRegistration {
  return {
    ...webhookFromDict(data),
    secret: typeof data?.secret === 'string' && data.secret !== '' ? data.secret : null,
  };
}

/** Wire value of a WebhookKind: "trigger", a chat-provider object, or throws. */
function webhookKindBody(kind: WebhookKind): 'trigger' | { provider: string } {
  if (kind === 'trigger') return 'trigger';
  if (kind && typeof kind === 'object' && !Array.isArray(kind)) {
    const provider = (kind as { provider?: unknown }).provider;
    if (typeof provider === 'string' && provider.trim() !== '') {
      return { provider };
    }
  }
  throw new Error('webhook kind must be "trigger" or a { provider } chat object');
}

async function handleResponse<T = any>(response: Response, method?: string): Promise<T> {
  if (response.status >= 400) {
    throw await responseAPIError(response, method);
  }
  if (response.status === 204 || response.status === 205) return undefined as T;
  const text = await response.text();
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

function encodeRef(value: string): string {
  return encodeURIComponent(value);
}

export class WebhooksAPI {
  /** Agents base ({...}/agents) the deployment-scoped registration family rides. */
  private agentsApiBase: string;
  private apiKey: string;
  private timeout: number;

  constructor(apiKey: string, options: { agentsApiBase?: string; timeout?: number } = {}) {
    if (!apiKey) {
      throw new Error('API key required for webhooks');
    }
    this.apiKey = apiKey;
    this.agentsApiBase = resolveAgentsApiBase(options.agentsApiBase || getAgentsApiBaseUrl(), true);
    this.timeout = options.timeout ?? 30000;
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  private async request<T = any>(
    method: string,
    url: string,
    body?: any,
  ): Promise<T> {
    const response = await requestWithRetry({
      method,
      url,
      headers: this.headers(),
      body,
      retries: method === 'GET' ? 3 : 1,
      timeout: this.timeout,
    });
    return handleResponse<T>(response, method);
  }

  /** List one deployment's webhook registrations (metadata only — the
   * secret never returns). agentId is required: the registration collection
   * is per-deployment and there is no cross-agent list route. */
  async list(agentId: string): Promise<Webhook[]> {
    if (typeof agentId !== 'string' || agentId.trim() === '') {
      throw new Error('agentId is required');
    }
    const url = `${this.agentsApiBase}/deployments/${encodeRef(agentId)}/webhooks`;
    const data = await this.request<any>('GET', url);
    const items = Array.isArray(data) ? data : Array.isArray(data?.webhooks) ? data.webhooks : null;
    if (!items) {
      throw new Error('Webhooks response must be an array.');
    }
    return items.map(webhookFromDict);
  }

  /** Register a webhook for one agent. Returns the display-once secret. */
  async register(body: WebhookRegisterOptions): Promise<WebhookRegistration> {
    if (typeof body?.agentId !== 'string' || body.agentId.trim() === '') {
      throw new Error('agentId is required');
    }
    const payload: Record<string, unknown> = { kind: webhookKindBody(body.kind) };
    if (body.label !== undefined) payload.label = body.label;
    if (body.secret !== undefined) {
      if (typeof body.secret !== 'string' || body.secret.trim() === '') {
        throw new Error('webhook secret must be a non-empty string');
      }
      payload.secret = body.secret;
    }
    const url = `${this.agentsApiBase}/deployments/${encodeRef(body.agentId)}/webhooks`;
    const data = await this.request<any>('POST', url, payload);
    return webhookRegistrationFromDict(data);
  }

  /** Revoke a webhook under its owning deployment: the item route is
   * {agents}/deployments/{agent_id}/webhooks/{webhook_id} and the
   * registration flips to state "revoked". */
  async revoke(agentId: string, webhookId: string): Promise<void> {
    if (typeof agentId !== 'string' || agentId.trim() === '') {
      throw new Error('agentId is required');
    }
    if (typeof webhookId !== 'string' || webhookId.trim() === '') {
      throw new Error('webhookId is required');
    }
    await this.request(
      'DELETE',
      `${this.agentsApiBase}/deployments/${encodeRef(agentId)}/webhooks/${encodeRef(webhookId)}`,
    );
  }
}
