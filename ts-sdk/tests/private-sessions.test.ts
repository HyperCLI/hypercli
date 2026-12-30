import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

import {
  b64decode, b64encode, hexToBytes, bytesToHex, concat,
  LegRecord, RecordClass, IdentityHalf, recordAadV2, wrapAad,
  getCodec, versions, UnsupportedVersionError,
  generateKeySet, keySetPublic, birationalSafe, checkGeneratedPair,
  verifyStrict, sign, validatePublicKeySet, isLowOrderX25519,
  encap, decap, sealBase, openBase,
  pairingSide, verifyPeer, shared, sasCode, SasError,
  exchangeLine, ceremonySas, sasDigits, admissionMessage,
  deriveKeyPair, keySchedule,
  newView, observeP0, addMember, accepts, GenerationRegressionError,
  wrapSessionKey, unwrapSessionKey, confirmEpochKey, verifyStanza, Stanza,
  keySetFromSeeds, epochKeyFromSk, epochPkOf, mintEpochKey,
} from "../src/private/index.js";
import { ed25519, edwardsToMontgomery } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

// The canonical golden fixtures — the SAME file the Rust crate reads.
import golden from "../../fixtures/private-sessions/golden.json";
const FIXTURE = golden as {
  version: number;
  session_uuid: string;
  wire_session_id: string;
  epoch_key: { sk: string; pk: string };
  bag: { stanza: Stanza & { wrapped_at: number }; wrap_aad: string };
  keys: Record<"sender" | "recipient", {
    seed_sig: string; seed_wrap: string;
    public: { sig_kid: string; sig_pk: string; wrap_kid: string; wrap_pk: string };
  }>;
  plaintexts: Record<"delta" | "user_turn" | "item_final" | "backend_row", string>;
  records: Record<"delta" | "user_turn" | "item_final" | "backend_row", {
    aad: string; signature?: string;
    seed: { nonce: string; ikm_e: string };
    sealed: { ciphertext: string; leg: LegRecord };
  }>;
  sas: { admitter_seed: string; applicant_seed: string; pairing_id: string; code: string; canonical: string };
};

/** The 32-character unambiguous SAS alphabet: 0-9 and A-Z minus I, L,
 * O, U — the crate's `SAS_ALPHABET` twin, pinned as a literal so a
 * drift in either stack fails here. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const GROUPED = new RegExp(`^[${ALPHABET}]{4}-[${ALPHABET}]{4}$`);

const SESSION_UUID = hexToBytes("000102030405060708090a0b0c0d0e0f");
const EPOCH_SK = hexToBytes(
  "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf",
);
const EPOCH_KEY = epochKeyFromSk(EPOCH_SK);
const WIRE = "golden-wire-session";

function fixtureKey(name: keyof typeof FIXTURE.keys) {
  const { seed_sig, seed_wrap } = FIXTURE.keys[name];
  return keySetFromSeeds(hexToBytes(seed_sig), hexToBytes(seed_wrap));
}

it("selects every private-session suite in the offline SDK test command", () => {
  const suites = readdirSync(new URL(".", import.meta.url))
    .filter(name => name.startsWith("private-sessions") && name.endsWith(".test.ts"))
    .map(name => `tests/${name}`);
  const selected = pkg.scripts.test.split(/\s+/);
  expect(suites.filter(file => !selected.includes(file))).toEqual([]);
});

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
  it("the key sets and the epoch keypair", () => {
    expect(FIXTURE.version).toBe(2);
    expect(FIXTURE.wire_session_id).toBe(WIRE);
    expect(b64decode(FIXTURE.epoch_key.sk)).toEqual(EPOCH_SK);
    expect(() => confirmEpochKey(b64decode(FIXTURE.epoch_key.sk), b64decode(FIXTURE.epoch_key.pk))).not.toThrow();
    const sender = keySetPublic(fixtureKey("sender"));
    expect(sender).toEqual(FIXTURE.keys.sender.public);
    const recipient = keySetPublic(fixtureKey("recipient"));
    expect(recipient).toEqual(FIXTURE.keys.recipient.public);
    // The pinned sk derives the pinned pk (the pk↔sk check passes).
    expect(b64encode(epochPkOf(EPOCH_SK))).toBe(FIXTURE.epoch_key.pk);
  });
  it("the bag stanza wraps the session sk, and the wrap AAD", () => {
    const sender = fixtureKey("sender");
    const recipient = keySetPublic(fixtureKey("recipient"));
    const stanza = wrapSessionKey(
      sender, keySetPublic(sender).sig_kid, recipient, SESSION_UUID, 1, EPOCH_SK, 1_700_000_000,
      hexToBytes("2121212121212121212121212121212121212121212121212121212121212121"),
    );
    expect(stanza).toEqual(FIXTURE.bag.stanza);
    const aad = wrapAad(SESSION_UUID, 1, b64decode(recipient.wrap_kid));
    expect(bytesToHex(aad)).toBe(FIXTURE.bag.wrap_aad);
  });
  it("all four record vectors, their AADs, and their signatures", () => {
    const codec = getCodec(2);
    const senderSet = fixtureKey("sender");
    const sender = keySetPublic(senderSet);
    const cases: Array<{ name: "delta" | "user_turn" | "item_final" | "backend_row";
                         cls: RecordClass; identity: IdentityHalf; signed: boolean }> = [
      { name: "delta", cls: RecordClass.AgentUpdate, identity: {}, signed: false },
      { name: "user_turn", cls: RecordClass.UserTurn, identity: { agentId: "golden-agent" }, signed: true },
      { name: "item_final", cls: RecordClass.AgentUpdate,
        identity: { kind: "agent_message_chunk", messageId: "golden-run" }, signed: true },
      { name: "backend_row", cls: RecordClass.AgentUpdate,
        identity: { kind: "agent_message_chunk" }, signed: false },
    ];
    for (const vector of cases) {
      const section = FIXTURE.records[vector.name];
      expect(section, vector.name).toBeDefined();
      expect(section.sealed.leg.v).toBe(2);
      const senderKid = vector.name === "backend_row" ? "backend0" : sender.sig_kid;
      const sealed = codec.seal(EPOCH_KEY, {
        sessionUuid: SESSION_UUID, wireSessionId: WIRE, epoch: 1,
        senderKid, idx: section.sealed.leg.idx, recordClass: vector.cls, identity: vector.identity,
        signature: vector.signed ? { kind: "signed", sigSk: senderSet.sig_sk } : { kind: "unsigned" },
        seed: { nonce: hexToBytes(section.seed.nonce), ikmE: hexToBytes(section.seed.ikm_e) },
      }, new TextEncoder().encode(FIXTURE.plaintexts[vector.name]));
      expect(sealed.ciphertext).toBe(section.sealed.ciphertext);
      expect(sealed.leg).toEqual(section.sealed.leg);
      expect(bytesToHex(recordAadV2({
        sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: sealed.leg,
        recordClass: vector.cls, identity: vector.identity,
        senderKidBytes: b64decode(senderKid), nonce: b64decode(sealed.leg.n),
      }))).toBe(section.aad);
      if (vector.signed) {
        expect(section.signature).toBeDefined();
        // The pinned Ed25519 signature tail: the last 64 body bytes.
        const body = b64decode(sealed.ciphertext);
        expect(bytesToHex(body.subarray(body.length - 64))).toBe(section.signature);
      } else {
        expect(section.signature).toBeUndefined();
      }
    }
  });
  it("round-trips through the codec and opens the crate's ciphertexts", () => {
    const codec = getCodec(2);
    const sender = keySetPublic(fixtureKey("sender"));
    const opened = codec.open(EPOCH_KEY, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: FIXTURE.records.user_turn.sealed.leg,
      recordClass: RecordClass.UserTurn, identity: { agentId: "golden-agent" },
    }, b64decode(FIXTURE.records.user_turn.sealed.ciphertext), b64decode(sender.sig_pk));
    expect(new TextDecoder().decode(opened.plaintext)).toBe(FIXTURE.plaintexts.user_turn);
    expect(opened.signed).toBe(true);
    const delta = codec.open(EPOCH_KEY, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: FIXTURE.records.delta.sealed.leg,
      recordClass: RecordClass.AgentUpdate, identity: {},
    }, b64decode(FIXTURE.records.delta.sealed.ciphertext));
    expect(new TextDecoder().decode(delta.plaintext)).toBe(FIXTURE.plaintexts.delta);
    expect(delta.signed).toBe(false);
  });
  it("the stanza signature verifies and the bag opens cross-stack", () => {
    const sender = keySetPublic(fixtureKey("sender"));
    verifyStanza(b64decode(sender.sig_pk), SESSION_UUID, 1, b64decode(FIXTURE.keys.recipient.public.wrap_kid),
                 FIXTURE.bag.stanza);
    const sk = unwrapSessionKey(FIXTURE.bag.stanza, fixtureKey("recipient"), SESSION_UUID, 1);
    expect(bytesToHex(sk)).toBe(bytesToHex(EPOCH_SK));
    // The pk↔sk check at bag open (wired in every stack).
    confirmEpochKey(sk, b64decode(FIXTURE.epoch_key.pk));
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

describe("v2 epoch keys and records", () => {
  it("derives and confirms the minted public key and rejects a mismatch", () => {
    const key = mintEpochKey();
    expect(epochPkOf(key.sk)).toEqual(key.pk);
    expect(() => confirmEpochKey(key.sk, key.pk)).not.toThrow();
    const wrong = new Uint8Array(key.pk);
    wrong[0] ^= 1;
    expect(() => confirmEpochKey(key.sk, wrong)).toThrow();
  });

  it("wraps a fresh epoch private key in a fixed-size stanza and confirms it after open", () => {
    const key = mintEpochKey();
    const wrapper = generateKeySet();
    const recipient = generateKeySet();
    const stanza = wrapSessionKey(wrapper, keySetPublic(wrapper).sig_kid, keySetPublic(recipient),
      SESSION_UUID, 1, key.sk, 1_700_000_000);
    expect(b64decode(stanza.enc)).toHaveLength(32);
    expect(b64decode(stanza.ct)).toHaveLength(48);
    const sk = unwrapSessionKey(stanza, recipient, SESSION_UUID, 1);
    expect(sk).toEqual(key.sk);
    expect(() => confirmEpochKey(sk, key.pk)).not.toThrow();
  });

  it("uses the supplied wire nonce and opens an unsigned delta", () => {
    const key = mintEpochKey();
    const codec = getCodec(2);
    const seed = { nonce: new Uint8Array(24).fill(0x41), ikmE: new Uint8Array(32).fill(0x42) };
    const context = {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, recordClass: RecordClass.AgentUpdate, identity: {},
    };
    const plaintext = new TextEncoder().encode("delta bytes");
    const sealed = codec.seal(key, {
      ...context, epoch: 1, senderKid: keySetPublic(generateKeySet()).sig_kid, idx: 1,
      signature: { kind: "unsigned" }, seed,
    }, plaintext);
    expect(sealed.leg.v).toBe(2);
    expect(sealed.leg.n).toBe(b64encode(seed.nonce));
    const body = b64decode(sealed.ciphertext);
    expect(body).toHaveLength(32 + plaintext.length + 16);
    const opened = codec.open(key, { ...context, leg: sealed.leg }, body);
    expect(opened.plaintext).toEqual(plaintext);
    expect(opened.signed).toBe(false);
  });

  it("verifies the signature on a signed user turn and rejects a modified signature", () => {
    const key = mintEpochKey();
    const codec = getCodec(2);
    const sender = generateKeySet();
    const senderPublic = keySetPublic(sender);
    const context = {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, recordClass: RecordClass.UserTurn, identity: {},
    };
    const plaintext = new TextEncoder().encode("the signed user turn");
    const sealed = codec.seal(key, {
      ...context, epoch: 1, senderKid: senderPublic.sig_kid, idx: 1,
      signature: { kind: "signed", sigSk: sender.sig_sk },
    }, plaintext);
    const body = b64decode(sealed.ciphertext);
    expect(body).toHaveLength(32 + plaintext.length + 16 + 64);
    const input = { ...context, leg: sealed.leg };
    const sigPk = b64decode(senderPublic.sig_pk);
    expect(codec.open(key, input, body, sigPk).signed).toBe(true);
    body[body.length - 1] ^= 1;
    expect(() => codec.open(key, input, body, sigPk)).toThrow();
  });
});

describe("the decoder registry", () => {
  it("walks exactly v2; the v1 decoder is dropped, not retained", () => {
    expect(versions()).toEqual([2]);
    expect(getCodec(2).version).toBe(2);
    expect(() => getCodec(1)).toThrow(UnsupportedVersionError);
    expect(() => getCodec(1)).toThrow("unsupported encryption version 1");
    expect(() => getCodec(99)).toThrow(UnsupportedVersionError);
  });
  it("the wrapper strictness: a non-24-byte nonce is rejected on seal", () => {
    const codec = getCodec(2);
    const keySet = generateKeySet();
    expect(() => codec.seal(epochKeyFromSk(crypto.getRandomValues(new Uint8Array(32))), {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, epoch: 1,
      senderKid: keySetPublic(keySet).sig_kid, idx: 1, recordClass: RecordClass.AgentUpdate, identity: {},
      signature: { kind: "unsigned" },
      seed: { nonce: new Uint8Array(23), ikmE: new Uint8Array(32) },
    }, new TextEncoder().encode("payload"))).toThrow();
    const sealed = codec.seal(EPOCH_KEY, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, epoch: 1,
      senderKid: keySetPublic(keySet).sig_kid, idx: 1, recordClass: RecordClass.AgentUpdate, identity: {},
      signature: { kind: "unsigned" },
    }, new TextEncoder().encode("payload"));
    const badLeg = { ...sealed.leg, n: b64encode(new Uint8Array(23)) };
    expect(() => codec.open(EPOCH_KEY, {
      sessionUuid: SESSION_UUID, wireSessionId: WIRE, leg: badLeg,
      recordClass: RecordClass.AgentUpdate, identity: {},
    }, b64decode(sealed.ciphertext))).toThrow();
  });
});

it('refuses empty base64url', () => {
  expect(() => b64decode('')).toThrow();
});

it('checks AAD length prefixes in bytes', () => {
  const build = (sender: number, wire: number, identity: IdentityHalf) => recordAadV2({
    sessionUuid: SESSION_UUID, wireSessionId: 'w'.repeat(wire), identity,
    leg: FIXTURE.records.delta.sealed.leg, recordClass: RecordClass.AgentUpdate,
    senderKidBytes: new Uint8Array(sender), nonce: new Uint8Array(24),
  });
  expect(() => build(255, 65535, { kind: 'k'.repeat(255), messageId: 'm'.repeat(65535) })).not.toThrow();
  expect(() => build(256, 1, {})).toThrow();
  expect(() => build(1, 65536, {})).toThrow();
  expect(() => build(1, 1, { kind: 'é'.repeat(128) })).toThrow();
  for (const field of ['messageId', 'toolCallId', 'compactionId', 'agentId']) {
    expect(() => build(1, 1, { [field]: 'm'.repeat(65536) })).toThrow();
  }
});

it('only the surviving device can open a signed turn after rotation', () => {
  const survivor = generateKeySet();
  const revoked = generateKeySet();
  const sender = keySetPublic(survivor);
  const prior = mintEpochKey();
  const current = mintEpochKey();
  const stanza = wrapSessionKey(survivor, sender.sig_kid, sender, SESSION_UUID, 2, current.sk, 1);
  expect(() => unwrapSessionKey(stanza, revoked, SESSION_UUID, 2)).toThrow();
  const recovered = epochKeyFromSk(unwrapSessionKey(stanza, survivor, SESSION_UUID, 2));
  const context = { sessionUuid: SESSION_UUID, wireSessionId: WIRE, recordClass: RecordClass.UserTurn, identity: {} };
  const codec = getCodec(2);
  const sealed = codec.seal(current, { ...context, epoch: 2, idx: 1, senderKid: sender.sig_kid,
    signature: { kind: 'signed', sigSk: survivor.sig_sk } }, new TextEncoder().encode('after rotation'));
  const open = (key: typeof current) => codec.open(key, { ...context, leg: sealed.leg },
    b64decode(sealed.ciphertext), b64decode(sender.sig_pk));
  expect(open(recovered).signed).toBe(true);
  expect(() => open(prior)).toThrow();
});
