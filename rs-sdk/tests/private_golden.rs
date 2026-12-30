// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
#![cfg(feature = "private-sessions")]
//! Public v2 interoperability vectors.

use hypercli_sdk::private::aad::{AadInputs, IdentityHalf, RecordClass};
use hypercli_sdk::private::bag;
use hypercli_sdk::private::keys;
use hypercli_sdk::private::ops;
use hypercli_sdk::private::record::{self, EpochKey, RecordSignature, SealSeed};
use hypercli_sdk::private::sas;
use hypercli_sdk::private::LEG_META_KEY;

use serde_json::json;

const FIXTURE_PATH: &str = "tests/fixtures/private-sessions.json";

/// The Backend reserved stream's sender name (the write-only lane):
/// canonical base64url (8 characters — six bytes), syntactically
/// distinct from any 43-character kid. The leg `sender` is display
/// metadata where unsigned; no UI renders it as a verified sender.
pub const RESERVED_SENDER: &str = "backend0";

fn fixture() -> serde_json::Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(FIXTURE_PATH);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| {
        panic!(
            "the canonical fixtures must exist at {}: {error}",
            path.display()
        )
    });
    serde_json::from_str(&text).expect("the fixture file is valid JSON")
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn seed(seed: [u8; 32]) -> String {
    hex(&seed)
}

/// Build the deterministic v2 fixture set (the generator body, shared by
/// the conformance test).
fn build() -> serde_json::Value {
    let sender = keys::key_set_from_seeds([0x11; 32], [0x12; 32]);
    let recipient = keys::key_set_from_seeds([0x13; 32], [0x14; 32]);
    let sender_public = sender.public();
    let recipient_public = recipient.public();
    let session_uuid: [u8; 16] = core::array::from_fn(|index| index as u8);
    let epoch_material: [u8; 32] = core::array::from_fn(|index| 0xA0 + index as u8);
    let epoch_key = EpochKey::from_sk(epoch_material);
    let epoch_sk = epoch_key.sk().expect("from_sk holds the pair");
    let context = ops::SessionContext {
        session_uuid,
        wire_session_id: "golden-wire-session".into(),
        epoch: 1,
    };

    // The bag: one stanza wrapping the epoch sk for the recipient,
    // deterministic encapsulation (the envelope byte-identical with v1).
    let stanza = bag::wrap_session_key(
        &sender.signing_key(),
        &sender_public.sig_kid,
        &recipient_public,
        &session_uuid,
        1,
        epoch_sk,
        1_700_000_000,
        Some([0x21; 32]),
    )
    .expect("deterministic wrap");

    // The wrap AAD (the unchanged stanza machinery).
    let wrap_aad = hypercli_sdk::private::aad::wrap_aad(
        &session_uuid,
        1,
        &hypercli_sdk::private::b64::decode(&recipient_public.wrap_kid).expect("canonical"),
    );

    let codec = record::codec_for(2).expect("v2");
    let seal = |idx: u64,
                class: RecordClass,
                identity: &IdentityHalf,
                signature: RecordSignature<'_>,
                nonce: [u8; 24],
                ikm_e: [u8; 32],
                plaintext: &[u8],
                sender_kid: &str| {
        let sealed = codec
            .seal(
                &epoch_key,
                &record::SealInputs {
                    session_uuid,
                    wire_session_id: &context.wire_session_id,
                    epoch: 1,
                    sender_kid,
                    idx,
                    class,
                    identity,
                    signature,
                    seed: Some(SealSeed { nonce, ikm_e }),
                },
                plaintext,
            )
            .expect("deterministic seal");
        let aad = hypercli_sdk::private::aad::record_aad_v2(
            &AadInputs {
                session_uuid,
                wire_session_id: &context.wire_session_id,
                leg: &sealed.leg,
                class,
                identity,
            },
            &hypercli_sdk::private::b64::decode(sender_kid).expect("canonical"),
        )
        .expect("valid record AAD");
        json!({
            "sealed": {
                "ciphertext": hypercli_sdk::private::b64::encode(&sealed.ciphertext),
                "leg": sealed.leg,
            },
            "aad": hex(&aad),
            "seed": { "nonce": hex(&nonce), "ikm_e": seed(ikm_e) },
        })
    };

    // The unsigned delta (class 2, the live chunk carriage).
    let delta_identity = IdentityHalf::default();
    let delta = seal(
        1,
        RecordClass::AgentUpdate,
        &delta_identity,
        RecordSignature::Unsigned,
        [0x31; 24],
        [0x32; 32],
        b"the golden delta",
        &sender_public.sig_kid,
    );

    // The signed user turn (class 1, the user-turn final granularity).
    let turn_identity = IdentityHalf {
        agent_id: Some("golden-agent".into()),
        ..Default::default()
    };
    let user_turn = seal(
        1,
        RecordClass::UserTurn,
        &turn_identity,
        RecordSignature::Signed(&sender.signing_key()),
        [0x41; 24],
        [0x42; 32],
        b"the golden prompt: beauty is truth",
        &sender_public.sig_kid,
    );
    let user_turn = attach_signature(
        user_turn,
        &epoch_key,
        &context,
        &turn_identity,
        RecordClass::UserTurn,
    );

    // The signed item final (class 2, the per-final gate).
    let final_identity = IdentityHalf {
        kind: Some("agent_message_chunk".into()),
        message_id: Some("golden-run".into()),
        ..Default::default()
    };
    let item_final = seal(
        2,
        RecordClass::AgentUpdate,
        &final_identity,
        RecordSignature::Signed(&sender.signing_key()),
        [0x51; 24],
        [0x52; 32],
        b"the golden turn item final",
        &sender_public.sig_kid,
    );
    let item_final = attach_signature(
        item_final,
        &epoch_key,
        &context,
        &final_identity,
        RecordClass::AgentUpdate,
    );

    // The Backend's authored row (class 2, the reserved stream —
    // UNSIGNED by ruling; the python seal module reproduces these bytes
    // exactly with the same injected randomness).
    let backend_identity = IdentityHalf {
        kind: Some("agent_message_chunk".into()),
        ..Default::default()
    };
    let backend_row = seal(
        1,
        RecordClass::AgentUpdate,
        &backend_identity,
        RecordSignature::Unsigned,
        [0x61; 24],
        [0x62; 32],
        b"the golden backend row",
        RESERVED_SENDER,
    );

    // The seeded pairing ceremony (the cross-stack SAS pin): the fixed
    // seeds and pairing id both stacks drive, and the identical grouped
    // code they must print. The TS twin asserts the same section; the
    // Python mirror re-derives the literals independently at the
    // admission route.
    let sas_admitter = sas::PairingSide::new(Some([0xA1; 32]));
    let sas_applicant = sas::PairingSide::new(Some([0xA2; 32]));
    let sas_pairing_id: [u8; 16] = core::array::from_fn(|index| 0xB0 + index as u8);
    let applicant_line = sas::exchange_line(&sas_applicant, None).expect("serializes");
    let admitter_line = sas::exchange_line(&sas_admitter, None).expect("serializes");
    let sas_admitter_code =
        sas::ceremony_sas(&sas_admitter, true, &sas_pairing_id, &applicant_line).expect("ceremony");
    let sas_applicant_code =
        sas::ceremony_sas(&sas_applicant, false, &sas_pairing_id, &admitter_line)
            .expect("ceremony");
    assert_eq!(
        sas_admitter_code, sas_applicant_code,
        "both roles print the same code"
    );

    json!({
        "version": 2,
        "meta_key": LEG_META_KEY,
        "session_uuid": hex(&session_uuid),
        "wire_session_id": context.wire_session_id,
        "epoch_key": {
            "sk": hypercli_sdk::private::b64::encode(&epoch_material),
            "pk": hypercli_sdk::private::b64::encode(&epoch_key.pk()),
        },
        "keys": {
            "sender": {
                "seed_sig": seed([0x11; 32]),
                "seed_wrap": seed([0x12; 32]),
                "public": sender_public,
            },
            "recipient": {
                "seed_sig": seed([0x13; 32]),
                "seed_wrap": seed([0x14; 32]),
                "public": recipient_public,
            },
        },
        "plaintexts": {
            "delta": "the golden delta",
            "user_turn": "the golden prompt: beauty is truth",
            "item_final": "the golden turn item final",
            "backend_row": "the golden backend row",
        },
        "bag": {
            "stanza": stanza,
            "wrap_aad": hex(&wrap_aad),
        },
        "records": {
            "delta": delta,
            "user_turn": user_turn,
            "item_final": item_final,
            "backend_row": backend_row,
        },
        "sas": {
            "admitter_seed": hex(&[0xA1; 32]),
            "applicant_seed": hex(&[0xA2; 32]),
            "pairing_id": hex(&sas_pairing_id),
            "code": sas_admitter_code,
            "canonical": sas::sas_digits(&sas_admitter_code).expect("canonical"),
        },
    })
}

/// Recover the signature bytes off a signed vector (the generator's own
/// bookkeeping — the fixture carries it so the verify paths pin it
/// without re-deriving).
fn attach_signature(
    mut vector: serde_json::Value,
    epoch_key: &EpochKey,
    context: &ops::SessionContext,
    identity: &IdentityHalf,
    class: RecordClass,
) -> serde_json::Value {
    let sealed = &vector["sealed"];
    let leg: hypercli_sdk::private::LegRecord =
        serde_json::from_value(sealed["leg"].clone()).expect("leg");
    let body = hypercli_sdk::private::b64::decode(sealed["ciphertext"].as_str().expect("ct"))
        .expect("canonical");
    let split = body.len() - 64;
    let signature = body[split..].to_vec();
    // Prove the vector's own signature verifies before pinning it.
    let (sender_pk, _) = keys::validated_public_bytes(
        &keys::key_set_from_seeds([0x11; 32], [0x12; 32])
            .public()
            .sig_pk,
        &keys::key_set_from_seeds([0x11; 32], [0x12; 32])
            .public()
            .wrap_pk,
    )
    .expect("canonical");
    let opened = record::codec_for(2)
        .expect("v2")
        .open(
            epoch_key,
            &AadInputs {
                session_uuid: context.session_uuid,
                wire_session_id: &context.wire_session_id,
                leg: &leg,
                class,
                identity,
            },
            &body,
            Some(&sender_pk),
        )
        .expect("the signed vector verifies");
    assert!(opened.signed);
    vector["signature"] = json!(hex(&signature));
    vector
}

#[test]
fn the_canonical_fixture_conforms() {
    let mut built = build();
    let canonical = fixture();
    // Compare every field and array position, then verify the standalone
    // crate's deterministic serialization of the same bags and frames.
    assert_eq!(built, canonical, "the canonical fixture values drifted");
    // The SDK enables serde_json's preserve_order. The shared vectors
    // serialize object keys in sorted order, including nested objects.
    built.sort_all_objects();
    assert_eq!(
        serde_json::to_string(&built).expect("serializes"),
        serde_json::to_string(&canonical).expect("serializes"),
        "the crate's output drifted from the canonical fixtures"
    );
}

#[test]
fn the_fixture_set_is_v2_only() {
    let fixture = fixture();
    assert_eq!(fixture["version"], 2, "the fixture file is v2-only");
    // The v1 sections are dropped with the decoder.
    assert!(
        fixture.get("dek").is_none(),
        "the DEK is gone from the fixtures"
    );
    assert!(
        fixture.get("sender_subkey").is_none(),
        "the sender-subkey path is gone"
    );
    let records = fixture["records"].as_object().expect("records");
    for section in ["delta", "user_turn", "item_final", "backend_row"] {
        assert!(
            records.contains_key(section),
            "the v2 vector set carries `{section}`"
        );
        assert_eq!(
            records[section]["sealed"]["leg"]["v"], 2,
            "{section} is a v:2 record"
        );
    }
    // The signed vectors carry their Ed25519 signatures; the backend row
    // is unsigned by ruling.
    assert!(records["user_turn"].get("signature").is_some());
    assert!(records["item_final"].get("signature").is_some());
    assert!(
        records["backend_row"].get("signature").is_none(),
        "the Backend's reserved stream stays unsigned"
    );
}
