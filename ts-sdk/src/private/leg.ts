/**
 * The leg record: `_meta["com.hypercli/encrypted-leg"] = {v, epoch,
 * sender, idx, n}` — the closed five-field correlation record (the second
 * ratified `_meta` exception). Correlation only: no content, no secrets,
 * never a lifecycle trigger; no sixth field ever joins it.
 */

export const LEG_META_KEY = "com.hypercli/encrypted-leg";

export interface LegRecord {
  v: number;
  epoch: number;
  sender: string;
  idx: number;
  n: string;
}

export function detectLeg(meta: unknown): LegRecord | null {
  if (typeof meta !== "object" || meta === null) return null;
  const record = (meta as Record<string, unknown>)[LEG_META_KEY];
  return typeof record === "object" && record !== null ? (record as LegRecord) : null;
}

/** The record class: 1 = the prompt carriage, 2 = the session/update carriage. */
export enum RecordClass {
  UserTurn = 1,
  AgentUpdate = 2,
}

/** The visible identity half (D3=A): a closed, versioned, content-free set. */
export interface IdentityHalf {
  kind?: string;
  messageId?: string;
  toolCallId?: string;
  compactionId?: string;
  agentId?: string;
}

export function identityFlags(identity: IdentityHalf): number {
  let flags = 0;
  if (identity.kind !== undefined) flags |= 1 << 0;
  if (identity.messageId !== undefined) flags |= 1 << 1;
  if (identity.toolCallId !== undefined) flags |= 1 << 2;
  if (identity.compactionId !== undefined) flags |= 1 << 3;
  if (identity.agentId !== undefined) flags |= 1 << 4;
  return flags;
}

const DOMAIN_LABEL = new TextEncoder().encode("hypercli/enc/v2\0");
const V2_LAYOUT_BYTE = 0x03;
const WRAP_LAYOUT_BYTE = 0x01;
const KEYBAG_LABEL = new TextEncoder().encode("hypercli/keybag/v1");

function textBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function textLength(bytes: Uint8Array): Uint8Array {
  if (bytes.length > 0xffff) throw new RangeError("Record identity field too long");
  return u16be(bytes.length);
}

function u8(value: number): Uint8Array {
  if (value > 0xff) throw new RangeError("Record field exceeds one byte");
  return new Uint8Array([value]);
}

/** The v2 record AAD — the exact pinned layout (byte-identical with the
 * crate): the layout byte is a function of enc_v (v2 → 0x03), the domain
 * label is hypercli/enc/v2, and the version field binds the codec. */
export function recordAadV2(input: {
  sessionUuid: Uint8Array;
  wireSessionId: string;
  leg: LegRecord;
  recordClass: RecordClass;
  identity: IdentityHalf;
  senderKidBytes: Uint8Array;
  nonce: Uint8Array;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  parts.push(u8(V2_LAYOUT_BYTE));
  parts.push(DOMAIN_LABEL);
  parts.push(be32(input.leg.v));
  parts.push(input.sessionUuid);
  const wire = textBytes(input.wireSessionId);
  parts.push(textLength(wire));
  parts.push(wire);
  parts.push(be32(input.leg.epoch));
  parts.push(u8(input.senderKidBytes.length));
  parts.push(input.senderKidBytes);
  const idxBytes = be64(BigInt(input.leg.idx));
  parts.push(idxBytes);
  parts.push(input.nonce);
  parts.push(u8(input.recordClass));
  parts.push(u8(identityFlags(input.identity)));
  if (input.identity.kind !== undefined) {
    const kind = textBytes(input.identity.kind);
    parts.push(u8(kind.length));
    parts.push(kind);
  }
  const flagged: Array<[string, number]> = [];
  if (input.identity.messageId !== undefined) flagged.push([input.identity.messageId, 1]);
  if (input.identity.toolCallId !== undefined) flagged.push([input.identity.toolCallId, 2]);
  if (input.identity.compactionId !== undefined) flagged.push([input.identity.compactionId, 3]);
  if (input.identity.agentId !== undefined) flagged.push([input.identity.agentId, 4]);
  flagged.sort((a, b) => a[1] - b[1]);
  for (const [value] of flagged) {
    const bytes = textBytes(value);
    parts.push(textLength(bytes));
    parts.push(bytes);
  }
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const p of parts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  return out;
}

/** The binary wrap AAD (§2.3 rule 6). */
export function wrapAad(sessionUuid: Uint8Array, epoch: number, recipientKid: Uint8Array): Uint8Array {
  const parts = [u8(WRAP_LAYOUT_BYTE), KEYBAG_LABEL, u8(0), sessionUuid, be32(epoch),
    u8(recipientKid.length), recipientKid];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const p of parts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  return out;
}

// Local imports of the byte helpers (kept explicit for module isolation).
import { be32, be64, u16be } from "./b64.js";
