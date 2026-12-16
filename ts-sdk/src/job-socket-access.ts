/**
 * Bearer dialing for Director's job client sockets.
 *
 * The credential is the client's own API key (an account JWT works exactly
 * the same way), carried as `?token=` on the socket URL. Director verifies it
 * locally and asks Backend one check call; there is no mint round-trip, no
 * ticket and no job_key.
 *
 * The credential never rides plaintext `ws://` unless the client is itself
 * configured with a plain-http base: a `ws://` Director base is only ever
 * derived from an `http://` API base, so a `wss://`-only client never dials
 * plaintext.
 *
 * Browser-safe: nothing here needs Node.
 */
import type { HTTPClient } from './http.js';

export interface SocketTarget {
  url: string;
}

/** A Director refusal/close received before the socket opened. */
export class JobSocketCloseError extends Error {
  constructor(
    public readonly code: number,
    public readonly reason: string,
  ) {
    super(`WebSocket closed before it opened with code ${code}${reason ? `: ${reason}` : ''}`);
    this.name = 'JobSocketCloseError';
  }
}

/** Append the bearer credential as `?token=` (or `&token=` after an existing query). */
export function bearerSocketUrl(wsBase: string, path: string, credential: string, apiBase: string): string {
  if (!credential) {
    throw new Error('a bearer credential is required to dial a job client socket');
  }
  if (wsBase.startsWith('ws://') && !apiBase.trim().startsWith('http://')) {
    throw new Error('refusing to send the bearer credential over plaintext ws://');
  }
  const separator = path.includes('?') ? '&' : '?';
  return `${wsBase}${path}${separator}token=${encodeURIComponent(credential)}`;
}

/** Open the socket for a target. */
export function openSocket<T>(
  Socket: new (url: string, protocols?: string | string[]) => T,
  target: SocketTarget,
): T {
  return new Socket(target.url);
}

/** Director's public base for a client: its HTTP base with a WebSocket scheme and without the /api suffix. */
export function productWsBase(http: HTTPClient): string {
  return http.base.replace('https://', 'wss://').replace('http://', 'ws://').replace(/\/api$/, '');
}

/** The credential this client authenticates with (the HTTPClient's bearer). */
export function clientCredential(http: HTTPClient): string {
  const credential = http.credential;
  if (typeof credential !== 'string' || !credential) {
    throw new Error('the client has no credential to dial a job client socket with');
  }
  return credential;
}
