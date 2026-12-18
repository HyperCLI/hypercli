/**
 * The committed-DH pairing channel (the D1 fix) with the X25519 small-order
 * abort (N2): a MITM's low-order ephemeral forces a known Z and the
 * displayed code becomes attacker-computable — the commitment stops
 * grinding, not small-order forcing; the check is required.
 */

import { x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { b64encode, b64decode, concat } from "./b64.js";
import { KeySetPublic } from "./keys.js";

const SAS_LABEL = new TextEncoder().encode("hypercli/sas/v1");

export interface PairingSide {
  secret: Uint8Array;
  public: Uint8Array;
  commitment: Uint8Array;
}

export class SasError extends Error {}

/** Start one side (OS randomness, or an injected seed for fixtures). */
export function pairingSide(seed?: Uint8Array): PairingSide {
  const material = seed ?? crypto.getRandomValues(new Uint8Array(32));
  const public_ = x25519.getPublicKey(material);
  const preimage = concat(SAS_LABEL, new TextEncoder().encode("commit"), public_);
  return {
    secret: new Uint8Array(material),
    public: public_,
    commitment: new Uint8Array(sha256(preimage)),
  };
}

/** Commit-then-reveal: verify the peer's revealed key against its commitment. */
export function verifyPeer(side: PairingSide, peerPublic: Uint8Array, peerCommitment: Uint8Array): void {
  const preimage = concat(SAS_LABEL, new TextEncoder().encode("commit"), peerPublic);
  const digest = new Uint8Array(sha256(preimage));
  if (!equalBytes(digest, peerCommitment)) throw new SasError("commitment mismatch");
}

/** The shared Z with the small-order abort (N2): a low-order peer
 * ephemeral aborts the pairing — noble rejects the point itself, and the
 * all-zero output is caught for the layers where it slips through. */
export function shared(side: PairingSide, peerPublic: Uint8Array): Uint8Array {
  let z: Uint8Array;
  try {
    z = x25519.getSharedSecret(side.secret, peerPublic);
  } catch {
    throw new SasError("low-order ephemeral aborted");
  }
  if (z.every((b) => b === 0)) throw new SasError("low-order ephemeral aborted");
  return z;
}

/** The 16-digit SAS code, 4 groups of 4. */
export function sasCode(pairingId: Uint8Array, admitterEph: Uint8Array, applicantEph: Uint8Array, z: Uint8Array): string {
  const preimage = concat(SAS_LABEL, pairingId, admitterEph, applicantEph, z);
  const digest = new Uint8Array(sha256(preimage));
  let value = 0n;
  for (let i = 0; i < 16; i++) value = (value * 256n + BigInt(digest[i])) % 1_000_000_000_000_000n;
  const digits = value.toString().padStart(16, "0");
  return [digits.slice(0, 4), digits.slice(4, 8), digits.slice(8, 12), digits.slice(12, 16)].join(" ");
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The pairing-admission signature's domain label (the crate's mirror). */
export const ADMISSION_LABEL = new TextEncoder().encode("hypercli/pairing/v1");

/** The canonical digits-only form (the storage/wire form). */
export function sasDigits(code: string): string {
  const stripped = code.split(/\s*/).join("");
  if (stripped.length !== 16 || !/^\d{16}$/.test(stripped)) {
    throw new SasError("the SAS code is 16 digits");
  }
  return stripped;
}

/** The admitter's admission message (the crate's
 *  `sas::admission_message` mirror — byte-identical): the label, the
 *  pairing id, the digits, the applicant's two public halves. */
export function admissionMessage(pairingId: Uint8Array, sasDigitsText: string,
                                 sigPk: Uint8Array, wrapPk: Uint8Array): Uint8Array {
  return concat(ADMISSION_LABEL, pairingId, new TextEncoder().encode(sasDigitsText), sigPk, wrapPk);
}

/** One side's exchange line — the JSON the human ferries: the DH halves
 *  plus the side's key-set public when it has one (the crate's
 *  `exchange_line` mirror). */
export function exchangeLine(side: PairingSide, keySet?: KeySetPublic): string {
  return JSON.stringify({
    public: b64encode(side.public),
    commitment: b64encode(side.commitment),
    ...(keySet ? { key_set: keySet } : {}),
  });
}

/** Consume the peer's exchange line: verify the commitment, derive Z,
 *  produce the SAS. The caller states its role — the ephemerals feed the
 *  hash in a fixed order (the admitter's first), so both sides print the
 *  same digits. */
export function ceremonySas(side: PairingSide, admitter: boolean,
                           pairingId: Uint8Array, line: string): string {
  const parsed = JSON.parse(line) as { public?: string; commitment?: string };
  const peer = b64decode(parsed.public ?? "");
  const commitment = b64decode(parsed.commitment ?? "");
  verifyPeer(side, peer, commitment);
  const z = shared(side, peer);
  return admitter
    ? sasCode(pairingId, side.public, peer, z)
    : sasCode(pairingId, peer, side.public, z);
}
