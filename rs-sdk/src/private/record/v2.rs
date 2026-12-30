// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! The v2 record codec (the current codec): per-record
//! DHKEM(X25519)-HKDF-SHA256 in base mode, ephemeral-static to the
//! epoch public key; XChaCha20-Poly1305 keyed by the HPKE schedule with
//! the WIRE `n` AS THE NONCE. This is a labelled PRIVATE composition of
//! the RFC 9180 primitives — never presented as RFC 9180 itself: the
//! record AEAD deviates (XChaCha with the wire nonce instead of the
//! schedule nonce, so the duplicate-`n` receiver check is the tripwire
//! over the catastrophic variable).
//!
//! The record body: `enc(32) ‖ ct` for unsigned records (deltas, the
//! Backend's reserved stream), `enc(32) ‖ ct ‖ sig(64)` for signed ones
//! (user turns and item finals) with the Ed25519 signature over
//! (record AAD ‖ ct) by the sender's key-set signing half. The 32-byte
//! encapsulation prefix rides INSIDE the sealed body — the leg record
//! stays exactly five fields.
//!
//! Sealing needs only the epoch pk (the Backend's write-only lane);
//! opening needs the sk (the stanza holders). Sealing is not access.

use super::{EpochKey, OpenedRecord, RecordCodec, RecordSignature, SealInputs, SealedRecord};
use crate::private::aad::{self, AadInputs};
use crate::private::hpke;
use crate::private::{Error, Result};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use secrecy::ExposeSecret;
use x25519_dalek::PublicKey as XPublicKey;

/// The v2 record-schedule `info` (the HPKE key schedule input that binds
/// the derived AEAD key to this construction).
pub const RECORD_INFO: &[u8] = b"hypercli/enc/v2/record";

/// The signed-record body floor: enc(32) + tag(16) + sig(64).
const SIGNED_FLOOR: usize = 32 + 16 + 64;
/// The unsigned-record body floor: enc(32) + tag(16).
const UNSIGNED_FLOOR: usize = 32 + 16;

/// The v2 decoder class.
#[derive(Debug)]
pub struct V2;

impl RecordCodec for V2 {
    fn version(&self) -> u32 {
        2
    }

    fn layout_byte(&self) -> u8 {
        aad::V2_LAYOUT_BYTE
    }

    fn seal(
        &self,
        epoch_key: &EpochKey,
        inputs: &SealInputs<'_>,
        plaintext: &[u8],
    ) -> Result<SealedRecord> {
        // The wire nonce is generated FIRST (or injected for fixtures):
        // the AAD binds it and the AEAD uses it — it is load-bearing,
        // never decoration.
        let (nonce, ikm_e) = match inputs.seed {
            Some(seed) => (seed.nonce, Some(seed.ikm_e)),
            None => {
                let mut seed = [0u8; 24];
                rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, &mut seed);
                (seed, None)
            }
        };
        if nonce.iter().all(|byte| *byte == 0) {
            // An all-zero nonce from the CSPRNG is a hard abort, never a
            // fallback.
            return Err(Error::Crypto);
        }
        let sender_kid = crate::private::b64::decode(inputs.sender_kid)?;
        let signer = match &inputs.signature {
            RecordSignature::Unsigned => None,
            RecordSignature::Signed(signing) => {
                // The leg `sender` names the signing key set's kid — a
                // signature under another name is refused at seal time.
                let named = crate::private::keys::kid(&signing.verifying_key().to_bytes());
                if named != inputs.sender_kid {
                    return Err(Error::Invalid(
                        "the leg sender must name the signing key set".into(),
                    ));
                }
                Some(signing)
            }
        };
        let leg = crate::private::leg::LegRecord {
            v: 2,
            epoch: inputs.epoch,
            sender: inputs.sender_kid.to_string(),
            idx: inputs.idx,
            n: crate::private::b64::encode(&nonce),
        };
        let view = AadInputs {
            session_uuid: inputs.session_uuid,
            wire_session_id: inputs.wire_session_id,
            leg: &leg,
            class: inputs.class,
            identity: inputs.identity,
        };
        let aad = aad::record_aad_v2(&view, &sender_kid)?;
        let (enc, ct) = seal_record_aead(epoch_key, &aad, &nonce, plaintext, ikm_e)?;
        let mut body = Vec::with_capacity(32 + ct.len() + signer.map_or(0, |_| 64));
        body.extend_from_slice(&enc);
        body.extend_from_slice(&ct);
        if let Some(signing) = signer {
            // The per-final signature: Ed25519 over (record AAD ‖ ct).
            let mut message = Vec::with_capacity(aad.len() + ct.len());
            message.extend_from_slice(&aad);
            message.extend_from_slice(&ct);
            let signature = crate::private::sign::sign(signing, &message);
            body.extend_from_slice(&signature);
        }
        Ok(SealedRecord {
            ciphertext: body,
            leg,
        })
    }

    fn open(
        &self,
        epoch_key: &EpochKey,
        inputs: &AadInputs<'_>,
        ciphertext: &[u8],
        signer_pk: Option<&[u8; 32]>,
    ) -> Result<OpenedRecord> {
        let sender_kid = inputs.leg.sender_bytes()?;
        let nonce = inputs.leg.nonce()?;
        let aad = aad::record_aad_v2(inputs, &sender_kid)?;
        match signer_pk {
            // Expected SIGNED: the body carries enc ‖ ct ‖ sig(64) and the
            // signature must verify against the resolved key. A missing
            // tail, a truncated body, or a failing verification refuses —
            // never a silent downgrade to unsigned.
            Some(pk) => {
                if ciphertext.len() < SIGNED_FLOOR {
                    return Err(Error::Invalid("the signed record body is truncated".into()));
                }
                let split = ciphertext.len() - 64;
                let signature: [u8; 64] = ciphertext[split..]
                    .try_into()
                    .expect("the tail is 64 bytes");
                let mut message = Vec::with_capacity(aad.len() + split - 32);
                message.extend_from_slice(&aad);
                message.extend_from_slice(&ciphertext[32..split]);
                crate::private::sign::verify_strict(pk, &signature, &message)?;
                let plaintext = open_record_aead(epoch_key, &aad, &nonce, &ciphertext[..split])?;
                Ok(OpenedRecord {
                    plaintext,
                    signed: true,
                })
            }
            // Expected UNSIGNED: the whole post-enc body is ciphertext.
            // A signed record parsed here keeps its signature bytes in
            // the ct and fails its tag — refused, never misrendered.
            None => {
                if ciphertext.len() < UNSIGNED_FLOOR {
                    return Err(Error::Crypto);
                }
                let plaintext = open_record_aead(epoch_key, &aad, &nonce, ciphertext)?;
                Ok(OpenedRecord {
                    plaintext,
                    signed: false,
                })
            }
        }
    }
}

/// The per-record AEAD: DHKEM ephemeral-static to the epoch pk, the
/// schedule-derived key, XChaCha20-Poly1305 with the wire nonce.
fn seal_record_aead(
    epoch_key: &EpochKey,
    aad: &[u8],
    nonce: &[u8; 24],
    plaintext: &[u8],
    ikm_e: Option<[u8; 32]>,
) -> Result<([u8; 32], Vec<u8>)> {
    let pk = XPublicKey::from(epoch_key.pk());
    let (enc, shared) = hpke::encap(&pk, ikm_e)?;
    let schedule = hpke::key_schedule(&shared, RECORD_INFO)?;
    let cipher = XChaCha20Poly1305::new((&schedule.key).into());
    let ct = cipher
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| Error::Crypto)?;
    Ok((enc, ct))
}

/// The open-side twin (the sk lane only — the write-only public key
/// refuses).
fn open_record_aead(
    epoch_key: &EpochKey,
    aad: &[u8],
    nonce: &[u8; 24],
    body: &[u8],
) -> Result<Vec<u8>> {
    if body.len() < 32 + 16 {
        return Err(Error::Crypto);
    }
    let enc: [u8; 32] = body[..32].try_into().expect("the prefix is 32 bytes");
    let ct = &body[32..];
    let sk = match epoch_key.sk() {
        Some(sk) => sk,
        None => {
            return Err(Error::Invalid(
                "the write-only epoch key never opens".into(),
            ));
        }
    };
    let shared = hpke::decap(&enc, &x25519_dalek::StaticSecret::from(*sk.expose_secret()))?;
    let schedule = hpke::key_schedule(&shared, RECORD_INFO)?;
    let cipher = XChaCha20Poly1305::new((&schedule.key).into());
    cipher
        .decrypt(XNonce::from_slice(nonce), Payload { msg: ct, aad })
        .map_err(|_| Error::Crypto)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::private::aad::{IdentityHalf, RecordClass};
    use crate::private::keys;
    use crate::private::record::{codec_for, EpochKey, RecordSignature, SealInputs, SealSeed};

    const SESSION: [u8; 16] = [3u8; 16];
    const WIRE: &str = "wire-v2";

    fn seal_inputs<'a>(
        leg_sender: &'a str,
        idx: u64,
        class: RecordClass,
        identity: &'a IdentityHalf,
        signature: RecordSignature<'a>,
        seed: Option<SealSeed>,
    ) -> SealInputs<'a> {
        SealInputs {
            session_uuid: SESSION,
            wire_session_id: WIRE,
            epoch: 1,
            sender_kid: leg_sender,
            idx,
            class,
            identity,
            signature,
            seed,
        }
    }

    fn open_inputs<'a>(
        leg: &'a crate::private::leg::LegRecord,
        class: RecordClass,
        identity: &'a IdentityHalf,
    ) -> AadInputs<'a> {
        AadInputs {
            session_uuid: SESSION,
            wire_session_id: WIRE,
            leg,
            class,
            identity,
        }
    }

    #[test]
    fn round_trips_and_binds_the_header() {
        let key = EpochKey::mint().unwrap();
        let sender = keys::generate_key_set().unwrap();
        let (sender_pk, _) =
            keys::validated_public_bytes(&sender.public().sig_pk, &sender.public().wrap_pk)
                .unwrap();
        let identity = IdentityHalf {
            kind: Some("agent_message_chunk".into()),
            message_id: Some("run-1".into()),
            ..Default::default()
        };
        let sealed = V2
            .seal(
                &key,
                &seal_inputs(
                    &sender.public().sig_kid,
                    4,
                    RecordClass::AgentUpdate,
                    &identity,
                    RecordSignature::Signed(&sender.signing_key()),
                    Some(SealSeed {
                        nonce: [9u8; 24],
                        ikm_e: [7u8; 32],
                    }),
                ),
                b"turn content",
            )
            .unwrap();
        assert_eq!(sealed.leg.v, 2);
        assert_eq!(sealed.leg.idx, 4);
        assert_eq!(sealed.leg.n, crate::private::b64::encode(&[9u8; 24]));
        // enc ‖ ct ‖ sig.
        assert_eq!(
            sealed.ciphertext.len(),
            32 + b"turn content".len() + 16 + 64
        );
        let opened = V2
            .open(
                &key,
                &open_inputs(&sealed.leg, RecordClass::AgentUpdate, &identity),
                &sealed.ciphertext,
                Some(&sender_pk),
            )
            .unwrap();
        assert_eq!(opened.plaintext, b"turn content");
        assert!(opened.signed);
    }

    #[test]
    fn f8_header_swaps_fail() {
        let key = EpochKey::mint().unwrap();
        let sender = keys::generate_key_set().unwrap();
        let (sender_pk, _) =
            keys::validated_public_bytes(&sender.public().sig_pk, &sender.public().wrap_pk)
                .unwrap();
        let identity = IdentityHalf {
            kind: Some("agent_message_chunk".into()),
            message_id: Some("run-1".into()),
            ..Default::default()
        };
        let nonce = [7u8; 24];
        let seed = SealSeed {
            nonce,
            ikm_e: [7u8; 32],
        };
        let a = crate::private::leg::LegRecord {
            v: 2,
            epoch: 1,
            sender: sender.public().sig_kid.clone(),
            idx: 1,
            n: crate::private::b64::encode(&nonce),
        };
        let sealed = V2
            .seal(
                &key,
                &seal_inputs(
                    &a.sender,
                    1,
                    RecordClass::AgentUpdate,
                    &identity,
                    RecordSignature::Signed(&sender.signing_key()),
                    Some(seed),
                ),
                b"record a",
            )
            .unwrap();
        // Swap the identity fields: fails (the AAD binds them).
        let tampered = IdentityHalf {
            kind: Some("user_message_chunk".into()),
            ..identity.clone()
        };
        assert!(V2
            .open(
                &key,
                &open_inputs(&a, RecordClass::AgentUpdate, &tampered),
                &sealed.ciphertext,
                Some(&sender_pk)
            )
            .is_err());
        // Relabel the epoch: fails.
        let mut relabeled = a.clone();
        relabeled.epoch = 2;
        assert!(V2
            .open(
                &key,
                &open_inputs(&relabeled, RecordClass::AgentUpdate, &identity),
                &sealed.ciphertext,
                Some(&sender_pk)
            )
            .is_err());
        // Resent under another sender's kid: fails (the signature names
        // the signer).
        let mut resent = a.clone();
        resent.sender = crate::private::b64::encode(&[0x77; 32]);
        assert!(V2
            .open(
                &key,
                &open_inputs(&resent, RecordClass::AgentUpdate, &identity),
                &sealed.ciphertext,
                Some(&sender_pk)
            )
            .is_err());
        // Transplant across sessions: fails.
        let transplanted = AadInputs {
            session_uuid: [9u8; 16],
            wire_session_id: WIRE,
            leg: &a,
            class: RecordClass::AgentUpdate,
            identity: &identity,
        };
        assert!(V2
            .open(&key, &transplanted, &sealed.ciphertext, Some(&sender_pk))
            .is_err());
    }

    #[test]
    fn the_wire_nonce_is_the_aead_nonce() {
        let key = EpochKey::mint().unwrap();
        let sender = keys::generate_key_set().unwrap();
        let identity = IdentityHalf::default();
        let seed = SealSeed {
            nonce: [1u8; 24],
            ikm_e: [1u8; 32],
        };
        let sealed = V2
            .seal(
                &key,
                &seal_inputs(
                    &sender.public().sig_kid,
                    1,
                    RecordClass::AgentUpdate,
                    &identity,
                    RecordSignature::Unsigned,
                    Some(seed),
                ),
                b"payload",
            )
            .unwrap();
        assert_eq!(sealed.ciphertext.len(), 32 + b"payload".len() + 16);
        // A different wire nonce under the same encapsulation seed: a
        // different body (n is the AEAD nonce).
        let other = V2
            .seal(
                &key,
                &seal_inputs(
                    &sender.public().sig_kid,
                    1,
                    RecordClass::AgentUpdate,
                    &identity,
                    RecordSignature::Unsigned,
                    Some(SealSeed {
                        nonce: [2u8; 24],
                        ikm_e: [1u8; 32],
                    }),
                ),
                b"payload",
            )
            .unwrap();
        assert_ne!(sealed.ciphertext, other.ciphertext);
        // The duplicate-n tripwire: the same n twice is the receiver's
        // outright rejection (ReceiverState stays byte-identical).
        let mut receiver = crate::private::receiver::ReceiverState::new(1);
        receiver.accept(&sealed.leg).unwrap();
        assert!(receiver.accept(&sealed.leg).is_err());
    }

    #[test]
    fn strictness_floors_and_truncation() {
        let key = EpochKey::mint().unwrap();
        let sender = keys::generate_key_set().unwrap();
        let (sender_pk, _) =
            keys::validated_public_bytes(&sender.public().sig_pk, &sender.public().wrap_pk)
                .unwrap();
        let identity = IdentityHalf::default();
        let sealed = V2
            .seal(
                &key,
                &seal_inputs(
                    &sender.public().sig_kid,
                    1,
                    RecordClass::UserTurn,
                    &identity,
                    RecordSignature::Signed(&sender.signing_key()),
                    None,
                ),
                b"payload",
            )
            .unwrap();
        // A non-24-byte nonce is refused by the LegRecord accessors.
        let mut short = sealed.leg.clone();
        short.n = crate::private::b64::encode(&[1u8; 23]);
        assert!(short.nonce().is_err());
        // Truncated signed bodies refuse.
        assert!(V2
            .open(
                &key,
                &open_inputs(&sealed.leg, RecordClass::UserTurn, &identity),
                &sealed.ciphertext[..31],
                Some(&sender_pk)
            )
            .is_err());
        // An unsigned expectation over a signed body refuses (the tail
        // breaks the tag).
        assert!(V2
            .open(
                &key,
                &open_inputs(&sealed.leg, RecordClass::UserTurn, &identity),
                &sealed.ciphertext,
                None
            )
            .is_err());
    }

    #[test]
    fn unknown_and_dropped_versions_are_the_explicit_unsupported_state() {
        assert_eq!(codec_for(2).unwrap().version(), 2);
        assert!(matches!(codec_for(1), Err(Error::UnsupportedVersion(1))));
        assert!(matches!(codec_for(99), Err(Error::UnsupportedVersion(99))));
    }

    // ------------------------------------------------------------------
    // The per-record HPKE composition and the signature gate (moved
    // verbatim from the dissolved API-red file).
    // ------------------------------------------------------------------

    const RED_SESSION: [u8; 16] = [0u8, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    const RED_WIRE: &str = "wire-red-session";

    fn lane_inputs<'a>(
        epoch: u32,
        sender: &'a str,
        idx: u64,
        class: RecordClass,
        identity: &'a IdentityHalf,
        signature: RecordSignature<'a>,
        seed: Option<SealSeed>,
    ) -> super::SealInputs<'a> {
        super::SealInputs {
            session_uuid: RED_SESSION,
            wire_session_id: RED_WIRE,
            epoch,
            sender_kid: sender,
            idx,
            class,
            identity,
            signature,
            seed,
        }
    }

    fn lane_open_inputs<'a>(
        leg: &'a crate::private::leg::LegRecord,
        class: RecordClass,
        identity: &'a IdentityHalf,
    ) -> AadInputs<'a> {
        AadInputs {
            session_uuid: RED_SESSION,
            wire_session_id: RED_WIRE,
            leg,
            class,
            identity,
        }
    }

    #[test]
    fn seals_per_record_hpke_with_the_wire_nonce_and_the_write_only_lane() {
        let key = EpochKey::mint().expect("mint");
        let sender = keys::generate_key_set().expect("sender set");
        let sender_kid = sender.public().sig_kid.clone();
        let identity = IdentityHalf {
            kind: Some("agent_message_chunk".into()),
            ..Default::default()
        };
        let seed = SealSeed {
            nonce: [0x41; 24],
            ikm_e: [0x42; 32],
        };
        let sealed = V2
            .seal(
                &key,
                &lane_inputs(
                    1,
                    &sender_kid,
                    1,
                    RecordClass::AgentUpdate,
                    &identity,
                    RecordSignature::Unsigned,
                    Some(seed),
                ),
                b"delta bytes",
            )
            .expect("seal an unsigned delta");
        // The leg record is the closed five fields at v:2.
        assert_eq!(sealed.leg.v, 2);
        assert_eq!(sealed.leg.epoch, 1);
        assert_eq!(sealed.leg.sender, sender_kid);
        assert_eq!(sealed.leg.idx, 1);
        assert_eq!(sealed.leg.n, crate::private::b64::encode(&[0x41; 24]));
        // The body carries the 32-byte encapsulation prefix INSIDE it, and
        // the unsigned record is exactly enc ‖ ct (16-byte tag floor).
        assert_eq!(sealed.ciphertext.len(), 32 + b"delta bytes".len() + 16);
        let opened = V2
            .open(
                &key,
                &lane_open_inputs(&sealed.leg, RecordClass::AgentUpdate, &identity),
                &sealed.ciphertext,
                None,
            )
            .expect("open with the session sk");
        assert_eq!(opened.plaintext, b"delta bytes");
        assert!(!opened.signed, "a delta is surfaced as unsigned");
        // Sealing requires only the pk; opening requires the sk.
        let public_only = EpochKey::public_only(key.pk());
        assert!(
            V2.seal(
                &public_only,
                &lane_inputs(
                    1,
                    &sender_kid,
                    2,
                    RecordClass::AgentUpdate,
                    &identity,
                    RecordSignature::Unsigned,
                    None
                ),
                b"x"
            )
            .is_ok(),
            "the write-only lane seals"
        );
        assert!(
            V2.open(
                &public_only,
                &lane_open_inputs(&sealed.leg, RecordClass::AgentUpdate, &identity),
                &sealed.ciphertext,
                None
            )
            .is_err(),
            "the write-only lane never opens"
        );
        // The wire nonce is load-bearing: the same seed and a different n
        // produce a different body (n is the AEAD nonce, not decoration).
        let other = V2
            .seal(
                &key,
                &lane_inputs(
                    1,
                    &sender_kid,
                    1,
                    RecordClass::AgentUpdate,
                    &identity,
                    RecordSignature::Unsigned,
                    Some(SealSeed {
                        nonce: [0x43; 24],
                        ikm_e: [0x42; 32],
                    }),
                ),
                b"delta bytes",
            )
            .expect("seal");
        assert_ne!(other.ciphertext, sealed.ciphertext);
    }

    #[test]
    fn finals_carry_per_record_ed25519_signatures() {
        let key = EpochKey::mint().expect("mint");
        let sender = keys::generate_key_set().expect("sender set");
        let sender_kid = sender.public().sig_kid.clone();
        let (sender_pk, _) =
            keys::validated_public_bytes(&sender.public().sig_pk, &sender.public().wrap_pk)
                .expect("canonical");
        let identity = IdentityHalf {
            agent_id: Some("agent-1".into()),
            ..Default::default()
        };
        let sealed = V2
            .seal(
                &key,
                &lane_inputs(
                    1,
                    &sender_kid,
                    1,
                    RecordClass::UserTurn,
                    &identity,
                    RecordSignature::Signed(&sender.signing_key()),
                    None,
                ),
                b"the signed user turn",
            )
            .expect("seal a signed user turn");
        // The body: enc ‖ ct ‖ sig(64).
        assert_eq!(
            sealed.ciphertext.len(),
            32 + b"the signed user turn".len() + 16 + 64
        );
        // Opening with the resolved sig_pk verifies the signature.
        let opened = V2
            .open(
                &key,
                &lane_open_inputs(&sealed.leg, RecordClass::UserTurn, &identity),
                &sealed.ciphertext,
                Some(&sender_pk),
            )
            .expect("open and verify");
        assert!(opened.signed);
        assert_eq!(opened.plaintext, b"the signed user turn");
        // A tampered signature refuses, never silently downgrades.
        let mut tampered = sealed.ciphertext.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert!(
            V2.open(
                &key,
                &lane_open_inputs(&sealed.leg, RecordClass::UserTurn, &identity),
                &tampered,
                Some(&sender_pk)
            )
            .is_err(),
            "a tampered signature must refuse"
        );
        // A foreign verifier key refuses.
        let foreign = keys::generate_key_set().expect("foreign");
        let (foreign_pk, _) =
            keys::validated_public_bytes(&foreign.public().sig_pk, &foreign.public().wrap_pk)
                .expect("canonical");
        assert!(
            V2.open(
                &key,
                &lane_open_inputs(&sealed.leg, RecordClass::UserTurn, &identity),
                &sealed.ciphertext,
                Some(&foreign_pk)
            )
            .is_err(),
            "a foreign key must refuse"
        );
        // A signed record opened without the signer's pk is an explicit
        // refusal — never an unverified silent pass.
        assert!(V2
            .open(
                &key,
                &lane_open_inputs(&sealed.leg, RecordClass::UserTurn, &identity),
                &sealed.ciphertext,
                None
            )
            .is_err());
        // The signer's kid is bound: sealing under another kid refuses.
        let other = keys::generate_key_set().expect("other set");
        assert!(
            V2.seal(
                &key,
                &lane_inputs(
                    1,
                    &other.public().sig_kid,
                    1,
                    RecordClass::UserTurn,
                    &identity,
                    RecordSignature::Signed(&sender.signing_key()),
                    None
                ),
                b"x"
            )
            .is_err(),
            "the leg sender must name the signer"
        );
    }

    #[test]
    fn kid_substitution_never_verifies_and_resolution_names_the_signer() {
        // Signature verification
        // resolves WHICH admitted keypair signed — the leg sender kid is
        // SHA256("hypercli/kid/v1" ‖ sig_pk), so it names exactly one
        // keypair. A signature made under kid K does not verify under any
        // other kid: resolving the SUBSTITUTED kid yields the wrong sig_pk
        // and the verification refuses — pinned explicitly, not implicitly
        // via the AAD.
        let key = EpochKey::mint().expect("mint");
        let signer = keys::generate_key_set().expect("the signing set");
        let other = keys::generate_key_set().expect("the substituted set");
        let (signer_pk, _) =
            keys::validated_public_bytes(&signer.public().sig_pk, &signer.public().wrap_pk)
                .expect("canonical");
        let (other_pk, _) =
            keys::validated_public_bytes(&other.public().sig_pk, &other.public().wrap_pk)
                .expect("canonical");
        let identity = IdentityHalf::default();
        let sealed = V2
            .seal(
                &key,
                &lane_inputs(
                    1,
                    &signer.public().sig_kid,
                    1,
                    RecordClass::UserTurn,
                    &identity,
                    RecordSignature::Signed(&signer.signing_key()),
                    None,
                ),
                b"the signed turn",
            )
            .expect("seal under the signer's kid");
        // The honest resolution: kid K → the signer's sig_pk → verifies.
        assert_eq!(
            keys::kid(&signer_pk),
            sealed.leg.sender,
            "the leg kid names exactly the signing keypair"
        );
        let opened = V2
            .open(
                &key,
                &lane_open_inputs(&sealed.leg, RecordClass::UserTurn, &identity),
                &sealed.ciphertext,
                Some(&signer_pk),
            )
            .expect("the honest resolution verifies");
        assert!(opened.signed);
        // The substitution: the leg claims the OTHER kid; resolving that
        // kid yields the other pk and the verification refuses.
        let mut substituted = sealed.leg.clone();
        substituted.sender = other.public().sig_kid.clone();
        assert_ne!(keys::kid(&other_pk), keys::kid(&signer_pk));
        assert!(
            V2.open(
                &key,
                &lane_open_inputs(&substituted, RecordClass::UserTurn, &identity),
                &sealed.ciphertext,
                Some(&other_pk)
            )
            .is_err(),
            "a signature under kid K never verifies under another kid"
        );
    }
}
