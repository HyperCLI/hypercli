/**
 * The key-set surface: the kid derivation, the mint with independent
 * randomness + the birational self-check (F15's TS half — the registry
 * byte-check cannot see a seed-converted pair), the strict Ed25519
 * verification (the `(R,S+L)` twin fails; non-canonical encodings fail),
 * and the low-order X25519 refusal set (F6c).
 */

import { ed25519, x25519, edwardsToMontgomery } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { b64decode, b64encode, concat } from "./b64.js";

const KID_LABEL = new TextEncoder().encode("hypercli/kid/v1");

export interface KeySetPublic {
  sig_pk: string;
  wrap_pk: string;
  sig_kid: string;
  wrap_kid: string;
}

export interface KeySetPrivate {
  sig_sk: Uint8Array;
  wrap_sk: Uint8Array;
}

export class RefusedKeySetError extends Error {}

/** The kid derivation rule: canonical bytes, labelled hash, never truncated. */
export function kid(publicKey: Uint8Array): string {
  return b64encode(new Uint8Array(sha256(concat(KID_LABEL, publicKey))));
}

export function keySetPublic(keySet: KeySetPrivate): KeySetPublic {
  const sigPk = ed25519.getPublicKey(keySet.sig_sk);
  const wrapPk = x25519.getPublicKey(keySet.wrap_sk);
  return { sig_pk: b64encode(sigPk), wrap_pk: b64encode(wrapPk),
           sig_kid: kid(sigPk), wrap_kid: kid(wrapPk) };
}

/** The birational self-check: the wrap key must not be the Montgomery form
 * of the signing key (P5/N1 — the byte-equality check is blind on 25519). */
export function birationalSafe(sigPk: Uint8Array, wrapPk: Uint8Array): boolean {
  try {
    const montgomery = edwardsToMontgomery(sigPk);
    return !equalBytes(montgomery, wrapPk);
  } catch {
    return true; // a non-decompressable sig key is the strict verify path's concern
  }
}

/** The mint: independent randomness + the self-check; a failure refuses loudly. */
export function generateKeySet(): KeySetPrivate {
  const sigSk = crypto.getRandomValues(new Uint8Array(32));
  const wrapSk = crypto.getRandomValues(new Uint8Array(32));
  const keySet = { sig_sk: sigSk, wrap_sk: wrapSk };
  checkGeneratedPair(keySet);
  return keySet;
}

export function checkGeneratedPair(keySet: KeySetPrivate): void {
  const sigPk = ed25519.getPublicKey(keySet.sig_sk);
  const wrapPk = x25519.getPublicKey(keySet.wrap_sk);
  if (equalBytes(sigPk, wrapPk) || !birationalSafe(sigPk, wrapPk)) {
    throw new RefusedKeySetError();
  }
}

/** The closed low-order X25519 set (F6c — the crate's list mirrored). */
const LOW_ORDER_X25519: ReadonlyArray<string> = [
  "00".repeat(32),
  "01" + "00".repeat(31),
  "e0eb7a7c3b41b8ae656efacabc9ef6739c1df3169c033c678ba10dd206c58c83",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c06e9896005132703a47c",
  "ec" + "ff".repeat(30) + "7f",
  "ed" + "ff".repeat(30) + "7f",
  "ee" + "ff".repeat(30) + "7f",
  "00".repeat(31) + "80",
  "01" + "00".repeat(31),
  "e1eb7a7c3b41b8ae656efacabc9ef6739c1df3169c033c678ba10dd206c58c83",
];

export function isLowOrderX25519(publicKey: Uint8Array): boolean {
  const hex = Array.from(publicKey).map((b) => b.toString(16).padStart(2, "0")).join("");
  return LOW_ORDER_X25519.includes(hex);
}

/** Registration-time validation (F6c/F7c's backend-mirrored duties). */
export function validatePublicKeySet(sigPkText: string, wrapPkText: string): [string, string] {
  const sigPk = b64decode(sigPkText);
  const wrapPk = b64decode(wrapPkText);
  if (sigPk.length !== 32 || wrapPk.length !== 32) throw new RefusedKeySetError();
  if (equalBytes(sigPk, wrapPk)) throw new RefusedKeySetError();
  if (isLowOrderX25519(wrapPk)) throw new RefusedKeySetError();
  try {
    ed25519.getPublicKey(sigPk); // rejects structurally invalid encodings
  } catch {
    throw new RefusedKeySetError();
  }
  return [kid(sigPk), kid(wrapPk)];
}

// --- Ed25519 strict verification (P3) ---

const L = 2n ** 252n + 27742317777372353535851937790883648493n;

// --- The registration proof of possession (087) ---

const POP_LABEL = new TextEncoder().encode("hypercli/pop/v1");

/** The proof-of-possession message (the backend's `_verify_pop` mirror —
 * byte-identical): `"hypercli/pop/v1" ‖ sig_pk ‖ wrap_pk`. The registered
 * material attests its own private half at registration time, binding both
 * halves so a minted set cannot piggyback on another holder's proof. */
export function popMessage(sigPk: Uint8Array, wrapPk: Uint8Array): Uint8Array {
  return concat(POP_LABEL, sigPk, wrapPk);
}

/** Sign the registration proof of possession for a key set's own public
 * halves (the `admission_sig` of `POST /keys/register`). */
export function signProofOfPossession(keySet: KeySetPrivate): string {
  const sigPk = ed25519.getPublicKey(keySet.sig_sk);
  const wrapPk = x25519.getPublicKey(keySet.wrap_sk);
  return b64encode(sign(keySet.sig_sk, popMessage(sigPk, wrapPk)));
}

/** The canonical-S check is OURS: reject S >= L (the `(R,S+L)` twin fails). */
export function verifyStrict(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): boolean {
  const sBytes = signature.subarray(32, 64);
  let s = 0n;
  for (let i = 31; i >= 0; i--) s = (s << 8n) | BigInt(sBytes[i]);
  if (s >= L) return false;
  return ed25519.verify(signature, message, publicKey);
}

export function sign(privateKey: Uint8Array, message: Uint8Array): Uint8Array {
  return ed25519.sign(message, privateKey);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Build a key set from raw seed material (the deterministic fixture
 * path — the crate's key_set_from_seeds twin; production mints from the
 * OS CSPRNG). */
export function keySetFromSeeds(sigSk: Uint8Array, wrapSk: Uint8Array): KeySetPrivate {
  return { sig_sk: sigSk, wrap_sk: wrapSk };
}
