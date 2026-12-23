/**
 * The committed-DH pairing channel (the D1 fix) with the X25519 small-order
 * abort (N2): a MITM's low-order ephemeral forces a known Z and the
 * displayed code becomes attacker-computable — the commitment stops
 * grinding, not small-order forcing; the check is required.
 *
 * The code is 8 characters from a 32-character unambiguous alphabet
 * (Crockford-style: 0-9 and A-Z minus I, L, O, U) — five raw bytes of
 * `SHA-256("hypercli/sas/v2" ‖ pairingId ‖ admitterEph ‖ applicantEph ‖
 * Z)` base-32 encoded — displayed 4-and-4 with a hyphen: ABCD-1234.
 * The key set deliberately STAYS OUT of the preimage (the owner's
 * ruling, mirrored from the crate): the code compares the channel,
 * never the enrollee. The v2 domain label makes old-stack and
 * new-stack ceremonies incompatible on purpose.
 */

import { x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { b64encode, b64decode, concat } from "./b64.js";
import { KeySetPublic } from "./keys.js";

const SAS_LABEL = new TextEncoder().encode("hypercli/sas/v2");

/** The 32-character unambiguous SAS alphabet: 0-9 and A-Z minus I, L,
 * O, U — the crate's `SAS_ALPHABET` twin. */
export const SAS_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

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
export function verifyPeer(_side: PairingSide, peerPublic: Uint8Array, peerCommitment: Uint8Array): void {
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

/** The 8-character SAS code, displayed 4-and-4 with a hyphen (ABCD-1234).
 * The revealed ephemerals feed the hash in a fixed order so neither side
 * can steer the code; the key set deliberately does not. */
export function sasCode(pairingId: Uint8Array, admitterEph: Uint8Array, applicantEph: Uint8Array, z: Uint8Array): string {
  const preimage = concat(SAS_LABEL, pairingId, admitterEph, applicantEph, z);
  const digest = new Uint8Array(sha256(preimage));
  const code = encodeSas(digest.slice(0, 5));
  return `${code.slice(0, 4)}-${code.slice(4, 8)}`;
}

/** Five raw digest bytes → 8 characters: 40 bits, five bits per character,
 * big-endian, over the unambiguous alphabet — the crate's `encode_sas`
 * twin, byte-identical output. */
function encodeSas(bytes: Uint8Array): string {
  let accumulator = 0n;
  for (const byte of bytes) accumulator = (accumulator << 8n) | BigInt(byte);
  let code = "";
  for (let index = 0; index < 8; index++) {
    code += SAS_ALPHABET[Number((accumulator >> BigInt(35 - 5 * index)) & 31n)];
  }
  return code;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The pairing-admission signature's domain label (the crate's mirror). */
export const ADMISSION_LABEL = new TextEncoder().encode("hypercli/pairing/v1");

/** The canonical 8-character form (the storage/wire form; the display
 * form is 4-and-4 with a hyphen). ONE identical rule across every stack
 * — the crate's `sas_digits` twin: case-folded to ASCII uppercase,
 * hyphens and ASCII whitespace stripped wherever they appear (the
 * separator is presentation only — a stray hyphen position is never an
 * error), exactly 8 characters from the unambiguous alphabet; anything
 * else, the excluded glyphs I, L, O and U included, is a loud refusal. */
export function sasDigits(code: string): string {
  const folded = code
    .replace(/[a-z]/g, (character) => character.toUpperCase())
    .replace(/[\t\n\f\r -]/g, "");
  if (folded.length !== 8 || ![...folded].every((character) => SAS_ALPHABET.includes(character))) {
    throw new SasError("the SAS code is 8 characters from the unambiguous alphabet");
  }
  return folded;
}

/** The admitter's admission message (the crate's
 *  `sas::admission_message` mirror — byte-identical): the label, the
 *  pairing id, the canonical code, the applicant's two public halves. */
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
 * produce the SAS. The caller states its role — the ephemerals feed the
 * hash in a fixed order (the admitter's first), so both sides print the
 * same code. */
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
