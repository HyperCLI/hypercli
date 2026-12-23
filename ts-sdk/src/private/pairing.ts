import { ed25519 } from '@noble/curves/ed25519.js';
import type { KeychainAuditView, KeychainKeySetView, KeychainPairingAdmissionView } from '../keychain.js';
import { b64decode, hexToBytes } from './b64.js';
import { validatePublicKeySet, type KeySetPublic } from './keys.js';
import { admissionMessage, sasDigits } from './sas.js';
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

/** Resolve only direct pairings of this exact holder from one authenticated /keys
 * snapshot. The returned copy is for checking signers, never selecting recipients.
 * A bad snapshot fails closed; individual unusable rows grant no new trust. */
export function resolvePairingTrust(view: KeychainAuditView, options: PairingTrustOptions): PairingTrust {
  const { local, pins: saved = newView(), account, generationUid } = options;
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
    return !!row && uuid(row.key_set_id) && row.revoked_at === null && row.generation_uid === anchor.uid &&
      keys.filter(k => k.key_set_id === row.key_set_id || k.sig_kid === row.sig_kid || k.wrap_kid === row.wrap_kid ||
        k.sig_pk === row.sig_pk || k.wrap_pk === row.wrap_pk).length === 1 && valid(row);
  }
  const holder = keys.find(k => k.sig_kid === local.sig_kid);
  if (!active(holder) || holder.sig_pk !== local.sig_pk || holder.wrap_pk !== local.wrap_pk ||
      holder.wrap_kid !== local.wrap_kid) throw new Error('Cannot confirm active local registration');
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
    if (typeof row.consumed_at !== 'string' ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(row.consumed_at) ||
        !Number.isFinite(Date.parse(row.consumed_at)) ||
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
