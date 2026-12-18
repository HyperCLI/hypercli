/**
 * The in-repo HPKE (RFC 9180) base mode, single-shot SealBase/OpenBase,
 * suite 0x002000010003 — the TS mirror of the crate's glue, held to the
 * SAME RFC 9180 A.2.1 vectors. The X25519 all-zero/contributory check
 * (P2) is OURS: a low-order ephemeral aborts (F6b); the registry refuses
 * low-order recipients (F6c).
 */

import { x25519 } from "@noble/curves/ed25519.js";
import { extract as hkdfExtract, expand as hkdfExpand } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { concat } from "./b64.js";
import { isLowOrderX25519 } from "./keys.js";

export class HpkeCryptoError extends Error {}

const HPKE_VERSION = new TextEncoder().encode("HPKE-v1");
const KEM_SUITE = new TextEncoder().encode("KEM\x00\x20");
const HPKE_SUITE = new TextEncoder().encode("HPKE\x00\x20\x00\x01\x00\x03");
export const KEYBAG_INFO = new TextEncoder().encode("hypercli/keybag/v1");
const N_SECRET = 32;
const N_K = 32;
const N_N = 12;

function labeledExtract(salt: Uint8Array, label: Uint8Array, ikm: Uint8Array, suite: Uint8Array): Uint8Array {
  return new Uint8Array(hkdfExtract(sha256, concat(HPKE_VERSION, suite, label, ikm), salt));
}

function labeledExpand(prk: Uint8Array, label: Uint8Array, info: Uint8Array, length: number, suite: Uint8Array): Uint8Array {
  const tagged = concat(new Uint8Array([(length >> 8) & 0xff, length & 0xff]), HPKE_VERSION, suite, label, info);
  return new Uint8Array(hkdfExpand(sha256, prk, tagged, length));
}


function extractAndExpand(dh: Uint8Array, kemContext: Uint8Array): Uint8Array {
  const prk = labeledExtract(new Uint8Array(0), new TextEncoder().encode("eae_prk"), dh, KEM_SUITE);
  return labeledExpand(prk, new TextEncoder().encode("shared_secret"), kemContext, N_SECRET, KEM_SUITE);
}

/** The X25519 all-zero shared-secret check (RFC 9180 §7.1.4): abort on contributory failure. */
function requireContributory(shared: Uint8Array): void {
  if (shared.every((b) => b === 0)) throw new HpkeCryptoError("all-zero shared secret");
}

export function encap(pkR: Uint8Array, ikmE?: Uint8Array): { enc: Uint8Array; shared: Uint8Array } {
  if (isLowOrderX25519(pkR)) throw new HpkeCryptoError("low-order recipient refused");
  const ikm = ikmE ?? crypto.getRandomValues(new Uint8Array(32));
  const { sk, pk } = deriveKeyPair(ikm);
  const dh = x25519.getSharedSecret(sk, pkR);
  requireContributory(dh);
  const shared = extractAndExpand(dh, concat(pk, pkR));
  return { enc: pk, shared };
}

/** The DHKEM's deterministic key-pair derivation (RFC 9180 §4.1's
 *  dkp_prk/sk) — exported for the RFC-vector conformance tests. */
export function deriveKeyPair(ikm: Uint8Array): { sk: Uint8Array; pk: Uint8Array } {
  const prk = labeledExtract(new Uint8Array(0), new TextEncoder().encode("dkp_prk"), ikm, KEM_SUITE);
  const scalar = labeledExpand(prk, new TextEncoder().encode("sk"), new Uint8Array(0), 32, KEM_SUITE);
  const sk = new Uint8Array(scalar);
  return { sk, pk: x25519.getPublicKey(sk) };
}

/** The key schedule (RFC 9180 §5.1) — exported for the conformance tests. */
export function keySchedule(sharedSecret: Uint8Array, info: Uint8Array): { key: Uint8Array; baseNonce: Uint8Array } {
  const pskIdHash = labeledExtract(new Uint8Array(0), new TextEncoder().encode("psk_id_hash"), new Uint8Array(0), HPKE_SUITE);
  const infoHash = labeledExtract(new Uint8Array(0), new TextEncoder().encode("info_hash"), info, HPKE_SUITE);
  const context = concat(new Uint8Array([0]), pskIdHash, infoHash);
  const secret = labeledExtract(sharedSecret, new TextEncoder().encode("secret"), new Uint8Array(0), HPKE_SUITE);
  const key = labeledExpand(secret, new TextEncoder().encode("key"), context, N_K, HPKE_SUITE);
  const baseNonce = labeledExpand(secret, new TextEncoder().encode("base_nonce"), context, N_N, HPKE_SUITE);
  return { key, baseNonce };
}

export function decap(enc: Uint8Array, skR: Uint8Array): Uint8Array {
  const dh = x25519.getSharedSecret(skR, enc);
  requireContributory(dh);
  const pkR = x25519.getPublicKey(skR);
  return extractAndExpand(dh, concat(enc, pkR));
}

interface KeySchedule {
  key: Uint8Array;
  baseNonce: Uint8Array;
}


export function sealBase(pkR: Uint8Array, info: Uint8Array, aad: Uint8Array, plaintext: Uint8Array,
                        ikmE?: Uint8Array): { enc: Uint8Array; ct: Uint8Array } {
  const { enc, shared } = encap(pkR, ikmE);
  const schedule = keySchedule(shared, info);
  const cipher = chacha20poly1305(schedule.key, schedule.baseNonce, aad);
  return { enc, ct: cipher.encrypt(plaintext) };
}

export function openBase(enc: Uint8Array, skR: Uint8Array, info: Uint8Array, aad: Uint8Array,
                         ciphertext: Uint8Array): Uint8Array {
  const shared = decap(enc, skR);
  const schedule = keySchedule(shared, info);
  const cipher = chacha20poly1305(schedule.key, schedule.baseNonce, aad);
  try {
    return cipher.decrypt(ciphertext);
  } catch {
    throw new HpkeCryptoError("wrap failed to open");
  }
}
