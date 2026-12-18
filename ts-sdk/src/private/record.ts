/**
 * The version→decoder registry (the steer's clean decoder classes): one
 * codec class per encryption version — v starts at 1 and increments; an
 * unknown v is the explicit unsupported state; old decoders are never
 * deleted. The v1 codec: XChaCha20-Poly1305 records under sender subkeys,
 * the wrapper enforcing 24-byte nonces / 16-byte tags / mandatory AAD on
 * BOTH directions (noble will not do it for you).
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { extract as hkdfExtract, expand as hkdfExpand } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { b64decode, b64encode, concat, be32 } from "./b64.js";
import { LegRecord, RecordClass, IdentityHalf, recordAadV1 } from "./leg.js";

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

export interface RecordCodec {
  readonly version: number;
  readonly layoutByte: number;
  seal(dek: Uint8Array, input: SealInput, plaintext: Uint8Array, nonceSeed?: Uint8Array): SealedRecord;
  open(dek: Uint8Array, input: OpenInput, ciphertext: Uint8Array): Uint8Array;
}

export interface SealInput {
  sessionUuid: Uint8Array;
  wireSessionId: string;
  epoch: number;
  senderKid: string;
  idx: number;
  recordClass: RecordClass;
  identity: IdentityHalf;
}

export interface OpenInput {
  sessionUuid: Uint8Array;
  wireSessionId: string;
  leg: LegRecord;
  recordClass: RecordClass;
  identity: IdentityHalf;
}

/** The sender subkey derivation (byte-identical with the crate). */
export function senderSubkey(dek: Uint8Array, sessionUuid: Uint8Array, epoch: number, senderKid: Uint8Array): Uint8Array {
  const salt = concat(sessionUuid, be32(epoch));
  const info = concat(new TextEncoder().encode("hypercli/enc/v1/sender/"), senderKid);
  const prk = hkdfExtract(sha256, dek, salt);
  return new Uint8Array(hkdfExpand(sha256, prk, info, 32));
}

class V1Codec implements RecordCodec {
  readonly version = 1;
  readonly layoutByte = 0x02;

  seal(dek: Uint8Array, input: SealInput, plaintext: Uint8Array, nonceSeed?: Uint8Array): SealedRecord {
    const nonce = nonceSeed ?? crypto.getRandomValues(new Uint8Array(24));
    if (nonce.length !== 24) throw new CryptoError("nonce must be 24 bytes");
    const senderKid = b64decode(input.senderKid);
    const subkey = senderSubkey(dek, input.sessionUuid, input.epoch, senderKid);
    const leg: LegRecord = { v: 1, epoch: input.epoch, sender: input.senderKid, idx: input.idx, n: b64encode(nonce) };
    const aad = recordAadV1({
      sessionUuid: input.sessionUuid, wireSessionId: input.wireSessionId, leg,
      recordClass: input.recordClass, identity: input.identity, senderKidBytes: senderKid, nonce,
    });
    const cipher = xchacha20poly1305(subkey, nonce, aad);
    const sealed = cipher.encrypt(plaintext);
    return { ciphertext: b64encode(sealed), leg };
  }

  open(dek: Uint8Array, input: OpenInput, ciphertext: Uint8Array): Uint8Array {
    const senderKid = b64decode(input.leg.sender);
    const nonce = b64decode(input.leg.n);
    if (nonce.length !== 24) throw new CryptoError("nonce must be 24 bytes");
    const subkey = senderSubkey(dek, input.sessionUuid, input.leg.epoch, senderKid);
    const aad = recordAadV1({
      sessionUuid: input.sessionUuid, wireSessionId: input.wireSessionId, leg: input.leg,
      recordClass: input.recordClass, identity: input.identity, senderKidBytes: senderKid, nonce,
    });
    const cipher = xchacha20poly1305(subkey, nonce, aad);
    try {
      return cipher.decrypt(ciphertext);
    } catch {
      throw new CryptoError("record failed to decrypt");
    }
  }
}

const REGISTRY: ReadonlyMap<number, RecordCodec> = new Map([[1, new V1Codec()]]);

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
