import { ed25519 } from '@noble/curves/ed25519.js';
import type { KeychainAPI, KeychainAuditView, KeychainKeySetView, KeychainPairingAdmissionView } from '../keychain.js';
import { APIError } from '../errors.js';
import { b64decode, hexToBytes } from './b64.js';
import { validatePublicKeySet, type KeySetPublic } from './keys.js';
import { admissionMessage, sasDigits } from './sas.js';
import { isKeychainTimestamp } from './timestamp.js';
import { newView, observeP0, type PinnedView } from './view.js';

const uuid = (id: unknown): id is string => typeof id === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);

type PairingIdentity = KeySetPublic & Pick<KeychainKeySetView, 'sig_alg' | 'wrap_alg'>;

function valid(key: PairingIdentity): boolean {
  try {
    const [sig, wrap] = validatePublicKeySet(key.sig_pk, key.wrap_pk);
    return (key.sig_alg === undefined || key.sig_alg === 'ed25519') &&
      (key.wrap_alg === undefined || key.wrap_alg === 'dhkem-x25519-hkdfsha256-chacha20poly1305') &&
      sig === key.sig_kid && wrap === key.wrap_kid &&
      ed25519.utils.isValidPublicKey(b64decode(key.sig_pk), false) &&
      !ed25519.Point.fromHex(b64decode(key.sig_pk)).isSmallOrder();
  } catch {
    return false;
  }
}

function agentKey(row: KeychainKeySetView): boolean {
  return row.kind === 'agent' && uuid(row.agent_id) && row.runner_id === null && row.p0 === false;
}

/** Recheck a specific approved identity against a fresh authenticated snapshot.
 * A replacement, ambiguous binding or stale approval requires a new decision. */
export function agentRecipient(view: KeychainAuditView, agentId: string, wrapKid: string): KeychainKeySetView {
  const rows = view.key_sets.filter(k => k.agent_id === agentId && k.revoked_at === null);
  const [row] = rows;
  if (rows.length !== 1 || !agentKey(row) || row.wrap_kid !== wrapKid) {
    throw new Error('Expected the explicitly approved agent recipient');
  }
  return activeHolder(view, { local: row }).holder;
}

/** Only undefined permits initial registration on deliberate first use.
 * A fresh private session may already have stamped generation one. */
export function firstUse(view: KeychainAuditView, local?: KeySetPublic): KeychainKeySetView | undefined {
  const [anchor] = view.generations;
  if (uuid(view.account) && view.key_sets.every(agentKey) && !view.pairing_admissions.length &&
      (!view.generations.length || (view.generations.length === 1 && uuid(anchor.uid) &&
        anchor.generation === 1 && anchor.invalidated_at === null))) return undefined;
  if (!local) throw new Error('Existing keychain requires registered custody.');
  const { holder } = activeHolder(view, { local });
  if (holder.p0 !== false || holder.runner_id !== null || !['app', 'cli'].includes(holder.kind)) {
    throw new Error('Expected an active app or CLI holder.');
  }
  return holder;
}

/** Reconcile a competing registration only against the same active identity. */
export async function registerInitial(api: KeychainAPI, before: KeychainAuditView,
  options: KeySetPublic & { kind: 'app' | 'cli'; label: string; admission_sig: string }): Promise<KeychainAuditView> {
  firstUse(before);
  if (!valid(options)) throw new Error('Invalid local identity.');
  let receipt;
  try {
    receipt = await api.register({ ...options, first_use: true });
  } catch (error) {
    if (!(error instanceof APIError && error.statusCode === 409)) throw error;
  }
  const after = await api.auditView({ pairing: true });
  const holder = firstUse(after, options);
  if (!holder || holder.kind !== options.kind || after.account !== before.account ||
      after.generations.length !== 1 || after.generations[0].generation !== 1 ||
      (before.generations.length && before.generations[0].uid !== holder.generation_uid) ||
      (receipt && receipt.key_set_id !== holder.key_set_id)) {
    throw new Error('Cannot confirm initial registration.');
  }
  return after;
}

/** Verify the exact pairing/v1 authorization. Account, generation and consumption
 * are authenticated registry facts, not part of this signature. */
export function verifyAdmission(row: KeychainPairingAdmissionView, admitter: PairingIdentity): boolean {
  try {
    if (!uuid(row.pairing_id) || row.admitter_sig_kid !== admitter.sig_kid || !valid(admitter) ||
        !row.applicant_sig_pk || !row.applicant_wrap_pk || !row.admission_sig ||
        row.applicant_sig_kid === admitter.sig_kid || row.applicant_wrap_kid === admitter.wrap_kid ||
        !valid({ sig_pk: row.applicant_sig_pk, wrap_pk: row.applicant_wrap_pk,
          sig_kid: row.applicant_sig_kid, wrap_kid: row.applicant_wrap_kid }) ||
        sasDigits(row.sas_digits) !== row.sas_digits) return false;
    const signature = b64decode(row.admission_sig);
    const message = admissionMessage(hexToBytes(row.pairing_id.replaceAll('-', '')), row.sas_digits,
      b64decode(row.applicant_sig_pk), b64decode(row.applicant_wrap_pk));
    return signature.length === 64 &&
      ed25519.verify(signature, message, b64decode(admitter.sig_pk), { zip215: false });
  } catch {
    return false;
  }
}

export interface PairingTrustOptions {
  local: KeySetPublic;
  pins?: PinnedView;
  /** Supply known values from the authenticated account or an ongoing ceremony. */
  account?: string;
  generationUid?: string;
}

export type PairingEvidence = { pairing_id: string } & (
  { disposition: 'verified'; peer: KeychainKeySetView } |
  { disposition: 'missing' | 'pending' | 'invalid' | 'inactive' | 'unrelated' }
);

export interface PairingTrust {
  pins: PinnedView;
  evidence: PairingEvidence[];
}

function activeHolder(view: KeychainAuditView, options: PairingTrustOptions) {
  const { local, account, generationUid } = options;
  const live = view.generations.filter(g => g.invalidated_at === null);
  const [anchor] = live;
  if (!uuid(view.account) || (account !== undefined && view.account !== account) ||
      live.length !== 1 || !uuid(anchor.uid) || !Number.isSafeInteger(anchor.generation) || anchor.generation < 1 ||
      (generationUid !== undefined && anchor.uid !== generationUid) ||
      view.generations.some(g => g !== anchor && (g.uid === anchor.uid || g.generation >= anchor.generation))) {
    throw new Error('Cannot confirm pairing account or generation');
  }
  const keys = view.key_sets;
  function active(row: KeychainKeySetView | undefined): row is KeychainKeySetView {
    return !!row && (row.kind === 'agent' ? agentKey(row) : row.agent_id == null) &&
      uuid(row.key_set_id) && row.revoked_at === null && row.generation_uid === anchor.uid &&
      keys.filter(k => k.key_set_id === row.key_set_id || k.sig_kid === row.sig_kid || k.wrap_kid === row.wrap_kid ||
        k.sig_pk === row.sig_pk || k.wrap_pk === row.wrap_pk).length === 1 && valid(row);
  }
  const holder = keys.find(k => k.sig_kid === local.sig_kid);
  if (!active(holder) || holder.sig_pk !== local.sig_pk || holder.wrap_pk !== local.wrap_pk ||
      holder.wrap_kid !== local.wrap_kid) throw new Error('Cannot confirm active local registration');
  return { holder, active, anchor };
}

/** Resolve only direct pairings of this exact holder from one authenticated /keys
 * snapshot. The returned copy is for checking signers, never selecting recipients.
 * A bad snapshot fails closed; individual unusable rows grant no new trust. */
export function resolvePairingTrust(view: KeychainAuditView, options: PairingTrustOptions): PairingTrust {
  const { local, pins: saved = newView() } = options;
  const { active, anchor, holder } = activeHolder(view, options);
  if (holder.kind === 'agent') throw new Error('Agent keys cannot establish pairing trust');
  const keys = view.key_sets;
  const recovery = keys.filter(k => k.revoked_at === null && (k.p0 || k.kind === 'recovery'));
  const [root] = recovery;
  if (recovery.length > 1 || (root && (!active(root) || !root.p0 || root.kind !== 'recovery' ||
      root.runner_id !== null || root.p0_generation !== anchor.generation)) ||
      (saved.p0_kid != null && saved.p0_generation === anchor.generation && saved.p0_kid !== root?.sig_kid)) {
    throw new Error('Cannot confirm recovery identity');
  }
  const pins = { ...saved, members: new Set(saved.members) };
  observeP0(pins, root?.p0_generation ?? 0, root?.sig_kid);
  const admissions = view.pairing_admissions;
  const evidence = admissions.map((row): PairingEvidence => {
    const { pairing_id } = row;
    const outgoing = row.admitter_sig_kid === local.sig_kid;
    if (!outgoing && row.applicant_sig_kid !== local.sig_kid) return { pairing_id, disposition: 'unrelated' };
    if (row.admission_sig == null) return { pairing_id, disposition: 'missing' };
    const signer = keys.find(k => k.sig_kid === row.admitter_sig_kid);
    if (!active(signer)) return { pairing_id, disposition: 'inactive' };
    if (admissions.filter(a => a.pairing_id === pairing_id).length !== 1 ||
        !['app', 'cli'].includes(signer.kind) || signer.runner_id !== null || signer.p0 !== false ||
        !verifyAdmission(row, signer)) return { pairing_id, disposition: 'invalid' };
    if (row.consumed_at === null) return { pairing_id, disposition: 'pending' };
    if (!isKeychainTimestamp(row.consumed_at, 'required') ||
        admissions.some(a => a !== row && a.consumed_at != null &&
          (a.applicant_sig_kid === row.applicant_sig_kid || a.applicant_wrap_kid === row.applicant_wrap_kid))) {
      return { pairing_id, disposition: 'invalid' };
    }
    const applicant = keys.find(k => k.sig_kid === row.applicant_sig_kid);
    if (!active(applicant)) return { pairing_id, disposition: 'inactive' };
    const tag = pairing_id.split('-')[2];
    if (applicant.sig_pk !== row.applicant_sig_pk || applicant.wrap_pk !== row.applicant_wrap_pk ||
        applicant.wrap_kid !== row.applicant_wrap_kid || applicant.p0 !== false ||
        !['app', 'cli', 'runner'].includes(applicant.kind) ||
        (applicant.kind === 'runner' ? !uuid(applicant.runner_id) : applicant.runner_id !== null) ||
        (tag === '8087' && applicant.kind !== 'runner') || (tag === '8088' && applicant.kind !== 'cli')) {
      return { pairing_id, disposition: 'invalid' };
    }
    const peer = outgoing ? applicant : signer;
    pins.members.add(peer.sig_kid);
    return { pairing_id, disposition: 'verified', peer };
  });
  return { pins, evidence };
}
