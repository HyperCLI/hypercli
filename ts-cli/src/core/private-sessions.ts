/**
 * The CLI's private-sessions custody and per-session stream state (087).
 *
 * Custody lives under the CLI home (`$HYPER_HOME`, default `~/.hypercli`) as
 * `private-keys.json` (0600) — never under `.hyper`, and never inside the
 * agent sync root. DEKs are never persisted: only the holder's private key
 * set is at rest, and the per-session sender idx (the receiver's
 * strictly-greater rule makes reuse a replay, so the outbound stream
 * position must survive process exits).
 *
 * The Node zeroization honesty is the SDK module's: the DEK necessarily
 * passes through JS in this stack (a local, user-owned process; stated,
 * accepted).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cliConfigDir } from './config-file.js';
import { private_ } from '@hypercli.com/sdk';
import { UsageError } from './errors.js';

const { b64decode, b64encode, checkGeneratedPair, generateKeySet, keySetPublic, getCodec, RecordClass, unwrapDek } = private_;

/** The default custody file: `$HYPER_HOME/private-keys.json` (0600). */
export function cliPrivateKeysPath(): string {
  return join(cliConfigDir(), 'private-keys.json');
}

/** The custody file's on-disk shape (the runner host reads the same scalars). */
interface CustodyRecord {
  version: number;
  sig_sk: string;
  wrap_sk: string;
  view: { members: string[]; p0_generation: number };
  public?: private_.KeySetPublic;
}

export interface PrivateCustody {
  keySet: private_.KeySetPrivate;
  public: private_.KeySetPublic;
  path: string;
}

export function readCustody(path: string): PrivateCustody {
  let record: CustodyRecord;
  try {
    record = JSON.parse(readFileSync(path, 'utf8')) as CustodyRecord;
  } catch {
    throw new UsageError(`could not read the private-keys custody file at ${path}`);
  }
  if (record?.version !== 1 || typeof record.sig_sk !== 'string' || typeof record.wrap_sk !== 'string') {
    throw new UsageError(`unknown custody file shape at ${path} (expected version 1)`);
  }
  const keySet = { sig_sk: b64decode(record.sig_sk), wrap_sk: b64decode(record.wrap_sk) };
  checkGeneratedPair(keySet);
  return { keySet, public: keySetPublic(keySet), path };
}

function writeCustody(path: string, keySet: private_.KeySetPrivate): PrivateCustody {
  const record: CustodyRecord = {
    version: 1,
    sig_sk: b64encode(keySet.sig_sk),
    wrap_sk: b64encode(keySet.wrap_sk),
    view: { members: [], p0_generation: 0 },
    public: keySetPublic(keySet),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Some platforms do not support POSIX permissions.
  }
  return { keySet, public: keySetPublic(keySet), path };
}

/** Load the existing custody, or mint a fresh key set at the path (0600). */
export function ensurePrivateCustody(path: string): { custody: PrivateCustody; minted: boolean } {
  if (existsSync(path)) return { custody: readCustody(path), minted: false };
  return { custody: writeCustody(path, generateKeySet()), minted: true };
}

// ---------------------------------------------------------------------------
// The per-session sender idx (the outbound stream position). Scoped per
// (epoch, sender): a fresh epoch resets to 0; the persisted value only ever
// moves forward, so a crashed turn never replays an idx the receiver saw.
// ---------------------------------------------------------------------------

interface IdxEntry {
  epoch: number;
  nextIdx: number;
}

interface IdxState {
  version: 1;
  sessions: Record<string, IdxEntry>;
}

function idxStatePath(): string {
  return join(cliConfigDir(), 'private-sessions.json');
}

function readIdxState(): IdxState {
  if (!existsSync(idxStatePath())) return { version: 1, sessions: {} };
  try {
    const parsed = JSON.parse(readFileSync(idxStatePath(), 'utf8')) as IdxState;
    if (parsed?.version === 1 && parsed.sessions && typeof parsed.sessions === 'object') {
      return parsed;
    }
  } catch {
    // fall through to the honest reset below
  }
  return { version: 1, sessions: {} };
}

/** The next outbound idx for (session, epoch); a changed epoch starts at 0. */
export function loadNextSenderIdx(sessionId: string, epoch: number): number {
  const entry = readIdxState().sessions[sessionId];
  if (!entry || typeof entry.nextIdx !== 'number' || entry.epoch !== epoch) return 0;
  return Math.max(0, Math.floor(entry.nextIdx));
}

/** Reserve the consumed idx BEFORE the prompt is issued: an idx may be lost
 * to a failed send (a surfaced gap at the receiver), never replayed. */
export function saveNextSenderIdx(sessionId: string, epoch: number, nextIdx: number): void {
  const state = readIdxState();
  state.sessions[sessionId] = { epoch, nextIdx };
  const path = idxStatePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Some platforms do not support POSIX permissions.
  }
}

// ---------------------------------------------------------------------------
// The chat lane over an unlocked session.
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sessionUuidBytes(sessionId: string): Uint8Array {
  if (!UUID_RE.test(sessionId)) {
    throw new UsageError(`private sessions require the platform session UUID (got '${sessionId}')`);
  }
  const hex = sessionId.replace(/-/g, '');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** The explicit not-admitted state: honest, never auto-admission. */
export class PrivateNotAdmittedError extends Error {
  constructor(detail: string) {
    super(
      `this CLI key is registered but not admitted (${detail}). ` +
      'A current holder must wrap the session DEK for this key with private-keys admit or the desktop app; ' +
      'the CLI never admits itself, and the turn is not sent in plaintext.',
    );
    this.name = 'PrivateNotAdmittedError';
  }
}

/** One unlocked private session: the DEK held in memory for this invocation. */
export class PrivateChatLane {
  private constructor(
    readonly sessionId: string,
    readonly epoch: number,
    readonly senderKid: string,
    private readonly dek: Uint8Array,
    private readonly sessionUuid: Uint8Array,
  ) {}

  static open(
    sessionId: string,
    custody: PrivateCustody,
    bag: { state?: string; epoch: number; stanzas: private_.Stanza[] },
  ): PrivateChatLane {
    if (bag.state === 'key_missing') {
      throw new PrivateNotAdmittedError('the session has no keybag yet');
    }
    const own = bag.stanzas.find((stanza) => stanza.recipient_kid === custody.public.wrap_kid);
    if (own === undefined) {
      throw new PrivateNotAdmittedError('the session keybag holds no stanza for this key');
    }
    const sessionUuid = sessionUuidBytes(sessionId);
    // unwrapDek throws its own honest error on a bad stanza.
    const dek = unwrapDek(own, custody.keySet, sessionUuid, bag.epoch);
    return new PrivateChatLane(sessionId, bag.epoch, custody.public.sig_kid, dek, sessionUuid);
  }

  /** Seal one user turn: the blocks become one ciphertext body + the leg
   * record the caller stamps under `_meta` on the prompt. */
  sealPrompt(promptText: string, idx: number, nonce?: Uint8Array): { ciphertext: string; leg: private_.LegRecord } {
    const codec = getCodec(1);
    const plaintext = new TextEncoder().encode(JSON.stringify([{ type: 'text', text: promptText }]));
    return codec.seal(this.dek, {
      sessionUuid: this.sessionUuid,
      wireSessionId: this.sessionId,
      epoch: this.epoch,
      senderKid: this.senderKid,
      idx,
      recordClass: RecordClass.UserTurn,
      identity: {},
    }, plaintext, nonce);
  }

  /** Decrypt one legged agent update (record class 2). The identity half is
   * the row's own visible fields — a closed, content-free set. Detection is
   * keyed solely on the leg record's presence; a body without one never
   * renders. */
  decryptUpdate(leg: private_.LegRecord, update: Record<string, unknown>): unknown {
    const enc = update.enc;
    if (typeof enc !== 'string') {
      throw new Error('a legged update carries no ciphertext body');
    }
    const identity: private_.IdentityHalf = {};
    if (typeof update.sessionUpdate === 'string') identity.kind = update.sessionUpdate;
    if (typeof update.messageId === 'string') identity.messageId = update.messageId;
    if (typeof update.toolCallId === 'string') identity.toolCallId = update.toolCallId;
    if (typeof update.compactionId === 'string') identity.compactionId = update.compactionId;
    if (typeof update.agentId === 'string') identity.agentId = update.agentId;
    const codec = getCodec(leg.v);
    const plaintext = codec.open(this.dek, {
      sessionUuid: this.sessionUuid,
      wireSessionId: this.sessionId,
      leg,
      recordClass: RecordClass.AgentUpdate,
      identity,
    }, b64decode(enc));
    return JSON.parse(new TextDecoder().decode(plaintext));
  }
}
