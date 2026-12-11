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

export const canonicalUuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

function decodeSegment(encoded: string): string {
  const decoded = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
  if (!encoded || btoa(decoded).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== encoded) {
    throw new Error('Invalid base64url');
  }
  return decoded;
}

function decodeObject(segment: string): Record<string, unknown> {
  const text = decodeSegment(segment);
  const value = JSON.parse(text);
  // The publisher emits compact ASCII JSON. Don't transport hidden duplicate fields.
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== text) {
    throw new Error('Invalid grant object');
  }
  return value;
}

/** Transport allowlist only. The native publisher authenticates the signature. */
export class ConnectGrant {
  readonly #token: string;
  readonly #expires: number;
  private constructor(token: string, expires: number) {
    this.#token = token;
    this.#expires = expires;
  }

  static parse(token: string, target: number): ConnectGrant {
    try {
      if (token.length > 1024) throw new Error();
      const parts = token.split('.');
      if (parts.length !== 3 || parts[2].length !== 43 || decodeSegment(parts[2]).length !== 32) throw new Error();
      const header = decodeObject(parts[0]);
      const claims = decodeObject(parts[1]);
      const now = Math.floor(Date.now() / 1000);
      if (header.alg !== 'HS256' || Object.keys(header).some(key => key !== 'alg' && key !== 'typ') ||
        ('typ' in header && header.typ !== 'JWT') ||
        Object.keys(claims).length !== 5 || claims.op !== 'connect' || claims.port !== target ||
        typeof claims.sub !== 'string' || !claims.sub.startsWith('agent:') || !canonicalUuid.test(claims.sub.slice(6)) ||
        typeof claims.jti !== 'string' || !canonicalUuid.test(claims.jti) ||
        typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp) || claims.exp <= now || claims.exp > now + 360) {
        throw new Error();
      }
      return new ConnectGrant(token, claims.exp * 1000);
    } catch { throw new Error('Invalid host approval'); } // Never propagate parser input.
  }

  attach(url: URL) {
    const remaining = this.#expires - Date.now();
    if (remaining <= 0 || remaining > 360000) throw new HostUnavailableError();
    url.searchParams.set('token', this.#token);
  }
}

export function relayUrl(options: RelayOptions, channel: 'control' | 'streams', approval?: ConnectGrant) {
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
    approval.attach(url);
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
  #grants = new WeakMap<ApprovedHostConnect, { host: string; target: number; approval: ConnectGrant; expires: number }>();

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
      const approval = ConnectGrant.parse(frame.approval, target);
      const receipt = Object.freeze({ choice, requestId, exposure: frame.exposure });
      this.#grants.set(receipt, { host, target, approval, expires: globalThis.performance.now() + Math.min(frame.ttl_ms, 300000) });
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
    return { approval: grant.approval, target: grant.target, selector: { name: grant.host, exposure: receipt.exposure,
      operation: { kind: 'connect', port: grant.target } } };
  }
}
