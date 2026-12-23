/**
 * The version→decoder registry and the v2 record codec (the current
 * codec): the per-(session,epoch) X25519 keypair replaces the DEK as the
 * content-encryption root; each record is per-record DHKEM(X25519) base
 * mode, ephemeral-static to the epoch public key, with XChaCha20-Poly1305
 * keyed by the HPKE schedule and the WIRE `n` AS THE NONCE (a labelled
 * PRIVATE composition, never presented as RFC 9180 — the duplicate-`n`
 * receiver check is the tripwire over the catastrophic variable).
 *
 * The record body: `enc(32) ‖ ct` for unsigned records (deltas, the
 * Backend's reserved stream) and `enc(32) ‖ ct ‖ sig(64)` for signed ones
 * (user turns and item finals), the Ed25519 signature over
 * (record AAD ‖ ct) by the sender's key-set signing half. The leg sender
 * names the signer's kid; verification resolves kid→sig_pk caller-side.
 * Sealing needs only the epoch pk (the write-only lane); opening needs
 * the sk. Sealing is not access.
 *
 * The v1 decoder is DROPPED (the owner's ruling — never decode-only):
 * getCodec(1) is the explicit unsupported state, so any un-purged dev
 * row carrying a v:1 leg record is honestly distinguishable.
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { b64decode, b64encode, concat } from "./b64.js";
import { decap, encap, keySchedule } from "./hpke.js";
import { LegRecord, RecordClass, IdentityHalf, recordAadV2 } from "./leg.js";
import { kid } from "./keys.js";

export class UnsupportedVersionError extends Error {
  constructor(public readonly version: number) {
    super(`unsupported encryption version ${version}`);
  }
}

export class CryptoError extends Error {}

export interface SealedRecord {
  ciphertext: string;
  leg: LegRecord;
}

/** One opened record: the plaintext and the honest signature state. */
export interface OpenedRecord {
  plaintext: Uint8Array;
  signed: boolean;
}

/** The per-(session,epoch) X25519 keypair: `sk` (the private half, a
 * stanza holder) and `pk` (the derived public half). A `sk`-less key is
 * the Backend's write-only lane: it seals and can never open. */
export interface EpochKey {
  sk: Uint8Array;
  pk: Uint8Array;
}

/** Mint a fresh keypair (the OS CSPRNG; the pk is derived, never independent). */
export function mintEpochKey(): EpochKey {
  const sk = crypto.getRandomValues(new Uint8Array(32));
  return { sk, pk: epochPkOf(sk) };
}

/** Build the pair from raw private material (the unwrap path). */
export function epochKeyFromSk(sk: Uint8Array): EpochKey {
  return { sk, pk: epochPkOf(sk) };
}

/** Derive the epoch public key from private material. */
export function epochPkOf(sk: Uint8Array): Uint8Array {
  return x25519.getPublicKey(sk);
}

/** The deterministic randomness a fixture injects: the wire nonce and the
 * HPKE ephemeral seed. */
export interface SealSeed {
  nonce: Uint8Array;
  ikmE: Uint8Array;
}

/** The signature decision for one seal. */
export type RecordSignature =
  | { kind: "unsigned" }
  | { kind: "signed"; sigSk: Uint8Array };

export interface SealInput {
  sessionUuid: Uint8Array;
  wireSessionId: string;
  epoch: number;
  senderKid: string;
  idx: number;
  recordClass: RecordClass;
  identity: IdentityHalf;
  signature: RecordSignature;
  seed?: SealSeed;
}

export interface OpenInput {
  sessionUuid: Uint8Array;
  wireSessionId: string;
  leg: LegRecord;
  recordClass: RecordClass;
  identity: IdentityHalf;
}

export interface RecordCodec {
  readonly version: number;
  readonly layoutByte: number;
  seal(epochKey: EpochKey, input: SealInput, plaintext: Uint8Array): SealedRecord;
  /** `senderSigPk` is the caller-resolved sender verification key:
   *  present → the record is expected SIGNED and the signature must
   *  verify; absent → the record is expected UNSIGNED (surfaced as
   *  such). The mismatch in either direction refuses — never a silent
   *  downgrade. */
  open(epochKey: EpochKey, input: OpenInput, ciphertext: Uint8Array,
       senderSigPk?: Uint8Array): OpenedRecord;
}

/** The v2 record-schedule `info` (the HPKE key schedule input binding). */
const RECORD_INFO = new TextEncoder().encode("hypercli/enc/v2/record");

const SIGNED_FLOOR = 32 + 16 + 64;
const UNSIGNED_FLOOR = 32 + 16;

class V2Codec implements RecordCodec {
  readonly version = 2;
  readonly layoutByte = 0x03;

  seal(epochKey: EpochKey, input: SealInput, plaintext: Uint8Array): SealedRecord {
    const nonce = input.seed?.nonce ?? crypto.getRandomValues(new Uint8Array(24));
    if (nonce.length !== 24) throw new CryptoError("nonce must be 24 bytes");
    if (nonce.every((byte) => byte === 0)) throw new CryptoError("all-zero nonce");
    const senderKid = b64decode(input.senderKid);
    let signer: Uint8Array | undefined;
    if (input.signature.kind === "signed") {
      // The leg sender names the signing key set's kid.
      signer = input.signature.sigSk;
      const named = kid(ed25519.getPublicKey(signer));
      if (named !== input.senderKid) {
        throw new CryptoError("the leg sender must name the signing key set");
      }
    }
    const legRecord: LegRecord = { v: 2, epoch: input.epoch, sender: input.senderKid,
                                   idx: input.idx, n: b64encode(nonce) };
    const aad = recordAadV2({
      sessionUuid: input.sessionUuid, wireSessionId: input.wireSessionId, leg: legRecord,
      recordClass: input.recordClass, identity: input.identity,
      senderKidBytes: senderKid, nonce,
    });
    const { enc, shared } = encap(epochKey.pk, input.seed?.ikmE);
    const schedule = keySchedule(shared, RECORD_INFO);
    const cipher = xchacha20poly1305(schedule.key, nonce, aad);
    const ct = cipher.encrypt(plaintext);
    const body = new Uint8Array(32 + ct.length + (signer ? 64 : 0));
    body.set(enc, 0);
    body.set(ct, 32);
    if (signer) {
      const signature = signRecord(signer, aad, ct);
      body.set(signature, 32 + ct.length);
    }
    return { ciphertext: b64encode(body), leg: legRecord };
  }

  open(epochKey: EpochKey, input: OpenInput, ciphertext: Uint8Array,
       senderSigPk?: Uint8Array): OpenedRecord {
    const senderKid = b64decode(input.leg.sender);
    const nonce = b64decode(input.leg.n);
    if (nonce.length !== 24) throw new CryptoError("nonce must be 24 bytes");
    const aad = recordAadV2({
      sessionUuid: input.sessionUuid, wireSessionId: input.wireSessionId, leg: input.leg,
      recordClass: input.recordClass, identity: input.identity,
      senderKidBytes: senderKid, nonce,
    });
    if (senderSigPk !== undefined) {
      // Expected SIGNED: the body carries enc ‖ ct ‖ sig(64) and the
      // signature must verify — a missing tail or a failing one refuses.
      if (ciphertext.length < SIGNED_FLOOR) {
        throw new CryptoError("the signed record body is truncated");
      }
      const split = ciphertext.length - 64;
      const signature = ciphertext.subarray(split);
      const message = concat(aad, ciphertext.subarray(32, split));
      if (!ed25519.verify(signature, message, senderSigPk)) {
        throw new CryptoError("the record signature does not verify");
      }
      const plaintext = openRecord(epochKey, aad, nonce, ciphertext.subarray(0, split));
      return { plaintext, signed: true };
    }
    // Expected UNSIGNED: the whole post-enc body is the ciphertext. A
    // signed record parsed here keeps its signature bytes in the ct and
    // fails its tag — refused, never misrendered.
    if (ciphertext.length < UNSIGNED_FLOOR) throw new CryptoError("record failed to decrypt");
    const plaintext = openRecord(epochKey, aad, nonce, ciphertext);
    return { plaintext, signed: false };
  }
}

function openRecord(epochKey: EpochKey, aad: Uint8Array, nonce: Uint8Array, body: Uint8Array): Uint8Array {
  const enc = body.subarray(0, 32);
  const ct = body.subarray(32);
  if (epochKey.sk === undefined) {
    throw new CryptoError("the write-only epoch key never opens");
  }
  const shared = decap(enc, epochKey.sk);
  const schedule = keySchedule(shared, RECORD_INFO);
  const cipher = xchacha20poly1305(schedule.key, nonce, aad);
  try {
    return cipher.decrypt(ct);
  } catch {
    throw new CryptoError("record failed to decrypt");
  }
}

function signRecord(sigSk: Uint8Array, aad: Uint8Array, ct: Uint8Array): Uint8Array {
  return ed25519.sign(concat(aad, ct), sigSk);
}

const REGISTRY: ReadonlyMap<number, RecordCodec> = new Map([[2, new V2Codec()]]);

/** The registry lookup: an unknown version is the explicit unsupported state. */
export function getCodec(version: number): RecordCodec {
  const codec = REGISTRY.get(version);
  if (codec === undefined) throw new UnsupportedVersionError(version);
  return codec;
}

/** Every registered version, ascending. */
export function versions(): number[] {
  return [...REGISTRY.keys()].sort((a, b) => a - b);
}
