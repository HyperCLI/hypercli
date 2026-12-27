/**
 * The CLI's private-sessions custody and per-session stream state (v2).
 *
 * Custody lives under the CLI home (`$HYPER_HOME`, default `~/.hypercli`) as
 * `private-keys.json` (0600) — never under `.hyper`, and never inside the
 * agent sync root. The epoch keypair's private half is never persisted:
 * only the holder's private key set is at rest, and the per-session sender
 * idx (the receiver's strictly-greater rule makes reuse a replay, so the
 * outbound stream position must survive process exits).
 *
 * The v2 chat lane: the session sk held in memory for this invocation
 * only, the served roster resolving the leg sender kid (kid→row via the
 * recomputed kid — never a row's declared kid), "unverified, unknown
 * signer" for unresolvable kids (the forgery signal, never a silent
 * skip), and the Ed25519 check never gated on current admission (revoked
 * senders keep verifying — the signature IS the verification).
 *
 * The Node zeroization honesty is the SDK module's: the session sk
 * necessarily passes through JS in this stack (a local, user-owned
 * process; stated, accepted).
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cliConfigDir } from './config-file.js';
import { private_, type KeychainKeybag } from '@hypercli.com/sdk';
import { CliError, UsageError } from './errors.js';

const { b64decode, b64encode, checkGeneratedPair, generateKeySet, keySetPublic,
        getCodec, RecordClass, unwrapSessionKey, confirmEpochKey } = private_;

/** Every CLI bag opener must confirm against the independently served key. */
export function openEpochKey(
  bag: Pick<KeychainKeybag, 'epoch' | 'enc_pk'>,
  own: private_.Stanza,
  keySet: private_.KeySetPrivate,
  sessionUuid: Uint8Array,
): private_.EpochKey {
  if (typeof bag.enc_pk !== 'string' || !bag.enc_pk) {
    throw new CliError('The session keybag is missing its epoch public key.');
  }
  const pk = b64decode(bag.enc_pk);
  const sk = unwrapSessionKey(own, keySet, sessionUuid, bag.epoch);
  confirmEpochKey(sk, pk);
  return { sk, pk };
}

/** The default custody file: `$HYPER_HOME/private-keys.json` (0600). */
export function cliPrivateKeysPath(): string {
  return join(cliConfigDir(), 'private-keys.json');
}

/** The custody file's on-disk shape (the runner host reads the same scalars). */
interface CustodyRecord {
  version: number;
  sig_sk: string;
  wrap_sk: string;
  view: { members: string[]; p0_generation: number; p0_kid?: string | null };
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
    throw new UsageError(`could not read the private custody file at ${path}`);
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
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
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

/** Automatic enrollment may update only the pinned view of this exact custody. */
export function pairingCustody(create: boolean, path = cliPrivateKeysPath()) {
  const custody = create ? ensurePrivateCustody(path).custody : readCustody(path);
  const original = readFileSync(path, 'utf8');
  const record: CustodyRecord = JSON.parse(original);
  const view = record.view;
  const check = () => {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o077)) ||
        record.sig_sk !== b64encode(custody.keySet.sig_sk) || record.wrap_sk !== b64encode(custody.keySet.wrap_sk) ||
        readFileSync(path, 'utf8') !== original) throw new CliError('Private custody is unsafe or changed during pairing.');
  };
  check();
  if (!Array.isArray(view?.members) || view.members.some(kid => typeof kid !== 'string') ||
      !Number.isSafeInteger(view.p0_generation) || view.p0_generation < 0 ||
      (view.p0_kid != null && (typeof view.p0_kid !== 'string' || !view.p0_generation))) {
    throw new CliError('Invalid private custody view.');
  }
  const pins: private_.PinnedView = { members: new Set(view.members),
    p0_generation: view.p0_generation, p0_kid: view.p0_kid ?? undefined };
  const pin = (kid: string) => {
    private_.addMember(pins, kid);
    record.view = { ...pins, members: [...pins.members] };
    const temp = `${path}.${crypto.randomUUID()}`;
    writeFileSync(temp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
    try {
      check();
      renameSync(temp, path);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
  };
  return { ...custody, pins, check, pin };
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
// The chat lane over an unlocked session (v2: the epoch keypair).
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

/** Report missing admission when the session cannot be opened by this device. */
export class PrivateNotAdmittedError extends Error {
  constructor(detail: string) {
    super(
      `this CLI key is registered but not admitted (${detail}). ` +
      'A capable creator self-admits at creation (wrap-first); otherwise a current ' +
      'holder must wrap the session key for this key with hyper private admit, and ' +
      'the turn is not sent in plaintext.',
    );
    this.name = 'PrivateNotAdmittedError';
  }
}

/** The served roster row: a registry key set with its display identity. */
export interface RosterRow {
  key_set_id?: string;
  sig_kid: string;
  sig_pk: string;
  wrap_kid: string;
  wrap_pk: string;
  kind?: string;
  agent_id?: string | null;
  label?: string;
  revoked_at?: string | null;
}

/** The kid→row resolution (the valid() discipline): the row's declared kid
 * is never trusted — the recomputed kid must match; the sender's Ed25519
 * key resolves the signature; unresolvable kids fail loud. */
function resolveSender(roster: RosterRow[], kid: string, agentId?: string):
    { sender: NonNullable<OpenedUpdate['sender']>; sigPk: Uint8Array } | undefined {
  const rows = roster.filter(row => row.sig_kid === kid);
  if (rows.length === 1) {
    const row = rows[0];
    if (row.kind === 'agent' && (!agentId || row.agent_id !== agentId)) return undefined;
    const sigPk = b64decode(row.sig_pk);
    // The kid recheck: kid(sig_pk) must equal the declared kid.
    if (private_.kid(sigPk) !== kid) return undefined;
    return {
      sender: {
        kind: row.kind ?? 'unknown',
        label: row.label ?? 'unknown',
        revoked: row.revoked_at != null,
      },
      sigPk,
    };
  }
  return undefined;
}

/** One decrypted legged update: the content, the signature state, and the
 * resolved sender (a rendering annotation — never a verification gate). */
export interface OpenedUpdate {
  gapped?: boolean;
  content: unknown;
  signed: boolean;
  sender?: { kind: string; label: string; revoked: boolean };
  unresolved?: boolean;
}

/** One unlocked private session: the epoch keypair held in memory for this
 * invocation, plus the served roster the signed rows resolve against. */
export class PrivateChatLane {
  private readonly streams = new Map<string, { high: number; nonces: Set<string> }>();
  private constructor(
    readonly sessionId: string,
    readonly epoch: number,
    readonly senderKid: string,
    private readonly key: private_.EpochKey,
    private readonly sigSk: Uint8Array,
    private readonly sessionUuid: Uint8Array,
    private readonly roster: RosterRow[],
  ) {}

  static open(
    sessionId: string,
    custody: PrivateCustody,
    bag: KeychainKeybag,
    roster: private_.HistoryContext['roster'],
    pins: private_.PinnedView = private_.newView(),
  ): PrivateChatLane {
    if (bag.state === 'key_missing') {
      throw new PrivateNotAdmittedError('the session has no keybag yet');
    }
    const own = bag.stanzas.find((stanza) => stanza.recipient_kid === custody.public.wrap_kid);
    if (own === undefined) {
      throw new PrivateNotAdmittedError('the session keybag holds no stanza for this key');
    }
    const sessionUuid = sessionUuidBytes(sessionId);
    const key = private_.openCurrentEpochKey({ sessionId, bag, holder: custody.keySet, roster, pins });
    return new PrivateChatLane(sessionId, bag.epoch, custody.public.sig_kid,
      key, custody.keySet.sig_sk, sessionUuid, [...roster]);
  }

  sealGoal(objective: string, idx: number) {
    return getCodec(2).seal(this.key, {
      sessionUuid: this.sessionUuid, wireSessionId: this.sessionId, epoch: this.epoch,
      senderKid: this.senderKid, idx, recordClass: RecordClass.UserTurn, identity: { kind: 'goal' },
      signature: { kind: 'signed', sigSk: this.sigSk },
    }, new TextEncoder().encode(objective));
  }

  openGoal(record: { leg: private_.LegRecord; ciphertext: string }): string {
    const leg = private_.legRecord(record.leg);
    const resolved = resolveSender(this.roster, leg.sender);
    if (leg.v !== 2 || leg.epoch !== this.epoch || leg.idx >= 2 ** 20 || !resolved
        || resolved.sender.revoked || !['app', 'cli'].includes(resolved.sender.kind)) {
      throw new Error('Invalid private goal signer or epoch');
    }
    const opened = getCodec(2).open(this.key, {
      sessionUuid: this.sessionUuid, wireSessionId: this.sessionId, leg,
      recordClass: RecordClass.UserTurn, identity: { kind: 'goal' },
    }, b64decode(record.ciphertext), resolved.sigPk);
    const objective = new TextDecoder('utf-8', { fatal: true }).decode(opened.plaintext);
    if (!opened.signed || !objective.trim() || objective.includes('\0') || objective.length > 4000) {
      throw new Error('Invalid private goal');
    }
    return objective;
  }

  /** Seal one user turn — SIGNED by this custody's Ed25519 half (the
   * user-turn final granularity): the prompt blocks become one record body
   * + the leg record the caller stamps under `_meta`. */
  sealPrompt(promptText: string, idx: number, nonce?: Uint8Array): { ciphertext: string; leg: private_.LegRecord } {
    const codec = getCodec(2);
    const plaintext = new TextEncoder().encode(JSON.stringify([{ type: 'text', text: promptText }]));
    return codec.seal(this.key, {
      sessionUuid: this.sessionUuid,
      wireSessionId: this.sessionId,
      epoch: this.epoch,
      senderKid: this.senderKid,
      idx,
      recordClass: RecordClass.UserTurn,
      identity: {},
      signature: { kind: 'signed', sigSk: this.sigSk },
      ...(nonce !== undefined ? { seed: { nonce, ikmE: crypto.getRandomValues(new Uint8Array(32)) } } : {}),
    }, plaintext);
  }

  /** Decrypt one legged agent update: the unsigned delta opens as unsigned
   * (surfaced, never rendered as verified); the signed item final verifies
   * against the resolved sender key. An unresolvable kid on a signed row
   * fails LOUD — "unverified, unknown signer". */
  decryptUpdate(input: private_.LegRecord, update: Record<string, unknown>, agentId?: string): OpenedUpdate {
    const leg = private_.legRecord(input);
    if (leg.epoch !== this.epoch || leg.idx >= 2 ** 20) throw new Error('Invalid live epoch or record index');
    const previous = this.streams.get(leg.sender);
    if (previous && (leg.idx <= previous.high || previous.nonces.has(leg.n))) throw new Error('Repeated private update');
    const enc = update.enc;
    if (typeof enc !== 'string') {
      throw new Error('a legged update carries no ciphertext body');
    }
    const identity = private_.updateIdentity(update);
    if (!identity.kind || (agentId && identity.agentId && identity.agentId !== agentId)) throw new Error('Invalid private update identity');
    const codec = getCodec(leg.v);
    const body = b64decode(enc);
    const resolved = resolveSender(this.roster, leg.sender, agentId);
    const context = { sessionUuid: this.sessionUuid, wireSessionId: this.sessionId, leg,
      recordClass: RecordClass.AgentUpdate, identity };
    let opened;
    // Both carriages authenticate the complete body. Only a verified
    // signature can contribute sender attribution.
    try {
      opened = codec.open(this.key, context, body);
    } catch (error) {
      if (!resolved) {
        if (body.length < 32 + 16 + 64) throw error;
        return { content: null, signed: false, unresolved: true };
      }
      opened = codec.open(this.key, context, body, resolved.sigPk);
    }
    const content = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(opened.plaintext));
    if (!content || typeof content !== 'object' || Array.isArray(content) ||
        JSON.stringify(private_.updateIdentity(content)) !== JSON.stringify(identity)) {
      throw new Error('Invalid private update identity');
    }
    const gapped = previous !== undefined && leg.idx > previous.high + 1;
    const nonces = previous?.nonces ?? new Set<string>();
    nonces.add(leg.n);
    this.streams.set(leg.sender, { high: leg.idx, nonces });
    return { content, signed: opened.signed, sender: opened.signed ? resolved?.sender : undefined, gapped };
  }
}
