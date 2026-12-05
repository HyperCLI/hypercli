export interface RelayOptions { baseUrl: string | URL; bearer: string }
export interface RuntimeOptions extends RelayOptions { proof: string }
export interface HostConnectRequest { host: string; port: number; targetSessionId: string; requestId: string }
export interface ApprovedHostConnect { readonly choice: 'approved'; readonly requestId: string; readonly exposure: string }
export type HostConnectChoice = ApprovedHostConnect |
  { choice: 'declined' | 'expired' | 'unavailable'; requestId: string };

export class HostUnavailableError extends Error {
  constructor() { super('Host resource unavailable'); this.name = 'HostUnavailableError'; }
}

export function port(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new RangeError('Invalid TCP port');
  return value;
}

export function relayUrl(options: RelayOptions, channel: 'control' | 'streams', approval?: string) {
  let url: URL;
  try { url = new URL(options.baseUrl); } catch { throw new Error('Invalid host relay URL'); }
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) {
    throw new Error('Host relay requires WSS or a loopback test endpoint');
  }
  if (!options.bearer || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid host relay configuration');
  }
  url.pathname = `${url.pathname.replace(/\/$/, '')}/hosts/${channel}`;
  if (approval !== undefined) {
    if (channel !== 'control') throw new Error('Approval requires host control');
    url.searchParams.set('token', approval);
  }
  return url;
}

type Fields = Record<string, unknown>;
export function controlMessage(text: string): Fields {
  try {
    const value = JSON.parse(text);
    if (value && typeof value.type === 'string') return value;
  } catch { /* Parser messages may contain raw frame contents. */ }
  throw new Error('Invalid host control message');
}

interface AskChannel { event(ms: number): Promise<Fields>; close(): void }

/** Private per-runtime state. The public receipt is an identity key, never a bearer. */
export class ConnectApprovals {
  #grants = new WeakMap<ApprovedHostConnect, { host: string; target: number; token: string; expires: number }>();

  async ask({ host, port: target, targetSessionId, requestId }: HostConnectRequest,
    dial: (fields: Fields) => AskChannel): Promise<HostConnectChoice> {
    const channel = dial({ type: 'ask', name: host, session_id: targetSessionId, request_id: requestId,
      operation: { kind: 'connect', port: port(target) } });
    try {
      const frame = await channel.event(130000); // Relay default owner decision window: 120s.
      if (frame.type === 'unavailable') return { choice: 'unavailable', requestId };
      if (frame.type !== 'choice' || frame.request_id !== requestId) throw new Error('Unexpected host choice');
      const choice = frame.choice;
      if (choice === 'declined' || choice === 'expired' || choice === 'unavailable') return { choice, requestId };
      if (choice !== 'approved' || typeof frame.exposure !== 'string' ||
        !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(frame.exposure) ||
        typeof frame.approval !== 'string' || !frame.approval || typeof frame.ttl_ms !== 'number' ||
        !Number.isSafeInteger(frame.ttl_ms) || frame.ttl_ms <= 0) throw new Error('Invalid host approval');
      const receipt = Object.freeze({ choice, requestId, exposure: frame.exposure });
      this.#grants.set(receipt, { host, target, token: frame.approval, expires: globalThis.performance.now() + Math.min(frame.ttl_ms, 300000) });
      return receipt;
    } catch (error) {
      if (error instanceof HostUnavailableError) return { choice: 'unavailable', requestId };
      throw error;
    } finally { channel.close(); }
  }

  take(receipt: ApprovedHostConnect) {
    const grant = this.#grants.get(receipt);
    this.#grants.delete(receipt); // Before any dial/await, including failed attempts.
    if (!grant || grant.expires <= globalThis.performance.now()) throw new HostUnavailableError();
    return { token: grant.token, target: grant.target, selector: { name: grant.host, exposure: receipt.exposure,
      operation: { kind: 'connect', port: grant.target } } };
  }
}
