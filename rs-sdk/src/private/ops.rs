// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Session encryption, signing and pairing operations.

use crate::private::aad::{AadInputs, IdentityHalf, RecordClass};
use crate::private::bag::{self, Stanza};
use crate::private::keys::{self, KeySetPrivate, KeySetPublic};
use crate::private::record::{self, EpochKey, RecordSignature, SessionSk};
use crate::private::view::PinnedView;
use crate::private::Result;
use ed25519_dalek::SigningKey;
use serde::{Deserialize, Serialize};

/// Serialized prompt or update. The caller places the record body in the
/// prompt text block or `update.enc` and the leg in message-level `_meta`.
/// The original name is part of the CLI's Serde diagnostics. The operation
/// selects the record class independently of this shared JSON shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedPrompt {
    /// Canonical base64url record body (`enc ‖ ct[ ‖ sig]`).
    pub ciphertext: String,
    /// The leg record to stamp at the message level.
    pub leg: crate::private::leg::LegRecord,
}

/// The session facts every operation needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionContext {
    /// The platform session UUID (raw 16 bytes).
    pub session_uuid: [u8; 16],
    /// The visible ACP session id on the wire.
    pub wire_session_id: String,
    /// The session's key-bag epoch.
    pub epoch: u32,
}

/// The sender facts: the kid the records claim. For the signed carriages
/// the kid must name the signing key set (the codec enforces it).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SenderContext {
    /// The sender's key-set kid (base64url).
    pub kid: String,
}

fn sender_of(set: &KeySetPrivate) -> SenderContext {
    SenderContext {
        kid: set.public().sig_kid,
    }
}

fn seal(
    class: RecordClass,
    epoch_key: &EpochKey,
    session: &SessionContext,
    (sender, signer): (&SenderContext, Option<&SigningKey>),
    idx: u64,
    identity: IdentityHalf,
    plaintext: &[u8],
) -> Result<SealedPrompt> {
    crate::private::bag::check_epoch(session.epoch)?;
    let signature = match signer {
        Some(signing) => RecordSignature::Signed(signing),
        None => RecordSignature::Unsigned,
    };
    let codec = record::codec_for(2)?;
    let inputs = record::SealInputs {
        session_uuid: session.session_uuid,
        wire_session_id: &session.wire_session_id,
        epoch: session.epoch,
        sender_kid: &sender.kid,
        idx,
        class,
        identity: &identity,
        signature,
        seed: None,
    };
    let sealed = codec.seal(epoch_key, &inputs, plaintext)?;
    Ok(SealedPrompt {
        ciphertext: crate::private::b64::encode(&sealed.ciphertext),
        leg: sealed.leg,
    })
}

fn open(
    class: RecordClass,
    epoch_key: &EpochKey,
    session: &SessionContext,
    leg: &crate::private::leg::LegRecord,
    identity: IdentityHalf,
    ciphertext: &[u8],
    signer_pk: Option<&[u8; 32]>,
) -> Result<record::OpenedRecord> {
    crate::private::bag::check_epoch(session.epoch)?;
    let codec = record::codec_for(leg.v)?;
    let inputs = AadInputs {
        session_uuid: session.session_uuid,
        wire_session_id: &session.wire_session_id,
        leg,
        class,
        identity: &identity,
    };
    codec.open(epoch_key, &inputs, ciphertext, signer_pk)
}

/// Encrypt one user turn (the `session/prompt` carriage) — SIGNED by the
/// client key set: the user-turn final granularity. The plaintext is the
/// serialized prompt content the caller reconstructed; the output rides
/// a single TextContentBlock body with the leg record beside it.
pub fn encrypt_user_turn(
    epoch_key: &EpochKey,
    session: &SessionContext,
    sender: &KeySetPrivate,
    idx: u64,
    identity: IdentityHalf,
    plaintext: &[u8],
) -> Result<SealedPrompt> {
    seal(
        RecordClass::UserTurn,
        epoch_key,
        session,
        (&sender_of(sender), Some(&sender.signing_key())),
        idx,
        identity,
        plaintext,
    )
}

/// Decrypt one user turn. The identity half is reconstructed from the
/// record the receiver holds (the stored row's visible fields); the
/// sender's verification key is the caller-resolved `sig_pk` for the leg
/// `sender` kid (the audit view's row), and the signature must verify.
pub fn decrypt_user_turn(
    epoch_key: &EpochKey,
    session: &SessionContext,
    leg: &crate::private::leg::LegRecord,
    identity: IdentityHalf,
    ciphertext: &[u8],
    sender_pk: &[u8; 32],
) -> Result<Vec<u8>> {
    open(
        RecordClass::UserTurn,
        epoch_key,
        session,
        leg,
        identity,
        ciphertext,
        Some(sender_pk),
    )
    .map(|opened| opened.plaintext)
}

/// Encrypt one agent-update DELTA (the live chunk carriage) — unsigned
/// and must be displayed as unsigned.
pub fn encrypt_delta(
    epoch_key: &EpochKey,
    session: &SessionContext,
    sender: &SenderContext,
    idx: u64,
    identity: IdentityHalf,
    plaintext: &[u8],
) -> Result<SealedPrompt> {
    seal(
        RecordClass::AgentUpdate,
        epoch_key,
        session,
        (sender, None),
        idx,
        identity,
        plaintext,
    )
}

/// Decrypt one agent-update delta (unsigned — the caller surfaces the
/// honest unsigned state, never as a verified sender).
pub fn decrypt_delta(
    epoch_key: &EpochKey,
    session: &SessionContext,
    leg: &crate::private::leg::LegRecord,
    identity: IdentityHalf,
    ciphertext: &[u8],
) -> Result<Vec<u8>> {
    open(
        RecordClass::AgentUpdate,
        epoch_key,
        session,
        leg,
        identity,
        ciphertext,
        None,
    )
    .map(|opened| opened.plaintext)
}

/// Encrypt an item final and sign it with the host's key set.
pub fn encrypt_item_final(
    epoch_key: &EpochKey,
    session: &SessionContext,
    sender: &KeySetPrivate,
    idx: u64,
    identity: IdentityHalf,
    plaintext: &[u8],
) -> Result<SealedPrompt> {
    seal(
        RecordClass::AgentUpdate,
        epoch_key,
        session,
        (&sender_of(sender), Some(&sender.signing_key())),
        idx,
        identity,
        plaintext,
    )
}

/// Decrypt one agent-update item final: signed — the caller-resolved
/// sender key must verify, never a silent downgrade.
pub fn decrypt_item_final(
    epoch_key: &EpochKey,
    session: &SessionContext,
    leg: &crate::private::leg::LegRecord,
    identity: IdentityHalf,
    ciphertext: &[u8],
    sender_pk: &[u8; 32],
) -> Result<Vec<u8>> {
    open(
        RecordClass::AgentUpdate,
        epoch_key,
        session,
        leg,
        identity,
        ciphertext,
        Some(sender_pk),
    )
    .map(|opened| opened.plaintext)
}

/// Participant-0 bootstrap: mint the recovery key set (independent
/// randomness, the birational self-check) and initialize the holder's
/// view at generation 1 with key 0 in the disjunct.
pub fn bootstrap_p0() -> Result<(KeySetPrivate, PinnedView)> {
    bootstrap_p0_after(0)
}

/// Bootstrap a fresh view after reset, retaining the generation high-water.
/// The caller owns removal and persistence of the previous identity.
pub fn bootstrap_p0_after(previous_generation: u32) -> Result<(KeySetPrivate, PinnedView)> {
    let set = keys::generate_key_set()?;
    let mut view = PinnedView::new();
    view.observe_p0(
        previous_generation.saturating_add(1),
        Some(set.public().sig_kid),
    )?;
    Ok((set, view))
}

/// The registration proof-of-possession message (the backend's
/// `_verify_pop` mirror — byte-identical): `"hypercli/pop/v1" ‖ sig_pk ‖
/// wrap_pk`. The registered material attests its own private half at
/// registration time, binding both halves so a minted set cannot
/// piggyback on another holder's proof.
#[must_use]
pub fn pop_message(sig_pk: &[u8], wrap_pk: &[u8]) -> Vec<u8> {
    let mut message = Vec::with_capacity(15 + sig_pk.len() + wrap_pk.len());
    message.extend_from_slice(b"hypercli/pop/v1");
    message.extend_from_slice(sig_pk);
    message.extend_from_slice(wrap_pk);
    message
}

/// Sign the registration proof of possession for a key set's own public
/// halves (the `admission_sig` of `POST /keys/register`).
///
/// The public halves come from the key set directly. Keep the existing
/// registration result type for callers that propagate signing errors.
pub fn sign_proof_of_possession(set: &KeySetPrivate) -> Result<String> {
    let (sig_pk, wrap_pk) = set.public_bytes();
    let message = pop_message(&sig_pk, &wrap_pk);
    let signature = crate::private::sign::sign(&set.signing_key(), &message);
    Ok(crate::private::b64::encode(&signature))
}

/// Sign a pairing admission after the caller's ceremony and authorization
/// checks. Pass the canonical derived SAS and the applicant's decoded keys.
pub fn sign_pairing_admission(
    admitter: &KeySetPrivate,
    pairing_id: &[u8; 16],
    sas_digits: &str,
    sig_pk: &[u8],
    wrap_pk: &[u8],
) -> String {
    let message = crate::private::sas::admission_message(pairing_id, sas_digits, sig_pk, wrap_pk);
    crate::private::b64::encode(&crate::private::sign::sign(
        &admitter.signing_key(),
        &message,
    ))
}

/// Wrap the session sk for the pinned view (creation-time wraps and
/// admission re-wraps): one stanza per recipient, byte-identical
/// envelope.
pub fn wrap_session_key_for_view(
    wrapper: &KeySetPrivate,
    session: &SessionContext,
    sk: &SessionSk,
    recipients: &[KeySetPublic],
    now_seconds: u64,
) -> Result<Vec<Stanza>> {
    let wrapper_kid = wrapper.public().sig_kid;
    let mut stanzas = Vec::with_capacity(recipients.len());
    for recipient in recipients {
        stanzas.push(bag::wrap_session_key(
            &wrapper.signing_key(),
            &wrapper_kid,
            recipient,
            &session.session_uuid,
            session.epoch,
            sk,
            now_seconds,
            None,
        )?);
    }
    Ok(stanzas)
}

/// Open one's own stanza (the bag-open shape): recover the session sk.
pub fn open_own_session_key(
    stanza: &Stanza,
    secret: &KeySetPrivate,
    session: &SessionContext,
) -> Result<SessionSk> {
    bag::unwrap_session_key(stanza, secret, &session.session_uuid, session.epoch)
}

/// Confirm that the unwrapped secret derives the served epoch public key.
pub fn confirm_epoch_key(sk: &SessionSk, expected_pk: &[u8; 32]) -> Result<()> {
    bag::confirm_epoch_key(sk, expected_pk)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::private::record::EpochKey;
    use secrecy::ExposeSecret;

    fn session() -> SessionContext {
        SessionContext {
            session_uuid: [7u8; 16],
            wire_session_id: "wire-7".into(),
            epoch: 1,
        }
    }

    #[test]
    fn the_carriages_round_trip_with_signature_granularity() {
        let key = EpochKey::mint().expect("epoch key");
        let sender = crate::private::keys::key_set_from_seeds([1u8; 32], [2u8; 32]);
        let (sender_pk, _) =
            keys::validated_public_bytes(&sender.public().sig_pk, &sender.public().wrap_pk)
                .expect("canonical");
        let session = session();
        let identity = IdentityHalf {
            agent_id: Some("agent-1".into()),
            ..Default::default()
        };

        // The user turn: signed by the client key set.
        let turn = encrypt_user_turn(
            &key,
            &session,
            &sender,
            1,
            identity.clone(),
            b"the opening rides encrypted",
        )
        .expect("seal");
        assert_eq!(turn.leg.v, 2);
        assert_eq!(turn.leg.idx, 1);
        let opened = decrypt_user_turn(
            &key,
            &session,
            &turn.leg,
            identity.clone(),
            &crate::private::b64::decode(&turn.ciphertext).expect("canonical"),
            &sender_pk,
        )
        .expect("open");
        assert_eq!(opened, b"the opening rides encrypted");

        // The item final: signed.
        let final_identity = IdentityHalf {
            kind: Some("agent_message_chunk".into()),
            message_id: Some("run-1".into()),
            ..Default::default()
        };
        let item = encrypt_item_final(
            &key,
            &session,
            &sender,
            1,
            final_identity.clone(),
            b"turn item final",
        )
        .expect("seal");
        let opened_final = decrypt_item_final(
            &key,
            &session,
            &item.leg,
            final_identity,
            &crate::private::b64::decode(&item.ciphertext).expect("canonical"),
            &sender_pk,
        )
        .expect("open");
        assert_eq!(opened_final, b"turn item final");

        // The delta: unsigned — an unresolvable signer must never be
        // asked for, and the honest unsigned state is the outcome.
        let sender_ctx = SenderContext {
            kid: sender.public().sig_kid.clone(),
        };
        let delta = encrypt_delta(
            &key,
            &session,
            &sender_ctx,
            1,
            IdentityHalf::default(),
            b"a chunk",
        )
        .expect("seal");
        let opened_delta = decrypt_delta(
            &key,
            &session,
            &delta.leg,
            IdentityHalf::default(),
            &crate::private::b64::decode(&delta.ciphertext).expect("canonical"),
        )
        .expect("open");
        assert_eq!(opened_delta, b"a chunk");
        // A delta parsed as a signed final refuses (the tail breaks the
        // tag): the downgrade never silently passes.
        assert!(decrypt_item_final(
            &key,
            &session,
            &delta.leg,
            IdentityHalf::default(),
            &crate::private::b64::decode(&delta.ciphertext).expect("canonical"),
            &sender_pk
        )
        .is_err());
        // And a signed row opened as a delta refuses.
        assert!(decrypt_delta(
            &key,
            &session,
            &turn.leg,
            IdentityHalf::default(),
            &crate::private::b64::decode(&turn.ciphertext).expect("canonical")
        )
        .is_err());
    }

    #[test]
    fn f9_detection_keys_solely_on_the_leg_record() {
        // A `_meta` WITHOUT the leg record never enters the decrypt (the
        // boundary's detect is presence-keyed), and a stripped leg
        // record surfaces as undecryptable — the AAD cannot be
        // satisfied without it.
        let leg = crate::private::leg::LegRecord {
            v: 2,
            epoch: 1,
            sender: "c2VuZGVy".into(),
            idx: 1,
            n: crate::private::b64::encode(&[1u8; 24]),
        };
        let key = EpochKey::mint().expect("epoch key");
        let session = session();
        let body = crate::private::b64::encode(&[9u8; 80]);
        assert!(decrypt_delta(
            &key,
            &session,
            &leg,
            IdentityHalf::default(),
            &crate::private::b64::decode(&body).expect("canonical")
        )
        .is_err());
    }

    #[test]
    fn bootstrap_advances_the_generation() {
        let (set, view) = bootstrap_p0().expect("bootstrap");
        assert_eq!(view.p0_generation, 1);
        assert_eq!(view.p0_kid.as_deref(), Some(set.public().sig_kid.as_str()));
        for (prior, expected) in [(7, 8), (u32::MAX, u32::MAX)] {
            let (fresh, view) = bootstrap_p0_after(prior).unwrap();
            assert_eq!(view.p0_generation, expected);
            assert_eq!(view.p0_kid, Some(fresh.public().sig_kid));
            assert!(view.members.is_empty());
        }
    }

    #[test]
    fn wraps_reach_every_recipient_and_confirm_the_epoch_key() {
        let wrapper = crate::private::keys::key_set_from_seeds([1u8; 32], [2u8; 32]);
        let recipient = crate::private::keys::key_set_from_seeds([3u8; 32], [4u8; 32]);
        let key = EpochKey::mint().expect("epoch key");
        let sk = key.sk().expect("sk");
        let session = session();
        let stanzas = wrap_session_key_for_view(&wrapper, &session, sk, &[recipient.public()], 1)
            .expect("wrap");
        assert_eq!(stanzas.len(), 1);
        let recovered = open_own_session_key(&stanzas[0], &recipient, &session).expect("open");
        assert_eq!(recovered.expose_secret(), sk.expose_secret());
        confirm_epoch_key(&recovered, &key.pk()).expect("the pk<->sk check confirms");
        let mut wrong = key.pk();
        wrong[0] ^= 1;
        assert!(confirm_epoch_key(&recovered, &wrong).is_err());
    }

    #[test]
    fn pairing_admission_signs_the_exact_wire_message() {
        let admitter = keys::key_set_from_seeds([7; 32], [8; 32]);
        let id = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let sig_pk = [0x21; 32];
        let wrap_pk = [0x22; 32];
        let encoded = sign_pairing_admission(&admitter, &id, "83DCH5N9", &sig_pk, &wrap_pk);

        // Independent Node Ed25519 / unpadded base64url vector for this literal transcript.
        assert_eq!(
            encoded,
            "0_QC6rztimiLqShaPdqf8JnPGjqAS2O07Mng6RVDYoxbm-jtS7PgHTp8oJ-ja9HxjSi4iib6g3mFXQAZQjkdBw"
        );
        let message = [
            b"hypercli/pairing/v1".as_slice(),
            &id,
            b"83DCH5N9",
            &sig_pk,
            &wrap_pk,
        ]
        .concat();
        let raw = crate::private::b64::decode(&encoded).expect("canonical");
        let signature = ed25519_dalek::Signature::from_slice(&raw).expect("64 bytes");
        admitter
            .signing_key()
            .verifying_key()
            .verify_strict(&message, &signature)
            .expect("valid admission");
    }

    /// The registration PoP: the canonical self-binding message and a
    /// signature that opens under the set's own public sig half (the
    /// backend's `_verify_pop` duty, mirrored).
    #[test]
    fn the_proof_of_possession_covers_both_public_halves() {
        let set = crate::private::keys::key_set_from_seeds([5u8; 32], [6u8; 32]);
        let public = set.public();
        let message = pop_message(
            &crate::private::b64::decode(&public.sig_pk).expect("canonical"),
            &crate::private::b64::decode(&public.wrap_pk).expect("canonical"),
        );
        assert_eq!(&message[..15], b"hypercli/pop/v1");
        assert_eq!(
            &message[15..47],
            &crate::private::b64::decode(&public.sig_pk).expect("canonical")[..]
        );
        assert_eq!(
            &message[47..79],
            &crate::private::b64::decode(&public.wrap_pk).expect("canonical")[..]
        );
        let signature = sign_proof_of_possession(&set).expect("signs");
        let raw = crate::private::b64::decode(&signature).expect("canonical");
        let fixed: [u8; 64] = raw.as_slice().try_into().expect("64 bytes");
        let sig_pk: [u8; 32] = crate::private::b64::decode(&public.sig_pk)
            .expect("canonical")
            .as_slice()
            .try_into()
            .expect("32 bytes");
        crate::private::sign::verify_strict(&sig_pk, &fixed, &message).expect("the PoP verifies");
    }

    #[test]
    fn the_two_carriages_carry_signature_granularity() {
        let key = EpochKey::mint().expect("mint");
        let sender = crate::private::keys::key_set_from_seeds([1u8; 32], [2u8; 32]);
        let (sender_pk, _) =
            keys::validated_public_bytes(&sender.public().sig_pk, &sender.public().wrap_pk)
                .expect("canonical");
        let session = SessionContext {
            session_uuid: [0u8, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
            wire_session_id: "wire-red-session".to_owned(),
            epoch: 1,
        };
        let sender_ctx = SenderContext {
            kid: sender.public().sig_kid.clone(),
        };
        let identity = IdentityHalf::default();

        // The user turn: signed by the client key set.
        let turn = encrypt_user_turn(
            &key,
            &session,
            &sender,
            1,
            identity.clone(),
            b"the user turn final",
        )
        .expect("seal the user turn");
        assert_eq!(turn.leg.v, 2);
        assert_eq!(
            decrypt_user_turn(
                &key,
                &session,
                &turn.leg,
                identity.clone(),
                &crate::private::b64::decode(&turn.ciphertext).expect("canonical"),
                &sender_pk
            )
            .expect("open the user turn"),
            b"the user turn final"
        );

        // The item final: signed (class 2).
        let final_identity = IdentityHalf {
            kind: Some("agent_message_chunk".into()),
            ..Default::default()
        };
        let item = encrypt_item_final(
            &key,
            &session,
            &sender,
            1,
            final_identity.clone(),
            b"the item final",
        )
        .expect("seal the item final");
        assert_eq!(
            decrypt_item_final(
                &key,
                &session,
                &item.leg,
                final_identity.clone(),
                &crate::private::b64::decode(&item.ciphertext).expect("canonical"),
                &sender_pk
            )
            .expect("open the item final"),
            b"the item final"
        );

        // The delta: unsigned, surfaced as unsigned.
        let delta = encrypt_delta(&key, &session, &sender_ctx, 1, identity.clone(), b"a chunk")
            .expect("seal the delta");
        assert_eq!(
            decrypt_delta(
                &key,
                &session,
                &delta.leg,
                identity.clone(),
                &crate::private::b64::decode(&delta.ciphertext).expect("canonical")
            )
            .expect("open the delta"),
            b"a chunk"
        );
    }
}
