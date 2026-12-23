/**
 * The v2 API red batch — the target contract, RED until M2 lands (the
 * module imports fail on the current code; those errors are the
 * recorded verbatim failures). The TS twin of the crate's v2 surface:
 *
 * - `mintEpochKey` / `epochPkOf` / `confirmEpochKey` — the
 *   per-(session,epoch) X25519 keypair that replaces the DEK, with the
 *   pk↔sk check wired at bag open;
 * - the v2 codec: per-record DHKEM(X25519) ephemeral-static to the
 *   epoch pk, XChaCha20-Poly1305 keyed by the HPKE schedule with the
 *   WIRE `n` as the nonce, `enc` inside the sealed body, per-final
 *   Ed25519 signatures (`enc ‖ ct ‖ sig(64)`, the signature over
 *   (record AAD ‖ ct)), unsigned records surfaced as unsigned;
 * - the stanza machinery wrapping the 32-byte session sk
 *   (`wrapSessionKey` / `unwrapSessionKey`);
 * - the golden fixtures: v2-only sections (delta, signed user turn,
 *   signed item final, backend unsigned row) with byte-identical
 *   vectors across both stacks.
 */
import { describe, expect, it } from "vitest";
import golden from "../../fixtures/private-sessions/golden.json";
import { b64decode, b64encode, hexToBytes } from "../src/private/b64.js";
import { wrapSessionKey, unwrapSessionKey, confirmEpochKey, type Stanza } from "../src/private/bag.js";
import { mintEpochKey, epochPkOf, getCodec, type SealedRecord } from "../src/private/record.js";
import { generateKeySet, keySetFromSeeds, keySetPublic, validatePublicKeySet } from "../src/private/keys.js";
import { RecordClass } from "../src/private/leg.js";

const SESSION_UUID = new Uint8Array(16).map((_, i) => i);
const WIRE = "ts-v2-red";
const FIXTURE = golden as {
  version: number;
  epoch_key: { sk: string; pk: string };
  keys: Record<string, { seed_sig: string; seed_wrap: string; public: unknown }>;
  records: Record<string, { sealed: { ciphertext: string; leg: { v: number; n: string } }; signature?: string }>;
  plaintexts: Record<string, string>;
};

describe("the epoch keypair (the DEK replacement)", () => {
  it("mints, derives the pk, and confirms the pk↔sk pair", () => {
    const key = mintEpochKey();
    expect(epochPkOf(key.sk)).toEqual(key.pk);
    expect(() => confirmEpochKey(key.sk, key.pk)).not.toThrow();
    const wrong = new Uint8Array(key.pk);
    wrong[0] ^= 1;
    expect(() => confirmEpochKey(key.sk, wrong)).toThrow();
  });
});

describe("the v2 codec", () => {
  const key = mintEpochKey();
  const sender = generateKeySet();
  const senderPublic = keySetPublic(sender);

  it("seals per-record HPKE with the wire nonce and opens with the sk", () => {
    const codec = getCodec(2);
    const seed = { nonce: new Uint8Array(24).fill(0x41), ikmE: new Uint8Array(32).fill(0x42) };
    const sealed = codec.seal(key, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, epoch: 1,
      senderKid: senderPublic.sig_kid, idx: 1,
      recordClass: RecordClass.AgentUpdate, identity: {},
      signature: { kind: "unsigned" }, seed,
    }, new TextEncoder().encode("delta bytes")) as SealedRecord;
    expect(sealed.leg.v).toBe(2);
    expect(sealed.leg.n).toBe(b64encode(seed.nonce));
    // enc(32) rides inside the body: enc ‖ ct (16-byte tag floor).
    expect(b64decode(sealed.ciphertext).length).toBe(32 + "delta bytes".length + 16);
    const opened = codec.open(key, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: sealed.leg,
      recordClass: RecordClass.AgentUpdate, identity: {},
    }, b64decode(sealed.ciphertext), undefined);
    expect(new TextDecoder().decode(opened.plaintext)).toBe("delta bytes");
    expect(opened.signed).toBe(false);
  });

  it("signs finals per record and verifies at open", () => {
    const codec = getCodec(2);
    const sealed = codec.seal(key, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, epoch: 1,
      senderKid: senderPublic.sig_kid, idx: 1,
      recordClass: RecordClass.UserTurn, identity: {},
      signature: { kind: "signed", sigSk: sender.sig_sk },
    }, new TextEncoder().encode("the signed user turn")) as SealedRecord;
    expect(b64decode(sealed.ciphertext).length)
      .toBe(32 + "the signed user turn".length + 16 + 64);
    const [sigPk] = validatePublicKeySet(senderPublic.sig_pk, senderPublic.wrap_pk);
    const opened = codec.open(key, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: sealed.leg,
      recordClass: RecordClass.UserTurn, identity: {},
    }, b64decode(sealed.ciphertext), b64decode(sigPk));
    expect(opened.signed).toBe(true);
    // A tampered signature refuses, never silently downgrades.
    const tampered = b64decode(sealed.ciphertext);
    tampered[tampered.length - 1] ^= 1;
    expect(() => codec.open(key, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: sealed.leg,
      recordClass: RecordClass.UserTurn, identity: {},
    }, tampered, b64decode(sigPk))).toThrow();
  });
});

describe("the stanza machinery wraps the session sk", () => {
  it("keeps the byte-identical envelope and confirms the epoch key", () => {
    const key = mintEpochKey();
    const wrapper = generateKeySet();
    const wrapperPublic = keySetPublic(wrapper);
    const recipient = generateKeySet();
    const recipientPublic = keySetPublic(recipient);
    const stanza = wrapSessionKey(wrapper, wrapperPublic.sig_kid, recipientPublic,
      SESSION_UUID, 1, key.sk, 1_700_000_000) as Stanza;
    expect(b64decode(stanza.enc).length).toBe(32);
    expect(b64decode(stanza.ct).length).toBe(48);
    const sk = unwrapSessionKey(stanza, recipient, SESSION_UUID, 1);
    expect(sk).toEqual(key.sk);
    expect(() => confirmEpochKey(sk, key.pk)).not.toThrow();
  });
});

describe("the golden fixtures are v2-only", () => {
  it("carries the v2 vector set and conforms", () => {
    expect(FIXTURE.version).toBe(2);
    for (const section of ["delta", "user_turn", "item_final", "backend_row"]) {
      expect(FIXTURE.records[section], `the v2 vector set carries ${section}`).toBeDefined();
      expect(FIXTURE.records[section].sealed.leg.v).toBe(2);
    }
    expect(FIXTURE.records.user_turn.signature).toBeDefined();
    expect(FIXTURE.records.item_final.signature).toBeDefined();
    expect(FIXTURE.records.backend_row.signature).toBeUndefined();

    // Byte-identical conformance: re-derive the delta vector from the
    // pinned inputs (the crate produced the same bytes). The delta is
    // unsigned, so the pinned sender's public kid is the only sender
    // input the seal needs; the signed vectors carry the sender's seeds.
    const key = { sk: b64decode(FIXTURE.epoch_key.sk), pk: b64decode(FIXTURE.epoch_key.pk) };
    expect(() => confirmEpochKey(key.sk, key.pk)).not.toThrow();
    const sender = keySetFromSeeds(hexToBytes(FIXTURE.keys.sender.seed_sig),
      hexToBytes(FIXTURE.keys.sender.seed_wrap));
    const senderPublic = keySetPublic(sender);
    const codec = getCodec(2);
    const vector = FIXTURE.records.delta as {
      sealed: { ciphertext: string; leg: { idx: number } };
      seed: { nonce: string; ikm_e: string };
    };
    const sealed = codec.seal(key, {
      sessionUuid: SESSION_UUID,
      wireSessionId: (golden as { wire_session_id: string }).wire_session_id,
      epoch: 1,
      senderKid: senderPublic.sig_kid,
      idx: vector.sealed.leg.idx,
      recordClass: RecordClass.AgentUpdate,
      identity: {},
      signature: { kind: "unsigned" },
      seed: { nonce: hexToBytes(vector.seed.nonce), ikmE: hexToBytes(vector.seed.ikm_e) },
    }, new TextEncoder().encode(FIXTURE.plaintexts.delta)) as SealedRecord;
    expect(sealed.ciphertext).toBe(vector.sealed.ciphertext);
    expect(sealed.leg.n).toBe((FIXTURE.records.delta.sealed.leg as { n: string }).n);
  });
});
