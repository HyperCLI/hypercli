/**
 * The private-sessions keychain surface (087): the typed, construction-only
 * client lane over the Backend's verifier-and-store routes. The Backend never
 * holds a wrap private key; nothing here derives, wraps, or decrypts — the
 * crypto lives in `private/` and in the holders' own processes.
 *
 * Surfaces: `POST /keys/register` (a public key set with its proof of
 * possession), `GET /keys` (the audit view, public halves included so a
 * first bag-writer can discover recipients), `GET|PUT
 * /sessions/{id}/keybag[/{epoch}]` (the client-lane bag read and write),
 * `DELETE /keys/{key_set_id}` (the per-key revocation), `POST /keys/reset`
 * (the account-level generation burn), and `POST /keys/pairing` (the
 * recorded pairing admission — the ceremony's signed body, posted verbatim
 * and composed by nobody here).
 *
 * Admission is DERIVED, never stored on this client: `pendingAdmissions`
 * composes the audit view with a session's bag on demand — there is no
 * durable client-side admission queue.
 */
import type { HTTPClient } from './http.js';
import type { KeySetPublic } from './private/keys.js';
import { isKeychainTimestamp } from './private/timestamp.js';

/** One bag stanza exactly as the Backend serves and stores it (all ciphertext). */
export interface KeychainStanza {
  recipient_kid: string;
  kem: string;
  enc: string;
  ct: string;
  wrapped_by: string;
  wrapped_at: number;
  sig: string;
}

/** The stanza write shape (the sig is the wrapper's stanza-bytes signature). */
export interface KeychainStanzaWrite {
  recipient_kid: string;
  kem: string;
  enc: string;
  ct: string;
  wrapped_by: string;
  sig: string;
}

/** One registered key-set row of the audit view. The public halves are
 * public-key material only; private halves never leave the holder. */
export interface KeychainKeySetView {
  generation_uid?: string;
  sig_alg?: string;
  wrap_alg?: string;
  key_set_id: string;
  kind: 'recovery' | 'app' | 'cli' | 'runner' | 'agent' | (string & {});
  agent_id?: string | null;
  label: string;
  sig_kid: string;
  sig_pk: string;
  wrap_kid: string;
  wrap_pk: string;
  runner_id: string | null;
  created_at: string;
  revoked_at: string | null;
  p0: boolean;
  p0_generation: number;
}

/** One generation anchor of the user's keychain. */
export interface KeychainGenerationView {
  generation: number;
  uid: string;
  created_at: string;
  invalidated_at: string | null;
}

/** One recorded pairing admission (consumed at the applicant's register). */
export interface KeychainPairingAdmissionView {
  /** Older registries omit these fields. Historical signatures cannot be recovered. */
  applicant_sig_pk?: string | null;
  applicant_wrap_pk?: string | null;
  admission_sig?: string | null;
  pairing_id: string;
  admitter_sig_kid: string;
  applicant_sig_kid: string;
  applicant_wrap_kid: string;
  sas_digits: string;
  created_at: string;
  consumed_at: string | null;
}

export interface PairingExchange {
  public: string;
  commitment: string;
  key_set?: KeySetPublic | null;
}

export interface PairingIntent {
  pairing_id: string;
  label: string | null;
  exchange_line: PairingExchange & { key_set: KeySetPublic };
  /** Older registries returned only the expiry. */
  created_at?: string;
  announced_at?: string;
  expires_at: string;
}

export type PairingStatus = { pairing_id: string; account: string; applicant: KeySetPublic } & (
  { response: PairingExchange | null } |
  { sas_digits: string; consumed: boolean; runner_id: string | null }
);

const pairingWrite = { singleTransmission: true, trace: false } as const;
const pairingRead = { trace: false, redirect: 'error', retries: 1, cache: 'no-store' } as const;

type PairingReply = { applicant: PairingIntent['exchange_line']; response: PairingExchange };

function pairingPath(id: string, action: 'response' | 'cancel' | 'dismiss'): string {
  if (!/^[\da-f]{8}-[\da-f]{4}-808[78]-[\da-f]{4}-[\da-f]{12}$/i.test(id)) {
    throw new Error('Invalid automatic pairing ID.');
  }
  return `/keys/pairing/${id}/${action}`;
}

export interface KeychainSessionMemberView {
  sig_kid: string;
  wrap_kid: string;
  kind: string;
  label: string;
  state: 'admitted' | 'stanza_missing' | 'revoked';
  stanza_epochs: number[];
}

/** Stanza history reported by the registry, independent of local trust and key custody. */
export interface KeychainSessionInventoryView {
  session_id: string;
  epoch: number;
  members: KeychainSessionMemberView[];
}

/** An explicit request from a device missing its current stanza. */
export interface KeychainHealIntentView {
  session_id: string;
  asker_sig_kid: string;
  created_at: string;
  announced_at: string;
  expires_at: string;
}

/** `GET /keys` — older registries may omit session inventories and heal requests. */
export interface KeychainAuditView {
  account?: string;
  key_sets: KeychainKeySetView[];
  generations: KeychainGenerationView[];
  pairing_admissions: KeychainPairingAdmissionView[];
  pairing_intents?: PairingIntent[];
  session_inventories?: KeychainSessionInventoryView[];
  heal_intents?: KeychainHealIntentView[];
}

/** `POST /keys/register` body inputs. `admissionSig` is the Ed25519 proof of
 * possession over `"hypercli/pop/v1" ‖ sig_pk ‖ wrap_pk` (see
 * `private_`'s `proofOfPossession`). */
export interface KeychainRegisterOptions {
  first_use?: true;
  kind: 'app' | 'cli' | 'runner' | 'agent' | (string & {});
  label: string;
  sig_kid: string;
  sig_pk: string;
  wrap_kid: string;
  wrap_pk: string;
  admission_sig: string;
  runner_id?: string;
  pairing_id?: string;
}

/** `POST /keys/register` response. */
export interface KeychainRegisterResult {
  key_set_id: string;
  generation: number;
  p0: boolean;
  p0_generation: number;
  superseded: string[];
}

/** `POST /keys/reset` receipt: the burned generation and the next one. */
export interface KeychainResetResult {
  reset: boolean;
  invalidated_generation: number;
  next_generation: number;
}

/** `POST /keys/pairing` body: the admitter's signed admission exactly as
 * the ceremony produced it. The SAS is compared by the HUMANS running the
 * two ceremony processes; the applicant material and the admission
 * signature are composed by the admitter's ceremony — never here. */
export interface KeychainPairingAdmissionWrite {
  pairing_id: string;
  sas_code: string;
  admitter_sig_kid: string;
  applicant: KeySetPublic;
  admission_sig: string;
}

/** `POST /keys/pairing` response: the registry's receipt for the recorded
 * admission (`consumed` stays false until the applicant's register
 * consumes it). */
export interface KeychainPairingRecordResult {
  pairing_id: string;
  consumed: boolean;
}

/**
 * `GET /sessions/{id}/keybag` — the session's current bag. `state` is the
 * honest `key_missing` marker when no bag exists yet (the session waits for
 * an admission wrap; never a silent empty).
 */
export interface KeychainKeybag {
  sessionId: string;
  epoch: number;
  state?: 'key_missing';
  enc_v: number;
  /** The epoch-keyed session public key (v2): served beside the stanzas on
   * both fetch lanes after first wrap or re-key. A populated v2 bag
   * requires this key for confirmation; key_missing has no key yet. */
  enc_pk?: string;
  stanzas: KeychainStanza[];
}

/** `PUT /sessions/{id}/keybag/{epoch}` body. The epoch public key rides
 * the FIRST wrap and the re-key (INSERT-only; same-epoch admissions carry
 * no pk). */
export interface KeychainKeybagWrite {
  enc_v?: number;
  enc_pk?: string;
  stanzas: KeychainStanzaWrite[];
}

/** One derived pending admission: an active registered key set that holds no
 * stanza in the given session's current bag. Derived on demand from the
 * audit view (plus the bag, when a session is named) — never a stored queue,
 * never agent state.
 */
export interface KeychainPendingAdmission {
  key_set_id: string;
  kind: string;
  label: string;
  sig_kid: string;
  sig_pk: string;
  wrap_kid: string;
  wrap_pk: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function stringField(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  return typeof value === 'string' ? value : '';
}

function nullableString(value: unknown): string | null {
  if (value === null || typeof value === 'string') return value;
  throw new Error('Invalid pairing evidence.');
}

function auditRows(row: Record<string, unknown>, field: keyof KeychainAuditView): unknown[] | undefined {
  if (!(field in row)) return undefined;
  const rows = row[field];
  if (!Array.isArray(rows)) throw new Error(`Invalid keychain collection: ${field}.`);
  return rows;
}

function intentString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function intentTimestamp(value: unknown): string {
  // Keep the wire string, including its original offset and sub-millisecond digits.
  if (!isKeychainTimestamp(value, 'optional')) {
    throw new Error('Invalid keychain intent timestamp.');
  }
  return value;
}

function isApplicantExchange(value: unknown): value is PairingIntent['exchange_line'] {
  const line = asRecord(value);
  const keys = asRecord(line.key_set);
  return [line.public, line.commitment, keys.sig_kid, keys.sig_pk, keys.wrap_kid, keys.wrap_pk].every(intentString);
}

function pairingIntentFromWire(data: unknown): PairingIntent {
  const row = asRecord(data);
  const { pairing_id, label = null, exchange_line } = row;
  if (!intentString(pairing_id) || (label !== null && typeof label !== 'string') || !isApplicantExchange(exchange_line)) {
    throw new Error('Invalid pairing intent.');
  }
  return {
    pairing_id, label, exchange_line,
    ...('created_at' in row ? { created_at: intentTimestamp(row.created_at) } : {}),
    ...('announced_at' in row ? { announced_at: intentTimestamp(row.announced_at) } : {}),
    expires_at: intentTimestamp(row.expires_at),
  };
}

function healIntentFromWire(data: unknown): KeychainHealIntentView {
  const { session_id, asker_sig_kid, created_at, announced_at, expires_at } = asRecord(data);
  if (!intentString(session_id) || !intentString(asker_sig_kid)) throw new Error('Invalid heal intent.');
  return {
    session_id, asker_sig_kid,
    created_at: intentTimestamp(created_at),
    announced_at: intentTimestamp(announced_at),
    expires_at: intentTimestamp(expires_at),
  };
}

function inventoryFromWire(data: unknown): KeychainSessionInventoryView {
  const row = asRecord(data);
  if (typeof row.epoch !== 'number' || !Number.isSafeInteger(row.epoch) || !Array.isArray(row.members)) {
    throw new Error('Invalid session inventory.');
  }
  return {
    session_id: stringField(row, 'session_id'),
    epoch: row.epoch,
    members: row.members.map((item): KeychainSessionMemberView => {
      const member = asRecord(item);
      const { state, stanza_epochs } = member;
      if ((state !== 'admitted' && state !== 'stanza_missing' && state !== 'revoked') ||
          !Array.isArray(stanza_epochs) || !stanza_epochs.every(Number.isSafeInteger)) {
        throw new Error('Invalid session inventory member.');
      }
      return {
        sig_kid: stringField(member, 'sig_kid'),
        wrap_kid: stringField(member, 'wrap_kid'),
        kind: stringField(member, 'kind'),
        label: stringField(member, 'label'),
        state,
        stanza_epochs: [...stanza_epochs],
      };
    }),
  };
}

function keySetFromWire(data: unknown, scoped: boolean): KeychainKeySetView {
  const row = asRecord(data);
  if (row.kind === 'agent' ? (typeof row.agent_id !== 'string' ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(row.agent_id) ||
      row.runner_id !== null || row.p0 !== false) : row.agent_id != null) {
    throw new Error('Invalid agent key binding.');
  }
  if (scoped && (typeof row.p0 !== 'boolean' || (row.runner_id !== null && !stringField(row, 'runner_id')))) {
    throw new Error('Invalid key set role.');
  }
  if (row.revoked_at !== null && typeof row.revoked_at !== 'string') {
    throw new Error('Invalid key set revocation status.');
  }
  return {
    ...('sig_alg' in row ? { sig_alg: stringField(row, 'sig_alg') } : {}),
    ...('wrap_alg' in row ? { wrap_alg: stringField(row, 'wrap_alg') } : {}),
    key_set_id: stringField(row, 'key_set_id'),
    ...(typeof row.generation_uid === 'string' ? { generation_uid: row.generation_uid } : {}),
    kind: stringField(row, 'kind'),
    label: stringField(row, 'label'),
    sig_kid: stringField(row, 'sig_kid'),
    sig_pk: stringField(row, 'sig_pk'),
    wrap_kid: stringField(row, 'wrap_kid'),
    wrap_pk: stringField(row, 'wrap_pk'),
    runner_id: stringField(row, 'runner_id') || null,
    ...('agent_id' in row ? { agent_id: row.agent_id as string | null } : {}),
    created_at: stringField(row, 'created_at'),
    revoked_at: row.revoked_at,
    p0: row.p0 === true,
    p0_generation: Number.isSafeInteger(row.p0_generation) ? row.p0_generation as number : 0,
  };
}

function stanzaFromWire(data: unknown): KeychainStanza {
  const row = asRecord(data);
  if (!['recipient_kid', 'kem', 'enc', 'ct', 'wrapped_by', 'sig'].every(key => stringField(row, key)) ||
      typeof row.wrapped_at !== 'number' || !Number.isSafeInteger(row.wrapped_at)) {
    throw new Error('Invalid keybag stanza.');
  }
  return {
    recipient_kid: stringField(row, 'recipient_kid'),
    kem: stringField(row, 'kem'),
    enc: stringField(row, 'enc'),
    ct: stringField(row, 'ct'),
    wrapped_by: stringField(row, 'wrapped_by'),
    wrapped_at: row.wrapped_at,
    sig: stringField(row, 'sig'),
  };
}

export class KeychainAPI {
  constructor(private http: HTTPClient) {}

  /** Check the original envelope before projecting fields: only an explicit
   * key_missing response with no public key or stanzas permits bootstrap. */
  static validateKeybagEnvelope(sessionId: string, data: unknown):
    asserts data is Omit<KeychainKeybag, 'stanzas'> & { stanzas: unknown[] } {
    const row = asRecord(data);
    if (!sessionId || row.sessionId !== sessionId || row.enc_v !== 2 ||
        typeof row.epoch !== 'number' || !Number.isInteger(row.epoch) || row.epoch < 1 || row.epoch > 0xffffffff ||
        !Array.isArray(row.stanzas)) {
      throw new Error('Invalid session, epoch, version or stanzas in the current keybag.');
    }
    if (row.state === 'key_missing') {
      if (row.stanzas.length || 'enc_pk' in row) throw new Error('Inconsistent key_missing keybag.');
    } else {
      // Revoking the last recipient removes its stanza but leaves the epoch key.
      if ('state' in row) throw new Error('Invalid current keybag state.');
      if (!stringField(row, 'enc_pk')) throw new Error('The session keybag is missing its epoch public key.');
    }
  }

  /**
   * Register a public key set with its proof of possession. Construction
   * only: the SDK builds the request; validation, generation anchoring and
   * placement supersession stay with the Backend.
   */
  async register(options: KeychainRegisterOptions): Promise<KeychainRegisterResult> {
    if (options.kind === 'agent' && (options.first_use || options.runner_id != null ||
        options.pairing_id != null || 'agent_id' in options)) throw new Error('Invalid runtime registration');
    const payload: Record<string, unknown> = {
      kind: options.kind,
      label: options.label,
      sig_kid: options.sig_kid,
      sig_pk: options.sig_pk,
      wrap_kid: options.wrap_kid,
      wrap_pk: options.wrap_pk,
      admission_sig: options.admission_sig,
    };
    if (options.runner_id !== undefined) payload.runner_id = options.runner_id;
    if (options.pairing_id !== undefined) payload.pairing_id = options.pairing_id;
    if (options.first_use) payload.first_use = true;
    const data = options.pairing_id === undefined && !options.first_use
      ? await this.http.post('/keys/register', payload)
      : await this.http.post('/keys/register', payload, pairingWrite);
    const row = asRecord(data);
    if (options.first_use && (row.generation !== 1 || row.p0 !== false || row.p0_generation !== 0 ||
        !Array.isArray(row.superseded) || row.superseded.length !== 0)) {
      throw new Error('Invalid initial registration receipt.');
    }
    if (options.pairing_id && (typeof row.p0 !== 'boolean' || !Array.isArray(row.superseded))) {
      throw new Error('Invalid paired registration receipt.');
    }
    return {
      key_set_id: stringField(row, 'key_set_id'),
      generation: Number.isSafeInteger(row.generation) ? row.generation as number : 0,
      p0: row.p0 === true,
      p0_generation: Number.isSafeInteger(row.p0_generation) ? row.p0_generation as number : 0,
      superseded: Array.isArray(row.superseded) ? row.superseded.map(String) : [],
    };
  }

  /**
   * The audit view: who is registered (with the public halves, so a first
   * bag-writer can discover recipients in one read), the generation
   * anchors, pairing admissions and requests, session inventories and heal requests.
   */
  async auditView(options?: { pairing: true }): Promise<KeychainAuditView> {
    const data = options?.pairing
      ? await this.http.get('/keys', undefined, pairingRead)
      : await this.http.get('/keys');
    const row = asRecord(data);
    if (options?.pairing && (!Array.isArray(row.key_sets) || !Array.isArray(row.generations))) {
      throw new Error('Invalid pairing registry.');
    }
    const keySets = auditRows(row, 'key_sets')?.map(item => keySetFromWire(item, 'account' in row)) ?? [];
    const generations = auditRows(row, 'generations')?.map((item): KeychainGenerationView => {
      const entry = asRecord(item);
      if (entry.invalidated_at !== null && typeof entry.invalidated_at !== 'string') {
        throw new Error('Invalid generation invalidation status.');
      }
      return {
        generation: Number.isSafeInteger(entry.generation) ? entry.generation as number : 0,
        uid: stringField(entry, 'uid'),
        created_at: stringField(entry, 'created_at'),
        invalidated_at: entry.invalidated_at,
      };
    }) ?? [];
    const admissions = auditRows(row, 'pairing_admissions')?.map((item): KeychainPairingAdmissionView => {
      const entry = asRecord(item);
      if (entry.consumed_at !== null && typeof entry.consumed_at !== 'string') {
        throw new Error('Invalid pairing consumption status.');
      }
      return {
        ...('applicant_sig_pk' in entry ? { applicant_sig_pk: nullableString(entry.applicant_sig_pk) } : {}),
        ...('applicant_wrap_pk' in entry ? { applicant_wrap_pk: nullableString(entry.applicant_wrap_pk) } : {}),
        ...('admission_sig' in entry ? { admission_sig: nullableString(entry.admission_sig) } : {}),
        pairing_id: stringField(entry, 'pairing_id'),
        admitter_sig_kid: stringField(entry, 'admitter_sig_kid'),
        applicant_sig_kid: stringField(entry, 'applicant_sig_kid'),
        applicant_wrap_kid: stringField(entry, 'applicant_wrap_kid'),
        sas_digits: stringField(entry, 'sas_digits'),
        created_at: stringField(entry, 'created_at'),
        consumed_at: entry.consumed_at,
      };
    }) ?? [];
    const intents = auditRows(row, 'pairing_intents')?.map(pairingIntentFromWire) ?? [];
    const inventories = auditRows(row, 'session_inventories')?.map(inventoryFromWire);
    const heals = auditRows(row, 'heal_intents')?.map(healIntentFromWire);
    return {
      ...('account' in row ? { account: stringField(row, 'account') } : {}),
      key_sets: keySets, generations, pairing_admissions: admissions, pairing_intents: intents,
      ...(inventories !== undefined ? { session_inventories: inventories } : {}),
      ...(heals !== undefined ? { heal_intents: heals } : {}),
    };
  }

  async announcePairing({ pairing_id, label, exchange_line }: Pick<PairingIntent, 'pairing_id' | 'label' | 'exchange_line'>):
    Promise<{ pairing_id: string; refreshed: boolean; expires_at: string }> {
    return this.http.post('/keys/pairing/intent', { pairing_id, label, exchange_line }, pairingWrite);
  }

  async replyToPairing(id: string, reply: PairingReply):
    Promise<{ pairing_id: string }> {
    return this.http.post(pairingPath(id, 'response'), reply, pairingWrite);
  }

  /** End an automatic request account-wide before signed approval, even after a reply. */
  async dismissPairingIntent(id: string, options: { signal?: AbortSignal } = {}): Promise<{ pairing_id: string }> {
    const data = await this.http.post<unknown>(pairingPath(id, 'dismiss'), undefined,
      { ...pairingWrite, signal: options.signal });
    const pairingId = stringField(asRecord(data), 'pairing_id');
    if (pairingId !== id.toLowerCase()) {
      throw new Error('The registry did not confirm the pairing dismissal.');
    }
    return { pairing_id: pairingId };
  }

  /** Cancel only the answered exchange. A lost receipt leaves the outcome unknown. */
  async cancelPairingResponse(id: string, { applicant, response }: PairingReply, options: { signal?: AbortSignal } = {}):
    Promise<{ pairing_id: string }> {
    const data = await this.http.post<unknown>(pairingPath(id, 'cancel'), { applicant, response },
      { ...pairingWrite, signal: options.signal });
    const pairingId = stringField(asRecord(data), 'pairing_id');
    if (pairingId !== id.toLowerCase()) {
      throw new Error('The registry did not confirm the pairing cancellation.');
    }
    return { pairing_id: pairingId };
  }

  async pairingStatus(id: string): Promise<PairingStatus> {
    return this.http.get(pairingPath(id, 'response'), undefined, pairingRead);
  }

  /**
   * Pending admission requests, derived on demand (never stored, never
   * queued client-side): the ACTIVE registered key sets — minus the ones
   * already holding a stanza in the given session's current bag when a
   * `sessionId` is named. The already-admitted client (the desktop app)
   * reads this on startup to decide admissions; a registered key set that
   * is not yet wrapped anywhere is simply an honest not-admitted-yet row.
   */
  async pendingAdmissions(options: { sessionId?: string } = {}): Promise<KeychainPendingAdmission[]> {
    const view = await this.auditView();
    // Agent grants require explicit selection of the exact leg and wrap kid.
    const active = view.key_sets.filter(keySet => keySet.revoked_at === null && keySet.kind !== 'agent');
    if (options.sessionId === undefined) {
      return active.map(({ key_set_id, kind, label, sig_kid, sig_pk, wrap_kid, wrap_pk }) => ({
        key_set_id, kind, label, sig_kid, sig_pk, wrap_kid, wrap_pk,
      }));
    }
    const bag = await this.getKeybag(options.sessionId);
    const wrapped = new Set(bag.stanzas.map(stanza => stanza.recipient_kid));
    return active
      .filter(keySet => !wrapped.has(keySet.wrap_kid))
      .map(({ key_set_id, kind, label, sig_kid, sig_pk, wrap_kid, wrap_pk }) => ({
        key_set_id, kind, label, sig_kid, sig_pk, wrap_kid, wrap_pk,
      }));
  }

  /**
   * The session's current bag over the client lane (the owner's
   * credential). The honest `key_missing` state (no bag yet — the turn
   * waits for an admission) is returned, never raised and never an empty
   * stand-in.
   */
  async getKeybag(sessionId: string): Promise<KeychainKeybag> {
    const row = await this.http.get(`/sessions/${encodeURIComponent(sessionId)}/keybag`);
    KeychainAPI.validateKeybagEnvelope(sessionId, row);
    return {
      sessionId, epoch: row.epoch, enc_v: row.enc_v,
      ...(row.state === 'key_missing' ? { state: row.state } : { enc_pk: row.enc_pk }),
      stanzas: row.stanzas.map(stanzaFromWire),
    };
  }

  /** Ask a current holder to restore this device's missing stanza. */
  async requestHeal(sessionId: string, askerSigKid: string) {
    const row = asRecord(await this.http.post(`/sessions/${encodeURIComponent(sessionId)}/keybag/heal`, {
      asker_sig_kid: askerSigKid,
    }));
    if (row.session_id !== sessionId || row.asker_sig_kid !== askerSigKid ||
        typeof row.refreshed !== 'boolean' || typeof row.expires_at !== 'string' || !row.expires_at) {
      throw new Error('The keychain registry did not confirm this heal request.');
    }
    return { session_id: sessionId, asker_sig_kid: askerSigKid, refreshed: row.refreshed, expires_at: row.expires_at };
  }

  /**
   * The bag write: creation-time wraps, admission re-wraps, heal wraps, and
   * the epoch re-key. The stanzas are ciphertext with the wrapper's
   * signature; the Backend verifies-and-stores only.
   */
  async putKeybag(sessionId: string, epoch: number, body: KeychainKeybagWrite): Promise<{ stored: boolean; epoch: number }> {
    const data = await this.http.put(`/sessions/${encodeURIComponent(sessionId)}/keybag/${encodeURIComponent(String(epoch))}`, {
      ...(body.enc_v !== undefined ? { enc_v: body.enc_v } : {}),
      ...(body.enc_pk !== undefined ? { enc_pk: body.enc_pk } : {}),
      stanzas: body.stanzas,
    });
    const row = asRecord(data);
    if (row.epoch !== epoch) throw new Error('The keychain registry did not confirm the requested epoch.');
    return { stored: row.stored === true, epoch };
  }

  /**
   * `DELETE /keys/{key_set_id}` — the per-key revocation: the row is marked
   * revoked and the kid's stanzas leave every bag. Idempotent: the
   * already-revoked receipt (`{revoked, already}`) confirms too. Anything
   * else is refused, never silently accepted.
   */
  async revoke(keySetId: string): Promise<void> {
    const data = await this.http.delete(`/keys/${encodeURIComponent(keySetId)}`);
    const row = asRecord(data);
    if (row.revoked !== true) {
      throw new Error('The keychain registry did not confirm this revocation.');
    }
  }

  /**
   * `POST /keys/reset` — the account-level, generation-scoped reset: every
   * key set in the live generation dies with it. The receipt must confirm
   * the burn and carry the burned and the next generation; anything else
   * is refused, never a fabricated receipt.
   */
  async reset(): Promise<KeychainResetResult> {
    const data = await this.http.post('/keys/reset', {});
    const row = asRecord(data);
    const invalidated = row.invalidated_generation;
    const next = row.next_generation;
    if (row.reset !== true || typeof invalidated !== 'number' || typeof next !== 'number') {
      throw new Error('The keychain registry did not confirm the reset.');
    }
    return { reset: true, invalidated_generation: invalidated, next_generation: next };
  }

  /** Permanently invalidate the observed generation and register a fresh CLI atomically. */
  async replace(input: KeySetPublic & { expected_generation_uid: string; label: string; admission_sig: string }) {
    const { expected_generation_uid, label, admission_sig, sig_pk, sig_kid, wrap_pk, wrap_kid } = input;
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    if (!uuid.test(expected_generation_uid)) throw new Error('Invalid generation UID.');
    const { key_set_id, invalidated_generation, generation } = asRecord(await this.http.post(
      '/keys/replace', { expected_generation_uid, label, admission_sig, sig_pk, sig_kid, wrap_pk, wrap_kid },
      pairingWrite));
    if (typeof key_set_id !== 'string' || !uuid.test(key_set_id) ||
        typeof invalidated_generation !== 'number' || !Number.isSafeInteger(invalidated_generation) ||
        invalidated_generation < 1 || typeof generation !== 'number' ||
        !Number.isSafeInteger(generation) || generation !== invalidated_generation + 1) {
      throw new Error('Unconfirmed keychain replacement. Check the registry before retrying.');
    }
    return { key_set_id, invalidated_generation, generation };
  }

  /**
   * `POST /keys/pairing` — record the admitter's signed authorization of
   * an applicant key set. The body is the ceremony's admission verbatim
   * (the SAS comparison stays with the humans; nothing is composed here);
   * the registry's receipt must confirm the posted pairing id, and
   * anything else is refused.
   */
  async recordPairing(admission: KeychainPairingAdmissionWrite): Promise<KeychainPairingRecordResult> {
    const data = await this.http.post('/keys/pairing', admission, pairingWrite);
    const row = asRecord(data);
    const pairingId = stringField(row, 'pairing_id');
    if (pairingId.toLowerCase() !== admission.pairing_id.toLowerCase()) {
      throw new Error('The keychain registry did not confirm this pairing id.');
    }
    if (typeof row.consumed !== 'boolean') {
      throw new Error('The keychain registry did not confirm whether this pairing was consumed.');
    }
    return { pairing_id: pairingId, consumed: row.consumed };
  }
}
