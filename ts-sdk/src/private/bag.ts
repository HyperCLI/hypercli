/**
 * The key bag wraps the session epoch's private key in one HPKE stanza per
 * authorized recipient, every stanza signed (the stanza-bytes signature —
 * `0x01 ‖ recipient_kid ‖ kem ‖ enc ‖ ct` — byte-identical with the
 * crate's canonical encoding). The TS module is the cross-stack testing
 * bed: the fixtures' whole force is byte-identical interop with the crate.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { b64decode, b64encode, concat, be32 } from "./b64.js";
import { sealBase, openBase, KEYBAG_INFO } from "./hpke.js";
import { sign, verifyStrict } from "./keys.js";
import { KeySetPrivate, KeySetPublic } from "./keys.js";
import { wrapAad } from "./leg.js";
import { epochPkOf } from "./record.js";

export const STANZA_SIG_LABEL = new TextEncoder().encode("hypercli/keybag-stanza/v1");
export const KEM_X25519 = "x25519";

export interface Stanza {
  recipient_kid: string;
  kem: string;
  enc: string;
  ct: string;
  wrapped_by: string;
  wrapped_at: number;
  sig: string;
}

export class UnrecognizedWrapError extends Error {}

/** The canonical stanza bytes (the signature's coverage). */
export function stanzaBytes(stanza: Stanza): Uint8Array {
  const kid = b64decode(stanza.recipient_kid);
  const kem = new TextEncoder().encode(stanza.kem);
  const enc = b64decode(stanza.enc);
  const ct = b64decode(stanza.ct);
  if (kid.length > 255 || kem.length > 255) throw new UnrecognizedWrapError();
  if (enc.length !== 32 || ct.length !== 48) throw new UnrecognizedWrapError();
  return concat(new Uint8Array([0x01, kid.length]), kid,
               new Uint8Array([kem.length]), kem, enc, ct);
}

/** The stanza signature message. */
export function stanzaMessage(sessionUuid: Uint8Array, epoch: number, recipientKid: Uint8Array, stanza: Stanza): Uint8Array {
  return concat(STANZA_SIG_LABEL, sessionUuid, be32(epoch), recipientKid,
               new Uint8Array(sha256(stanzaBytes(stanza))));
}

export function signStanza(signingKey: Uint8Array, sessionUuid: Uint8Array, epoch: number,
                           recipientKid: Uint8Array, stanza: Stanza): string {
  return b64encode(sign(signingKey, stanzaMessage(sessionUuid, epoch, recipientKid, stanza)));
}

export function verifyStanza(wrapperSigPk: Uint8Array, sessionUuid: Uint8Array, epoch: number,
                             recipientKid: Uint8Array, stanza: Stanza): void {
  const signature = b64decode(stanza.sig);
  if (signature.length !== 64) throw new UnrecognizedWrapError();
  if (!verifyStrict(wrapperSigPk, signature, stanzaMessage(sessionUuid, epoch, recipientKid, stanza))) {
    throw new UnrecognizedWrapError();
  }
}

/** Wrap the session sk for a recipient (fresh encapsulation per stanza;
 * the envelope is byte-identical with the v1 wrap — only the wrapped
 * secret changed). */
export function wrapSessionKey(wrapper: KeySetPrivate, wrapperKid: string, recipient: KeySetPublic,
                               sessionUuid: Uint8Array, epoch: number, sk: Uint8Array,
                               nowSeconds: number, ikmE?: Uint8Array): Stanza {
  const recipientKid = b64decode(recipient.wrap_kid);
  const wrapPk = b64decode(recipient.wrap_pk);
  const aad = wrapAad(sessionUuid, epoch, recipientKid);
  const { enc, ct } = sealBase(wrapPk, KEYBAG_INFO, aad, sk, ikmE);
  const stanza: Stanza = {
    recipient_kid: recipient.wrap_kid,
    kem: KEM_X25519,
    enc: b64encode(enc),
    ct: b64encode(ct),
    wrapped_by: wrapperKid,
    wrapped_at: nowSeconds,
    sig: "",
  };
  stanza.sig = signStanza(wrapper.sig_sk, sessionUuid, epoch, recipientKid, stanza);
  return stanza;
}

/** Open one's own stanza and recover the session sk (unknown-`kem`
 * stanzas are never reached here). */
export function unwrapSessionKey(stanza: Stanza, secret: KeySetPrivate,
                                 sessionUuid: Uint8Array, epoch: number): Uint8Array {
  if (stanza.kem !== KEM_X25519) throw new UnrecognizedWrapError();
  const recipientKid = b64decode(stanza.recipient_kid);
  const aad = wrapAad(sessionUuid, epoch, recipientKid);
  const sk = openBase(b64decode(stanza.enc), secret.wrap_sk, KEYBAG_INFO, aad, b64decode(stanza.ct));
  if (sk.length !== 32) throw new UnrecognizedWrapError();
  return sk;
}

/** The pk↔sk confirmation check at bag open (wired in every stack): the
 * unwrapped private half must derive exactly the epoch's served/uploaded
 * public key — a mismatched pair refuses loudly, never a wrong-key
 * unlock. */
export function confirmEpochKey(sk: Uint8Array, expectedPk: Uint8Array): void {
  const derived = epochPkOf(sk);
  if (derived.length !== expectedPk.length ||
      derived.some((byte, index) => byte !== expectedPk[index])) {
    throw new Error("the session key does not confirm against the epoch public key");
  }
}

/** First-writer-wins with byte-identity (a conflicting rewrite is surfaced). */
export function stanzaConflicts(existing: Stanza, incoming: Stanza): boolean {
  return existing.enc !== incoming.enc || existing.ct !== incoming.ct || existing.wrapped_by !== incoming.wrapped_by;
}
