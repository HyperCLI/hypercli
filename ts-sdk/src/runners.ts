/**
 * Runners API - self-hosted compute registry (agents backend /runners).
 */
import { requestWithRetry } from './http.js';
import { APIError } from './errors.js';
import { getAgentsApiBaseUrl } from './config.js';

export function deriveRunnersApiBase(agentsApiBase?: string): string {
  const raw = (agentsApiBase || getAgentsApiBaseUrl()).replace(/\/$/, '');
  const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  const path = url.pathname.replace(/\/$/, '');
  if (path.endsWith('/runners')) {
    return `${url.protocol}//${url.host}${path}`;
  }
  return `${url.protocol}//${url.host}${path}/runners`;
}

export interface RunnerAvatar {
  image?: string | null;
  iconIndex?: number | null;
}

export interface RunnerUiMeta {
  displayName?: string | null;
  description?: string | null;
  avatar?: RunnerAvatar | null;
}

export interface RunnerMeta {
  ui?: RunnerUiMeta | null;
}

export interface Runner {
  runnerId: string;
  ownerUserId: string;
  kind: string;
  name: string;
  tags: string[];
  platform: { os: string; arch: string };
  version: string;
  createdAt: string | null;
  lastSeenAt: string | null;
  disconnectedAt: string | null;
  meta: RunnerMeta;
  /** Inventory-only fields; presence state is scoped to the responding backend instance. */
  connected?: boolean;
  ready?: boolean;
  connectionScope?: 'current_backend_instance';
  private?: true;
  enrolled?: boolean;
  agentPlacement?: true;
  pairingEligible?: boolean;
}

export interface RunnerUpdateOptions {
  /** Shallow merge. Null clears a field; an avatar replaces the entire previous avatar. */
  ui?: RunnerUiMeta | null;
}

export interface RunnerRegisterOptions {
  runnerId?: string;
  private?: boolean;
  name: string;
  tags?: string[];
  version: string;
  platform: { os: string; arch: string };
}

export interface RunnerDeleteReceipt {
  ok: true;
  runnerId: string;
  deletedAgents: string[];
  assignmentsRemoved: number;
}

export interface RunnerDeletePartial {
  message: string;
  deletedAgents: string[];
  remainingAgents: { agentId: string; reason: string }[];
}

export class RunnerDeleteIncomplete extends APIError {
  constructor(public readonly receipt: RunnerDeletePartial) {
    super(409, 'Runner deletion incomplete; the runner row was kept', 'DELETE');
    Object.setPrototypeOf(this, RunnerDeleteIncomplete.prototype);
    this.name = 'RunnerDeleteIncomplete';
  }
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid runner registry response');
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  check(typeof value === 'string' && value.length);
  return value;
}

function uuid(value: unknown): string {
  check(typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value));
  return value;
}

function timestamp(value: unknown): string | null {
  check(value === null || (typeof value === 'string' && value.includes('T') && Number.isFinite(Date.parse(value))));
  return value;
}

function metadata(value: unknown): RunnerMeta {
  const { ui } = record(value);
  if (ui === undefined) return {};
  const { display_name, description, avatar } = record(ui);
  const result: RunnerUiMeta = {};
  if (display_name !== undefined) {
    check(display_name === null || typeof display_name === 'string');
    result.displayName = display_name;
  }
  if (description !== undefined) {
    check(description === null || typeof description === 'string');
    result.description = description;
  }
  if (avatar === null) result.avatar = null;
  else if (avatar !== undefined) {
    const { image, icon_index } = record(avatar);
    result.avatar = {};
    if (image !== undefined) {
      check(image === null || typeof image === 'string');
      result.avatar.image = image;
    }
    if (icon_index !== undefined) {
      check(icon_index === null || (typeof icon_index === 'number' && Number.isSafeInteger(icon_index)));
      result.avatar.iconIndex = icon_index;
    }
  }
  return { ui: result };
}

function runner(value: unknown, inventory: boolean, id?: string): Runner {
  const data = record(value);
  const platform = record(data.platform);
  check(Array.isArray(data.tags) && (id === undefined || data.runner_id === id));
  const result: Runner = {
    runnerId: uuid(data.runner_id), ownerUserId: uuid(data.owner_user_id), kind: text(data.kind),
    name: text(data.name), tags: data.tags.map(text), version: text(data.version),
    platform: { os: text(platform.os), arch: text(platform.arch) },
    createdAt: timestamp(data.created_at), lastSeenAt: timestamp(data.last_seen_at),
    disconnectedAt: timestamp(data.disconnected_at), meta: metadata(data.meta),
  };
  if (inventory) {
    check(typeof data.connected === 'boolean' && typeof data.ready === 'boolean'
      && data.connection_scope === 'current_backend_instance');
    result.connected = data.connected;
    result.ready = data.ready;
    result.connectionScope = data.connection_scope;
  } else {
    check(!('connected' in data || 'ready' in data || 'connection_scope' in data));
  }
  if ('agent_placement' in data) {
    check(inventory && data.private === true && data.connected === true && data.ready === true &&
      data.enrolled === true && data.agent_placement === true);
    result.agentPlacement = true;
  }
  if (inventory && data.private === true) {
    check(typeof data.enrolled === 'boolean');
    result.private = true;
    result.enrolled = data.enrolled;
    if (id !== undefined) {
      check(typeof data.pairing_eligible === 'boolean');
      result.pairingEligible = data.pairing_eligible;
    } else check(!('pairing_eligible' in data));
  } else check(!('private' in data || 'enrolled' in data || 'pairing_eligible' in data));
  return result;
}

function deleteConflict(value: unknown, apiKey: string): APIError {
  const detail = record(value).detail;
  if (detail === 'Runner has a live control socket; disconnect it first') return new APIError(409, detail, 'DELETE');
  const { message, deleted_agents, remaining_agents } = record(detail);
  check(Array.isArray(deleted_agents) && Array.isArray(remaining_agents) && remaining_agents.length);
  return new RunnerDeleteIncomplete({
    message: text(message).replaceAll(apiKey, '[REDACTED]'), deletedAgents: deleted_agents.map(uuid),
    remainingAgents: remaining_agents.map(item => {
      const { agent_id, reason } = record(item);
      check(typeof reason === 'string');
      return { agentId: uuid(agent_id), reason: reason.replaceAll(apiKey, '[REDACTED]') };
    }),
  });
}

export class RunnersAPI {
  private apiBase: string;
  private apiKey: string;
  private timeout: number;

  constructor(apiKey: string, options: { apiBase?: string; agentsApiBase?: string; timeout?: number } = {}) {
    if (!apiKey) {
      throw new Error('API key required for runners');
    }
    this.apiKey = apiKey;
    this.apiBase = (options.apiBase || deriveRunnersApiBase(options.agentsApiBase)).replace(/\/$/, '');
    this.timeout = options.timeout ?? 30000;
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await requestWithRetry({
      method,
      url: `${this.apiBase}${path}`,
      headers: this.headers(),
      body,
      singleTransmission: method !== 'GET',
      retries: 1,
      redirect: 'error',
      timeout: this.timeout,
    });
    if (response.status === 200) {
      try {
        return await response.json();
      } catch {
        throw new Error('Invalid runner registry response');
      }
    }
    if (method === 'DELETE' && response.status === 409) {
      const conflict = await response.json().then(value => deleteConflict(value, this.apiKey)).catch(() => undefined);
      if (conflict) throw conflict;
    }
    throw new APIError(response.status, 'Runner registry request failed', method);
  }

  async list(): Promise<Runner[]> {
    const data = await this.request('GET', '');
    check(Array.isArray(data));
    return data.map(item => runner(item, true));
  }

  /** Omit runnerId to allocate an identity. Sent once; a lost reply is uncertain. */
  async register(body: RunnerRegisterOptions): Promise<Runner> {
    return runner(await this.request('POST', '', {
      ...(body.runnerId !== undefined ? { runner_id: body.runnerId } : {}),
      private: body.private,
      name: body.name, tags: body.tags ?? [], version: body.version, platform: body.platform,
    }), false, body.runnerId);
  }

  async get(runnerId: string): Promise<Runner> {
    return runner(await this.request('GET', `/${uuid(runnerId)}`), true, runnerId);
  }

  async update(runnerId: string, body: RunnerUpdateOptions): Promise<Runner> {
    const { ui } = body;
    const payload = { ui: ui === undefined || ui === null ? ui : {
      display_name: ui.displayName, description: ui.description,
      avatar: ui.avatar === undefined || ui.avatar === null ? ui.avatar : { image: ui.avatar.image, icon_index: ui.avatar.iconIndex },
    } };
    return runner(await this.request('PATCH', `/${uuid(runnerId)}`, payload), false, runnerId);
  }

  /** Deletes pinned agents. RunnerDeleteIncomplete carries durable partial progress. */
  async delete(runnerId: string): Promise<RunnerDeleteReceipt> {
    const data = record(await this.request('DELETE', `/${uuid(runnerId)}`));
    check(data.ok === true && data.runner_id === runnerId && Array.isArray(data.deleted_agents)
      && typeof data.assignments_removed === 'number' && Number.isSafeInteger(data.assignments_removed)
      && data.assignments_removed >= 0);
    return { ok: true, runnerId, deletedAgents: data.deleted_agents.map(uuid), assignmentsRemoved: data.assignments_removed };
  }
}
