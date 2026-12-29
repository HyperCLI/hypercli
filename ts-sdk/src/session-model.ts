/** Existing DM and Room sessions over a caller-owned managed ACP client. */
import type { SessionConfigOption, SessionConfigSelectOption } from '@agentclientprotocol/sdk';
import type { CodingAgentAcpClient } from './acp.js';
import type { SessionsAPI } from './sessions.js';

type Sessions = Pick<SessionsAPI, 'getSession' | 'getSetup'>;
type ModelOption = Extract<SessionConfigOption, { type: 'select' }>;

export interface SessionModelTarget {
  /** Public child or DM session ID. */
  sessionId: string;
  /** Required when the session has several agent participants. */
  agentId?: string;
  /** Optional expected opaque binding from a prior participant read. */
  internalSessionId?: string;
  /** Cancels local work only. An issued write is never retried or undone. */
  signal?: AbortSignal;
}

export interface SessionModelSelector {
  sessionId: string;
  agentId: string;
  internalSessionId: string;
  /** Unfiltered native option, including its original groups. */
  option: ModelOption;
  choices: SessionConfigSelectOption[];
  assertChoice(value: string): void;
  /** Recheck this selection and return the native-confirmed option. */
  set(value: string): Promise<ModelOption>;
}

async function binding(sessions: Sessions, { sessionId, agentId, internalSessionId, signal }: SessionModelTarget) {
  signal?.throwIfAborted();
  if (!sessionId?.trim()) throw new TypeError('Expected a session ID');
  const detail = await sessions.getSession(sessionId);
  signal?.throwIfAborted();
  const legs = detail.participants.filter(p => p.kind === 'agent' && (agentId === undefined || p.participantId === agentId));
  const leg = legs[0];
  if (detail.id !== sessionId || legs.length !== 1 || !leg.participantId.trim() ||
      typeof leg.internalSessionId !== 'string' || !leg.internalSessionId.trim() ||
      (internalSessionId !== undefined && leg.internalSessionId !== internalSessionId)) {
    throw new Error('Expected one matching bound agent on this session');
  }
  return { sessionId, agentId: leg.participantId, internalSessionId: leg.internalSessionId,
    room: Object.hasOwn(detail.meta ?? {}, 'room') };
}

function modelOption(catalog: readonly SessionConfigOption[]) {
  const models = catalog.filter(option => option.category === 'model');
  const option = models[0];
  if (models.length !== 1 || option.type !== 'select' || !option.id || !option.currentValue) return;
  if (catalog.some(other => other !== option && other.id === option.id)) return;
  return option;
}

function choices(option: ModelOption) {
  return option.options.flatMap(item => 'group' in item ? item.options : [item]);
}

function hasUniqueChoice(options: readonly SessionConfigSelectOption[], value: string) {
  return options.filter(choice => choice.value === value).length === 1;
}

// Two helpers on a shared lease cannot attribute interleaved replies to one
// another. Hold only for the operation, never while a selector is displayed.
const active = new WeakMap<CodingAgentAcpClient, Set<string>>();
async function exclusive<T>(client: CodingAgentAcpClient, id: string, operation: () => Promise<T>): Promise<T> {
  const pending = active.get(client) ?? new Set<string>();
  if (pending.has(id)) throw new Error('Session model operation already in progress');
  active.set(client, pending);
  pending.add(id);
  try { return await operation(); }
  finally { pending.delete(id); }
}

/**
 * Borrow a connected `/ws/acp` client (or `lease.client`) until selection
 * finishes. Resume once with the public ID and original cwd. The platform
 * resolves the native binding; persisted models never supply live choices.
 */
export async function discoverSessionModel(client: CodingAgentAcpClient, sessions: Sessions, target: SessionModelTarget): Promise<SessionModelSelector> {
  const { sessionId, signal } = target;
  const connection = client.initializeResponse;
  function checkConnection() {
    signal?.throwIfAborted();
    if (!client.connected || !connection || client.initializeResponse !== connection) {
      throw new Error('Session model attachment interrupted');
    }
  }
  return exclusive(client, sessionId, async () => {
    checkConnection();
    const { room, ...leg } = await binding(sessions, target);
    checkConnection();
    if (client.managedAgentId !== leg.agentId) throw new Error('Expected a managed connection to the selected agent');
    const caps = connection?.agentCapabilities?.sessionCapabilities;
    if (!caps?.resume) throw new Error('Session resume unavailable');
    const { setup } = await sessions.getSetup(sessionId, leg.agentId, room);
    checkConnection();
    if (!setup && !caps.list) throw new Error('Original session cwd unavailable');
    const cwd = setup ? setup.cwd : await client.catalogSessionCwd(sessionId);
    checkConnection();
    if (!cwd?.trim()) throw new Error('Original session cwd unavailable');

    // Use the client's notification-aware catalog, never the bare RPC reply.
    await client.resumeSession(sessionId, { cwd });
    checkConnection();
    const pinned = { ...leg, signal };
    await binding(sessions, pinned);
    checkConnection();
    const option = modelOption(client.sessionConfigOptions(sessionId));
    const advertised = option ? choices(option) : [];
    if (!option || !advertised.length) throw new Error('No models advertised for this session');
    const { id, currentValue } = option;
    function checkedOption(value: string) {
      checkConnection();
      const current = modelOption(client.sessionConfigOptions(sessionId));
      if (!current || current.id !== id || current.currentValue !== currentValue ||
          !hasUniqueChoice(advertised, value) || !hasUniqueChoice(choices(current), value)) {
        throw new Error('Model choices changed or unavailable');
      }
      return current;
    }
    return {
      ...leg, option: structuredClone(option), choices: structuredClone(advertised),
      assertChoice(value) { checkedOption(value); },
      async set(value: string): Promise<ModelOption> {
        return exclusive(client, sessionId, async () => {
          checkedOption(value);
          await binding(sessions, pinned);
          const current = checkedOption(value);
          if (value === currentValue) return structuredClone(current);

          // An unrelated resume can replace the shared catalog during the
          // binding read. Only same-session updates supersede this reply.
          let updated: SessionConfigOption[] | undefined;
          const unsubscribe = client.addUpdateListener(notification => {
            if (notification.sessionId === sessionId && notification.update.sessionUpdate === 'config_option_update') {
              updated = notification.update.configOptions;
            }
          });
          try {
            const reply = await client.setConfigOption(sessionId, id, value);
            checkConnection();
            await binding(sessions, pinned);
            checkConnection();
            const confirmed = modelOption(updated ?? reply.configOptions);
            if (confirmed?.id !== id || confirmed.currentValue !== value || !hasUniqueChoice(choices(confirmed), value)) {
              throw new Error('The agent did not confirm the selected model');
            }
            return structuredClone(confirmed);
          } finally {
            unsubscribe();
          }
        });
      },
    };
  });
}

/** Discover and immediately verify a model selection on the same connection. */
export async function setSessionModel(client: CodingAgentAcpClient, sessions: Sessions, target: SessionModelTarget, value: string): Promise<ModelOption> {
  return (await discoverSessionModel(client, sessions, target)).set(value);
}
