/**
 * Strict canonical base64url (no padding, no standard alphabet). The
 * strictness is interop-load-bearing: kids and nonces are computed over
 * decoded canonical bytes, and two stacks' decoders must agree.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Encode to canonical base64url without padding. */
export function b64encode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const word = (b0 << 16) | (b1 << 8) | b2;
    const quanta = [
      ALPHABET[(word >>> 18) & 63],
      ALPHABET[(word >>> 12) & 63],
      ALPHABET[(word >>> 6) & 63],
      ALPHABET[word & 63],
    ];
    const keep = bytes.length - i >= 3 ? 4 : bytes.length - i + 1;
    out += quanta.slice(0, keep).join("");
  }
  return out;
}

/** One undifferentiated malformation error — never a distinct signal. */
export class EncodingError extends Error {
  constructor() {
    super("malformed encoding");
  }
}

/** Decode canonical base64url; padding/standard alphabet/non-canonical trailing bits rejected. */
export function b64decode(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  if (!bytes.length || bytes.length % 4 === 1) throw new EncodingError();
  const groups = Math.ceil(bytes.length / 4);
  const out = new Uint8Array(Math.floor((bytes.length * 3) / 4));
  let cursor = 0;
  for (let index = 0; index < groups; index++) {
    const group = bytes.subarray(index * 4, index * 4 + 4);
    const last = index + 1 === groups;
    if (group.length !== 4 && !last) throw new EncodingError();
    let word = 0;
    for (const symbol of group) word = (word << 6) | symbolValue(symbol);
    const [byteCount, slackBits] =
      group.length === 4 ? [3, 0] : group.length === 3 ? [2, 2] : group.length === 2 ? [1, 4] : [0, 0];
    if (slackBits > 0 && (word & ((1 << slackBits) - 1)) !== 0) throw new EncodingError();
    const packed = (word << (24 - 6 * group.length)) >>> 0;
    const be = new Uint8Array([(packed >>> 16) & 0xff, (packed >>> 8) & 0xff, packed & 0xff]);
    out.set(be.subarray(0, byteCount), cursor);
    cursor += byteCount;
  }
  return out.subarray(0, cursor);
}

function symbolValue(symbol: number): number {
  if (symbol >= 65 && symbol <= 90) return symbol - 65;
  if (symbol >= 97 && symbol <= 122) return symbol - 97 + 26;
  if (symbol >= 48 && symbol <= 57) return symbol - 48 + 52;
  if (symbol === 45) return 62;
  if (symbol === 95) return 63;
  throw new EncodingError();
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const p of parts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  return out;
}

export function be32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

export function be64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

export function u16be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}
