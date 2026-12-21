import { describe, expect, it } from "vitest";

import {
  b64decode, b64encode, hexToBytes, bytesToHex, concat, be32, be64, u16be,
  LEG_META_KEY, LegRecord, RecordClass, IdentityHalf, recordAadV1, wrapAad,
  getCodec, versions, UnsupportedVersionError, senderSubkey,
  generateKeySet, keySetPublic, kid, birationalSafe, checkGeneratedPair,
  verifyStrict, sign, validatePublicKeySet, isLowOrderX25519,
  encap, decap, sealBase, openBase,
  pairingSide, verifyPeer, shared, sasCode, SasError,
  exchangeLine, ceremonySas, sasDigits, admissionMessage,
  deriveKeyPair, keySchedule,
  newView, observeP0, addMember, accepts, GenerationRegressionError,
  wrapDek, unwrapDek, verifyStanza, stanzaBytes, Stanza,
  KeySetPrivate,
} from "../src/private/index.js";
import { ed25519, x25519, edwardsToMontgomery } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

// The canonical golden fixtures — the SAME file the Rust crate reads.
import golden from "../../fixtures/private-sessions/golden.json";
const FIXTURE = golden as {
  bag: { sender_subkey: string; stanza: Stanza & { wrapped_at: number }; wrap_aad: string };
  dek: string;
  keys: Record<"wrapper" | "recipient", { public: { sig_kid: string; sig_pk: string; wrap_kid: string; wrap_pk: string } }>;
  records: {
    prompt: { aad: string; sealed: { ciphertext: string; leg: LegRecord } };
    update: { aad: string; sealed: { ciphertext: string; leg: LegRecord } };
  };
  sas: { admitter_seed: string; applicant_seed: string; pairing_id: string; code: string; canonical: string };
};

/** The 32-character unambiguous SAS alphabet: 0-9 and A-Z minus I, L,
 * O, U — the crate's `SAS_ALPHABET` twin, pinned as a literal so a
 * drift in either stack fails here. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const GROUPED = new RegExp(`^[${ALPHABET}]{4}-[${ALPHABET}]{4}$`);

const SESSION_UUID = hexToBytes("000102030405060708090a0b0c0d0e0f");
const WRAPPER_SEED = new Uint8Array(32).fill(0x11);
const WRAPPER_WRAP_SEED = new Uint8Array(32).fill(0x12);
const RECIPIENT_SEED = new Uint8Array(32).fill(0x13);
const RECIPIENT_WRAP_SEED = new Uint8Array(32).fill(0x14);
const DEK = hexToBytes(
  "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf",
);
const WIRE = "golden-wire-session";

function seededKey(sig: Uint8Array, wrap: Uint8Array): KeySetPrivate {
  return { sig_sk: new Uint8Array(sig), wrap_sk: new Uint8Array(wrap) };
}

describe("strict canonical base64url", () => {
  it("round-trips canonical values", () => {
    const values = ["f", "fo", "foo", "foob", "fooba", "foobar"].map((s) => new TextEncoder().encode(s));
    values.push(new Uint8Array(32), new Uint8Array(48), new Uint8Array(64));
    for (const value of values) {
      const encoded = b64encode(value);
      expect(encoded).not.toContain("=");
      expect(bytesToHex(b64decode(encoded))).toBe(bytesToHex(value));
    }
  });
  it("rejects padding, standard alphabet, and non-canonical trailing bits", () => {
    expect(() => b64decode("QQ==")).toThrow();
    expect(() => b64decode("a+b/")).toThrow();
    expect(() => b64decode("QR")).toThrow(); // non-zero trailing bits
    expect(() => b64decode("A")).toThrow();
  });
});

describe("the golden fixtures are byte-identical with the crate", () => {
  it("the key sets", () => {
    const wrapper = keySetPublic(seededKey(WRAPPER_SEED, WRAPPER_WRAP_SEED));
    expect(wrapper).toEqual(FIXTURE.keys.wrapper.public);
    const recipient = keySetPublic(seededKey(RECIPIENT_SEED, RECIPIENT_WRAP_SEED));
    expect(recipient).toEqual(FIXTURE.keys.recipient.public);
  });
  it("the bag stanza, the sender subkey, and the wrap AAD", () => {
    const wrapper = keySetPublic(seededKey(WRAPPER_SEED, WRAPPER_WRAP_SEED));
    const recipient = keySetPublic(seededKey(RECIPIENT_SEED, RECIPIENT_WRAP_SEED));
    const stanza = wrapDek(
      seededKey(WRAPPER_SEED, WRAPPER_WRAP_SEED), wrapper.sig_kid, recipient,
      SESSION_UUID, 1, DEK, 1_700_000_000, hexToBytes("2121212121212121212121212121212121212121212121212121212121212121"),
    );
    expect(stanza).toEqual(FIXTURE.bag.stanza);
    const subkey = senderSubkey(DEK, SESSION_UUID, 1, b64decode(wrapper.sig_kid));
    expect(bytesToHex(subkey)).toBe(FIXTURE.bag.sender_subkey);
    const aad = wrapAad(SESSION_UUID, 1, b64decode(recipient.wrap_kid));
    expect(bytesToHex(aad)).toBe(FIXTURE.bag.wrap_aad);
  });
  it("both record carriages and their AADs", () => {
    const wrapper = keySetPublic(seededKey(WRAPPER_SEED, WRAPPER_WRAP_SEED));
    const codec = getCodec(1);
    const promptIdentity: IdentityHalf = { agentId: "golden-agent" };
    const prompt = codec.seal(DEK, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, epoch: 1,
      senderKid: wrapper.sig_kid, idx: 1, recordClass: RecordClass.UserTurn, identity: promptIdentity,
    }, new TextEncoder().encode("the golden prompt: beauty is truth"), hexToBytes("31".repeat(24)));
    expect(prompt.ciphertext).toBe(FIXTURE.records.prompt.sealed.ciphertext);
    expect(prompt.leg).toEqual(FIXTURE.records.prompt.sealed.leg);
    expect(bytesToHex(recordAadV1({
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: prompt.leg,
      recordClass: RecordClass.UserTurn, identity: promptIdentity,
      senderKidBytes: b64decode(wrapper.sig_kid), nonce: b64decode(prompt.leg.n),
    }))).toBe(FIXTURE.records.prompt.aad);

    const updateIdentity: IdentityHalf = { kind: "agent_message_chunk", messageId: "golden-run" };
    const update = codec.seal(DEK, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, epoch: 1,
      senderKid: wrapper.sig_kid, idx: 2, recordClass: RecordClass.AgentUpdate, identity: updateIdentity,
    }, new TextEncoder().encode("the golden turn item final"), hexToBytes("32".repeat(24)));
    expect(update.ciphertext).toBe(FIXTURE.records.update.sealed.ciphertext);
    expect(update.leg).toEqual(FIXTURE.records.update.sealed.leg);
    expect(bytesToHex(recordAadV1({
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: update.leg,
      recordClass: RecordClass.AgentUpdate, identity: updateIdentity,
      senderKidBytes: b64decode(wrapper.sig_kid), nonce: b64decode(update.leg.n),
    }))).toBe(FIXTURE.records.update.aad);
  });
  it("round-trips through the codec and opens the crate's ciphertexts", () => {
    const codec = getCodec(1);
    const prompt = FIXTURE.records.prompt;
    const opened = codec.open(DEK, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: prompt.sealed.leg,
      recordClass: RecordClass.UserTurn, identity: { agentId: "golden-agent" },
    }, b64decode(prompt.sealed.ciphertext));
    expect(new TextDecoder().decode(opened)).toBe("the golden prompt: beauty is truth");
    const update = codec.open(DEK, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: FIXTURE.records.update.sealed.leg,
      recordClass: RecordClass.AgentUpdate, identity: { kind: "agent_message_chunk", messageId: "golden-run" },
    }, b64decode(FIXTURE.records.update.sealed.ciphertext));
    expect(new TextDecoder().decode(update)).toBe("the golden turn item final");
  });
  it("the stanza signature verifies and the bag opens cross-stack", () => {
    const wrapper = keySetPublic(seededKey(WRAPPER_SEED, WRAPPER_WRAP_SEED));
    verifyStanza(b64decode(wrapper.sig_pk), SESSION_UUID, 1, b64decode(FIXTURE.keys.recipient.public.wrap_kid),
                 FIXTURE.bag.stanza);
    const dek = unwrapDek(FIXTURE.bag.stanza, seededKey(RECIPIENT_SEED, RECIPIENT_WRAP_SEED), SESSION_UUID, 1);
    expect(bytesToHex(dek)).toBe(bytesToHex(DEK));
  });
});

describe("F5 — the RFC 9180 A.2.1 vectors (the crate's hpke.rs test, mirrored assertion-for-assertion)", () => {
  it("pkRm derivation, enc, shared_secret, key, base_nonce, and the sequence-0 ciphertext", () => {
    const info = hexToBytes("4f6465206f6e2061204772656369616e2055726e");
    const ikmE = hexToBytes("909a9b35d3dc4713a5e72a4da274b55d3d3821a37e5d099e74a647db583a904b");
    const ikmR = hexToBytes("1ac01f181fdf9f352797655161c58b75c656a6cc2716dcb66372da835542e1df");
    const pt = hexToBytes("4265617574792069732074727574682c20747275746820626561757479");
    const aad = hexToBytes("436f756e742d30");

    const { sk: skR, pk: pkR } = deriveKeyPair(ikmR);
    expect(bytesToHex(pkR)).toBe("4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a");
    const { enc, shared } = encap(pkR, ikmE);
    expect(bytesToHex(enc)).toBe("1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a");
    expect(bytesToHex(shared)).toBe("0bbe78490412b4bbea4812666f7916932b828bba79942424abb65244930d69a7");

    const schedule = keySchedule(shared, info);
    expect(bytesToHex(schedule.key)).toBe("ad2744de8e17f4ebba575b3f5f5a8fa1f69c2a07f6e7500bc60ca6e3e3ec1c91");
    expect(bytesToHex(schedule.baseNonce)).toBe("5c4d98150661b848853b547f");

    const sealed = sealBase(pkR, info, aad, pt, ikmE);
    expect(bytesToHex(sealed.enc)).toBe("1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a");
    expect(bytesToHex(sealed.ct)).toBe(
      "1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db21993c62ce81883d2dd1b51a28");
    const opened = openBase(sealed.enc, skR, info, aad, sealed.ct);
    expect(bytesToHex(opened)).toBe(bytesToHex(pt));
  });
});

describe("F6 — the X25519 negatives", () => {
  it("(a) encap to a low-order pkR aborts", () => {
    expect(() => encap(new Uint8Array(32))).toThrow();
  });
  it("(b) decap of a low-order enc aborts", () => {
    expect(() => decap(new Uint8Array(32), new Uint8Array(32).fill(9))).toThrow();
  });
  it("(c) the low-order wrap_kid is refused at registration", () => {
    const good = generateKeySet();
    const public_ = keySetPublic(good);
    expect(() => validatePublicKeySet(public_.sig_pk, b64encode(new Uint8Array(32)))).toThrow();
    expect(isLowOrderX25519(new Uint8Array(32))).toBe(true);
  });
});

describe("F7 — strict Ed25519 verification", () => {
  it("the (R, S+L) twin fails", () => {
    const keySet = generateKeySet();
    const pk = b64decode(keySetPublic(keySet).sig_pk);
    const message = new TextEncoder().encode("hypercli");
    const signature = sign(keySet.sig_sk, message);
    expect(verifyStrict(pk, signature, message)).toBe(true);
    const L_BYTES = hexToBytes("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010");
    const twin = new Uint8Array(signature);
    let carry = 0;
    for (let i = 0; i < 32; i++) {
      const sum = twin[32 + i] + L_BYTES[i] + carry;
      twin[32 + i] = sum & 0xff;
      carry = sum >> 8;
    }
    expect(verifyStrict(pk, twin, message)).toBe(false);
  });
  it("non-canonical point encodings fail", () => {
    const keySet = generateKeySet();
    const pk = b64decode(keySetPublic(keySet).sig_pk);
    const message = new TextEncoder().encode("hypercli");
    const signature = sign(keySet.sig_sk, message);
    // The last byte's high bits are the x-sign bit + non-canonical y
    // markers: XOR a bit that is GUARANTEED to differ (the sign bit).
    const bad = new Uint8Array(pk);
    bad[31] ^= 0x80;
    if (bytesToHex(bad) === bytesToHex(pk)) bad[31] ^= 0x40;
    expect(verifyStrict(bad, signature, message)).toBe(false);
  });
});

describe("F15 — the birational refusal (the TS mint's self-check)", () => {
  it("a seed-converted pair is refused", () => {
    const seed = new Uint8Array(32).map((_, i) => i);
    const sigPk = ed25519.getPublicKey(seed);
    const montgomery = edwardsToMontgomery(sigPk);
    expect(birationalSafe(sigPk, montgomery)).toBe(false);
    const fresh = generateKeySet();
    expect(() => checkGeneratedPair(fresh)).not.toThrow();
  });
});

describe("B1 — two independent mints carry distinct identities", () => {
  it("sig/wrap halves and kids differ across two generateKeySet() calls", () => {
    // The Rust half of this pin guards the zeroize-before-boxing bug that
    // gave every mint one shared signing identity; the TS mint was never
    // affected, but the pin is normative in BOTH generation stacks so a
    // future refactor of either mint cannot reintroduce the class.
    const a = keySetPublic(generateKeySet());
    const b = keySetPublic(generateKeySet());
    expect(a.sig_pk).not.toBe(b.sig_pk);
    expect(a.sig_kid).not.toBe(b.sig_kid);
    expect(a.wrap_pk).not.toBe(b.wrap_pk);
    expect(a.wrap_kid).not.toBe(b.wrap_kid);
  });
});

describe("B6 — the pairing ceremony core (the exchange-line ferry)", () => {
  it("both sides agree on the SAS through the exchange lines", () => {
    const admitter = pairingSide(new Uint8Array(32).fill(3));
    const applicant = pairingSide(new Uint8Array(32).fill(4));
    const id = new Uint8Array(16).fill(0x11);
    const applicantLine = exchangeLine(applicant);
    const admitterLine = exchangeLine(admitter);
    const admitterCode = ceremonySas(admitter, true, id, applicantLine);
    const applicantCode = ceremonySas(applicant, false, id, admitterLine);
    expect(admitterCode).toBe(applicantCode);
    expect(admitterCode).toMatch(GROUPED);
    // A forged commitment in the peer line is refused.
    const forged = JSON.parse(applicantLine) as Record<string, string>;
    forged.commitment = b64encode(new Uint8Array(32).fill(9));
    expect(() => ceremonySas(admitter, true, id, JSON.stringify(forged))).toThrow();
  });
  it("the admission message bytes match the crate's pin", () => {
    const id = new Uint8Array(16).fill(0x11);
    const message = admissionMessage(id, "83DCH5N9",
      new Uint8Array(32).fill(0x21), new Uint8Array(32).fill(0x22));
    const expected = new Uint8Array([
      ...new TextEncoder().encode("hypercli/pairing/v1"),
      ...id,
      ...new TextEncoder().encode("83DCH5N9"),
      ...new Uint8Array(32).fill(0x21),
      ...new Uint8Array(32).fill(0x22),
    ]);
    expect(bytesToHex(message)).toBe(bytesToHex(expected));
  });
});

describe("the v2 SAS format (the crate's twin, pinned identically)", () => {
  it("the seeded golden ceremony is the cross-stack vector", () => {
    // golden.json's `sas` section — the SAME vector the Rust golden test
    // asserts and the Python mirror re-derives independently: the
    // identical 8 characters, the grouped rendering.
    const admitter = pairingSide(hexToBytes(FIXTURE.sas.admitter_seed));
    const applicant = pairingSide(hexToBytes(FIXTURE.sas.applicant_seed));
    const id = hexToBytes(FIXTURE.sas.pairing_id);
    const applicantLine = exchangeLine(applicant);
    const admitterLine = exchangeLine(admitter);
    const admitterCode = ceremonySas(admitter, true, id, applicantLine);
    const applicantCode = ceremonySas(applicant, false, id, admitterLine);
    expect(admitterCode).toBe(applicantCode);
    expect(admitterCode).toBe(FIXTURE.sas.code);
    expect(FIXTURE.sas.code).toBe("83DC-H5N9");
    expect(sasDigits(FIXTURE.sas.code)).toBe(FIXTURE.sas.canonical);
    expect(FIXTURE.sas.canonical).toBe("83DCH5N9");
    // The label pin: the commitment is exactly the documented v2
    // preimage — a v1 regression fails here first.
    expect(bytesToHex(admitter.commitment)).toBe(bytesToHex(new Uint8Array(sha256(
      concat(new TextEncoder().encode("hypercli/sas/v2"), new TextEncoder().encode("commit"), admitter.public),
    ))));
  });
  it("the code draws from the 32-character alphabet across seeded ceremonies", () => {
    const seen = new Set<string>();
    for (let seed = 0; seed < 64; seed++) {
      const admitter = pairingSide(new Uint8Array(32).fill(seed));
      const applicant = pairingSide(new Uint8Array(32).fill(seed ^ 0x5A));
      const z = shared(admitter, applicant.public);
      const code = sasCode(new TextEncoder().encode("distribution"), admitter.public, applicant.public, z);
      expect(code).toMatch(GROUPED);
      const canonical = sasDigits(code);
      expect(canonical).toHaveLength(8);
      for (const character of canonical) {
        expect(ALPHABET).toContain(character);
        seen.add(character);
      }
    }
    expect(seen.size).toBe(32);
  });
  it("normalization accepts the one identical rule", () => {
    // Hyphens strip wherever they appear — the separator is
    // presentation only, so a stray position is never an error; the
    // case fold is ASCII-scoped; whitespace is the crate's
    // `is_ascii_whitespace` class.
    expect(sasDigits("83DCH5N9")).toBe("83DCH5N9");
    expect(sasDigits("83DC-H5N9")).toBe("83DCH5N9");
    expect(sasDigits("83dc-h5n9")).toBe("83DCH5N9");
    expect(sasDigits(" 83-DC H5\nN9\t")).toBe("83DCH5N9");
    expect(sasDigits("8-3-D-C-H-5-N-9")).toBe("83DCH5N9");
    expect(sasDigits("-83DCH5N9-")).toBe("83DCH5N9");
    expect(sasDigits("83DC\fH5N9")).toBe("83DCH5N9");
  });
  it("normalization refuses loudly outside the alphabet", () => {
    // Too short, too long, the excluded glyphs (case-folded included),
    // punctuation, non-ASCII lookalikes, and the whitespace class's
    // deliberate exclusion of the vertical tab.
    for (const rejected of [
      "83DCH5N", "83DCH5N90",
      "83DC-H5NI", "83DC-H5NL", "83DC-H5NO", "83DC-H5NU", "83dc-h5ni",
      "83DC_H5N9", "83DC.H5N9",
      "83DCH5Nı", "83DCH5Nſ", "83DCH5NÉ",
      "83DC\vH5N9",
      "", "--------",
    ]) {
      expect(() => sasDigits(rejected)).toThrow(SasError);
    }
  });
  it("the key set stays out of the preimage", () => {
    // The owner's ruling pinned: the line may carry the applicant's key
    // set (its persistent identity), and the code must not move — the
    // SAS compares the channel, never the enrollee.
    const admitter = pairingSide(hexToBytes(FIXTURE.sas.admitter_seed));
    const applicant = pairingSide(hexToBytes(FIXTURE.sas.applicant_seed));
    const id = hexToBytes(FIXTURE.sas.pairing_id);
    const set = generateKeySet();
    const bare = ceremonySas(admitter, true, id, exchangeLine(applicant));
    const carried = ceremonySas(admitter, true, id, exchangeLine(applicant, keySetPublic(set)));
    expect(carried).toBe(bare);
  });
});

describe("F2 — signing determinism through the module", () => {
  it("identical signature bytes twice", () => {
    const keySet = generateKeySet();
    const message = new TextEncoder().encode("determinism");
    expect(bytesToHex(sign(keySet.sig_sk, message))).toBe(bytesToHex(sign(keySet.sig_sk, message)));
  });
});

describe("F4 — the SAS channel with the small-order abort", () => {
  it("matching channels agree; a small-order ephemeral aborts", () => {
    const admitter = pairingSide(new Uint8Array(32).fill(1));
    const applicant = pairingSide(new Uint8Array(32).fill(2));
    verifyPeer(admitter, applicant.public, applicant.commitment);
    verifyPeer(applicant, admitter.public, admitter.commitment);
    const z1 = shared(admitter, applicant.public);
    const z2 = shared(applicant, admitter.public);
    expect(bytesToHex(z1)).toBe(bytesToHex(z2));
    const code = sasCode(new TextEncoder().encode("pair-1"), admitter.public, applicant.public, z1);
    expect(code).toMatch(GROUPED);
    expect(() => shared(admitter, new Uint8Array(32))).toThrow(SasError);
  });
});

describe("F13 — the p0_generation monotonicity fence", () => {
  it("a served lower generation is refused", () => {
    const view = newView();
    observeP0(view, 3, "kid-3");
    expect(() => observeP0(view, 2, "kid-2")).toThrow(GenerationRegressionError);
    observeP0(view, 4, "kid-4");
    expect(view.p0_generation).toBe(4);
    addMember(view, "alice");
    expect(accepts(view, "alice")).toBe(true);
    expect(accepts(view, "attacker")).toBe(false);
  });
});

describe("the decoder registry", () => {
  it("walks v1 and refuses an unknown version explicitly", () => {
    expect(versions()).toEqual([1]);
    expect(getCodec(1).version).toBe(1);
    expect(() => getCodec(99)).toThrow(UnsupportedVersionError);
  });
  it("the wrapper strictness: a non-24-byte nonce is rejected on seal", () => {
    const codec = getCodec(1);
    const keySet = generateKeySet();
    expect(() => codec.seal(DEK, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, epoch: 1,
      senderKid: keySetPublic(keySet).sig_kid, idx: 1, recordClass: RecordClass.UserTurn, identity: {},
    }, new TextEncoder().encode("payload"), new Uint8Array(23))).toThrow();
    // And on open: a leg record whose n decodes to 23 bytes is refused.
    const sealed = codec.seal(DEK, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, epoch: 1,
      senderKid: keySetPublic(keySet).sig_kid, idx: 1, recordClass: RecordClass.UserTurn, identity: {},
    }, new TextEncoder().encode("payload"));
    const badLeg = { ...sealed.leg, n: b64encode(new Uint8Array(23)) };
    expect(() => codec.open(DEK, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: badLeg,
      recordClass: RecordClass.UserTurn, identity: {},
    }, b64decode(sealed.ciphertext))).toThrow();
  });
});
