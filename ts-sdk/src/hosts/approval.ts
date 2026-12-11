/**
 * Publisher-local approval mint/verify pair for interactive host access.
 *
 * The signing key exists only for the lifetime of one publisher connection.
 * It is held in a private field of {@link ApprovalSigner} and never serializes
 * into grants, tokens or frames. Only the publisher can validate a signature,
 * which is why the transport-side {@link ConnectGrant} check remains allowlist
 * only.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { canonicalUuid } from './interactive.js';
import type { HostResource } from './operation.js';

/** Wire form of a prepared (resolved) operation: what the owner signed. */
export type PreparedOperation =
  | { kind: 'connect'; port: number }
  | { kind: 'exec'; argv: string[]; cwd: string; timeout: number; piped_stdin: boolean };

/** Publisher-retained approval state. No signing key material inside. */
export interface ApprovalGrant {
  nonce: string;
  agent: string;
  requested: HostResource;
}

export interface ApprovalNotice {
  agent: string;
  handle: string;
  sessionId: string;
  requestId: string;
  operation: HostResource;
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf-8').toString('base64url');
}

function decodeSegment(segment: string): Record<string, unknown> {
  const text = Buffer.from(segment, 'base64url').toString('utf-8');
  const value = JSON.parse(text);
  // The mint emits compact canonical JSON. Don't transport hidden duplicate fields.
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== text) {
    throw new Error('Invalid approval claims');
  }
  return value as Record<string, unknown>;
}

/** The exact claim set minted over a prepared operation. */
function approvalClaims(agent: string, prepared: PreparedOperation, nonce: string, exp: number): Record<string, unknown> {
  const { kind, ...operation } = prepared;
  return { ...operation, op: kind, sub: `agent:${agent}`, exp, jti: nonce };
}

export function deepEqualValues(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((item, index) => deepEqualValues(item, right[index]));
  }
  if (Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every(key => key in right && deepEqualValues((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

export class ApprovalSigner {
  /** HS256 signing key; private and never serialized. */
  readonly #key = randomBytes(32);

  /**
   * Mint one approval token over the prepared (resolved) operation. The
   * requested operation travels only through the retained grant; the signed
   * plan is the exact one that will be served.
   */
  mint(notice: ApprovalNotice, prepared: PreparedOperation): { grant: ApprovalGrant; token: string } {
    const grant: ApprovalGrant = {
      nonce: randomUUID(),
      agent: notice.agent,
      requested: notice.operation,
    };
    const header = { alg: 'HS256', typ: 'JWT' };
    const claims = approvalClaims(grant.agent, prepared, grant.nonce, Math.floor(Date.now() / 1000) + 300);
    const signingInput = `${encodeSegment(header)}.${encodeSegment(claims)}`;
    const signature = createHmac('sha256', this.#key).update(signingInput).digest('base64url');
    return { grant, token: `${signingInput}.${signature}` };
  }

  /**
   * Verify a relay-authenticated claim frame against the retained grant and
   * prepared operation. Returns the absolute expiry (ms) on success, or null
   * when the claim does not authorize this offer. Never throws on attacker
   * input.
   */
  verify(grant: ApprovalGrant, prepared: PreparedOperation, frame: Record<string, unknown>): number | null {
    try {
      const agent = textField(frame.agent);
      if (agent !== grant.agent) return null;
      const requested = resourceFromClaim(frame.operation);
      if (!requested || !deepEqualValues(requested, grant.requested)) return null;
      const token = typeof frame.approval === 'string' ? frame.approval : '';
      if (token.length > 1024) return null;
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const expectedSignature = createHmac('sha256', this.#key).update(`${parts[0]}.${parts[1]}`).digest('base64url');
      if (expectedSignature !== parts[2] || parts[2].length !== 43) return null;
      const header = decodeSegment(parts[0]);
      if (header.alg !== 'HS256' || Object.keys(header).some(key => key !== 'alg' && key !== 'typ')
        || ('typ' in header && header.typ !== 'JWT')) return null;
      const claims = decodeSegment(parts[1]);
      const exp = typeof claims.exp === 'number' && Number.isSafeInteger(claims.exp) ? claims.exp : null;
      const now = Math.floor(Date.now() / 1000);
      if (exp === null || exp <= now) return null;
      if (!deepEqualValues(claims, approvalClaims(agent, prepared, grant.nonce, exp))) return null;
      return exp * 1000;
    } catch {
      return null;
    }
  }
}

function textField(value: unknown): string {
  if (typeof value !== 'string' || !canonicalUuid.test(value)) throw new Error('bad identifier');
  return value;
}

function resourceFromClaim(value: unknown): HostResource | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value as Record<string, unknown>).some(key => !['kind', 'argv', 'cwd', 'timeout', 'piped_stdin', 'port'].includes(key))) return null;
  const kind = (value as Record<string, unknown>).kind;
  if (kind === 'connect') {
    const port = (value as Record<string, unknown>).port;
    return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
      ? { kind: 'connect', port }
      : null;
  }
  if (kind === 'exec') {
    const { argv, cwd, timeout, piped_stdin } = (value as Record<string, unknown>);
    if (!Array.isArray(argv) || argv.some(a => typeof a !== 'string')) return null;
    if (typeof cwd !== 'string' && cwd !== undefined) return null;
    if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1)) return null;
    if (piped_stdin !== undefined && typeof piped_stdin !== 'boolean') return null;
    if (Object.keys(value as Record<string, unknown>).some(key => !['kind', 'argv', 'cwd', 'timeout', 'piped_stdin'].includes(key))) return null;
    return {
      kind: 'exec',
      argv: argv as string[],
      ...(cwd === undefined ? {} : { cwd: cwd as string }),
      ...(timeout === undefined ? {} : { timeout: timeout as number }),
      ...(piped_stdin === undefined ? {} : { piped_stdin: piped_stdin as boolean }),
    };
  }
  return null;
}
