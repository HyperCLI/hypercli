// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Signed session key stanzas and epoch public-key confirmation.

use crate::private::{b64, hpke, keys, sign, Error, Result};
use ed25519_dalek::SigningKey;
use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use x25519_dalek::PublicKey as XPublicKey;

/// The one supported KEM id spelled as its wire string.
pub const KEM_X25519: &str = "x25519";

/// One wrapped session sk. `enc` is 32 bytes (DHKEM(X25519)
/// encapsulation); `ct` is 48 bytes (a 32-byte session sk plus the
/// 16-byte tag) — byte-identical with the v1 envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stanza {
    /// The recipient's wrap kid.
    pub recipient_kid: String,
    /// The KEM id ("x25519"; future additive values ride beside it).
    pub kem: String,
    /// The encapsulation, canonical base64url.
    pub enc: String,
    /// The wrapped DEK, canonical base64url.
    pub ct: String,
    /// The wrapping key set's kid (the signer).
    pub wrapped_by: String,
    /// When the stanza was written (epoch seconds).
    pub wrapped_at: u64,
    /// The stanza signature, canonical base64url.
    pub sig: String,
}

pub(crate) fn check_epoch(epoch: u32) -> Result<()> {
    if !(1..=i32::MAX as u32).contains(&epoch) {
        return Err(Error::Invalid("Invalid private session epoch".into()));
    }
    Ok(())
}

/// The wire u32 must fit a positive signed database integer.
pub fn served_epoch(bag: &Value) -> Option<u32> {
    u32::try_from(bag.get("epoch")?.as_u64()?)
        .ok()
        .filter(|&epoch| check_epoch(epoch).is_ok())
}

/// Decode in wire order, leaving each row's error for the caller to handle.
pub fn decode_stanzas(rows: &[Value]) -> impl Iterator<Item = serde_json::Result<Stanza>> + '_ {
    rows.iter().cloned().map(serde_json::from_value)
}

/// The first matching row determines membership and is the only one to open.
pub fn first_for_recipient<'a>(stanzas: &'a [Stanza], wrap_kid: &str) -> Option<&'a Stanza> {
    stanzas.iter().find(|row| row.recipient_kid == wrap_kid)
}

/// The canonical stanza encoding the signature covers (P10: the stanza
/// bytes, never "JWE bytes"): `layout 0x01 ‖ recipient_kid_len(u8) ‖ kid ‖
/// kem_len(u8) ‖ kem ‖ enc(32) ‖ ct(48)`.
fn stanza_bytes(kid: &[u8], kem: &str, enc: &[u8], ct: &[u8]) -> Result<Vec<u8>> {
    let kem = kem.as_bytes();
    if kid.len() > 255 || kem.len() > 255 {
        return Err(Error::Encoding);
    }
    let mut out = Vec::with_capacity(3 + kid.len() + kem.len() + enc.len() + ct.len());
    out.push(0x01);
    out.push(kid.len() as u8);
    out.extend_from_slice(kid);
    out.push(kem.len() as u8);
    out.extend_from_slice(kem);
    out.extend_from_slice(enc);
    out.extend_from_slice(ct);
    Ok(out)
}

impl Stanza {
    /// Strict parse: canonical decodings and the pinned lengths.
    pub fn parse_strict(&self) -> Result<ParsedStanza> {
        let enc = b64::decode(&self.enc)?;
        let ct = b64::decode(&self.ct)?;
        if enc.len() != 32 {
            return Err(Error::Invalid("enc must decode to 32 bytes".into()));
        }
        if ct.len() != 48 {
            return Err(Error::Invalid("ct must decode to 48 bytes".into()));
        }
        let recipient_kid = b64::decode(&self.recipient_kid)?;
        b64::decode(&self.wrapped_by)?;
        let sig = b64::decode(&self.sig)?;
        Ok(ParsedStanza {
            recipient_kid,
            enc: enc.as_slice().try_into().expect("length checked"),
            ct: ct.as_slice().try_into().expect("length checked"),
            sig: sig.as_slice().try_into().map_err(|_| Error::Encoding)?,
        })
    }
}

/// The strict-decoded fields of a stanza.
#[derive(Debug)]
pub struct ParsedStanza {
    /// Reuse the canonical decode for both signature verification and wrap AAD.
    pub recipient_kid: Vec<u8>,
    /// The 32-byte encapsulation.
    pub enc: [u8; 32],
    /// The 48-byte wrapped DEK.
    pub ct: [u8; 48],
    /// The 64-byte signature.
    pub sig: [u8; 64],
}

/// Wrap the session sk for a recipient (fresh encapsulation randomness
/// per stanza — RFC 9180 §9.2.3; fixture F1). The envelope is
/// byte-identical with the v1 wrap: only the wrapped secret changed.
#[allow(
    clippy::too_many_arguments,
    reason = "Keep the low-level vector API compatible with native callers"
)]
pub fn wrap_session_key(
    wrapper_signing: &SigningKey,
    wrapper_kid: &str,
    recipient_public: &keys::KeySetPublic,
    session_uuid: &[u8; 16],
    epoch: u32,
    sk: &crate::private::record::SessionSk,
    now_seconds: u64,
    ikm_e: Option<[u8; 32]>,
) -> Result<Stanza> {
    check_epoch(epoch)?;
    let recipient_kid_bytes = b64::decode(&recipient_public.wrap_kid)?;
    let wrap_pk = keys::wrap_key_bytes(&b64::decode(&recipient_public.wrap_pk)?)?;
    let pk_r = XPublicKey::from(wrap_pk);
    let aad = crate::private::aad::wrap_aad(session_uuid, epoch, &recipient_kid_bytes);
    let (enc, ct) = hpke::seal_base(&pk_r, hpke::KEYBAG_INFO, &aad, sk.expose_secret(), ikm_e)?;
    let bytes = stanza_bytes(&recipient_kid_bytes, KEM_X25519, &enc, &ct)?;
    let sig = sign::stanza_signature(
        wrapper_signing,
        session_uuid,
        epoch,
        &recipient_kid_bytes,
        &bytes,
    );
    Ok(Stanza {
        recipient_kid: recipient_public.wrap_kid.clone(),
        kem: KEM_X25519.into(),
        enc: b64::encode(&enc),
        ct: b64::encode(&ct),
        wrapped_by: wrapper_kid.into(),
        wrapped_at: now_seconds,
        sig: b64::encode(&sig),
    })
}

/// Verify a stanza's signature against the wrapper's public key and the
/// recipient's pinned view (F12: a planted stanza fails the view —
/// "unrecognized wrap", never a silent decrypt).
pub fn verify_stanza(
    stanza: &Stanza,
    wrapper_public: &[u8; 32],
    session_uuid: &[u8; 16],
    epoch: u32,
) -> Result<()> {
    check_epoch(epoch)?;
    let parsed = stanza.parse_strict()?;
    let bytes = stanza_bytes(&parsed.recipient_kid, &stanza.kem, &parsed.enc, &parsed.ct)?;
    sign::verify_stanza_signature(
        wrapper_public,
        session_uuid,
        epoch,
        &parsed.recipient_kid,
        &bytes,
        &parsed.sig,
    )
}

/// Open one's own stanza and recover the session sk. Unknown-`kem`
/// stanzas are ignored upstream (fetchable, never decrypted) — this
/// function is only reached for the supported KEM.
pub fn unwrap_session_key(
    stanza: &Stanza,
    secret: &crate::private::keys::KeySetPrivate,
    session_uuid: &[u8; 16],
    epoch: u32,
) -> Result<crate::private::record::SessionSk> {
    check_epoch(epoch)?;
    if stanza.kem != KEM_X25519 {
        return Err(Error::UnsupportedVersion(0));
    }
    let parsed = stanza.parse_strict()?;
    let aad = crate::private::aad::wrap_aad(session_uuid, epoch, &parsed.recipient_kid);
    let dek_bytes = hpke::open_base(
        &parsed.enc,
        &secret.wrap_secret(),
        hpke::KEYBAG_INFO,
        &aad,
        &parsed.ct,
    )?;
    let material: [u8; 32] = dek_bytes
        .as_slice()
        .try_into()
        .map_err(|_| Error::Invalid("the wrapped key must be 32 bytes".into()))?;
    Ok(secrecy::SecretBox::new(Box::new(material)))
}

/// The first-writer-win conflict rule: same `(session, epoch, recipient)`
/// must be byte-identical or surfaced as a conflict ("unrecognized
/// wrap"), never silently overwritten.
#[cfg(test)]
fn stanza_conflicts(existing: &Stanza, incoming: &Stanza) -> bool {
    existing.enc != incoming.enc
        || existing.ct != incoming.ct
        || existing.wrapped_by != incoming.wrapped_by
}

/// The pk↔sk confirmation check at bag open (the v2 shape of the
/// key-confirmation duty — confirm_newest's replacement, wired in every
/// stack): the unwrapped private half must derive exactly the epoch's
/// served/uploaded public key. A mismatched pair refuses loudly, never a
/// silent wrong-key unlock.
pub fn confirm_epoch_key(
    sk: &crate::private::record::SessionSk,
    expected_pk: &[u8; 32],
) -> Result<()> {
    let derived = crate::private::record::epoch_pk_of(sk.expose_secret());
    if derived == *expected_pk {
        Ok(())
    } else {
        Err(Error::Invalid(
            "the session key does not confirm against the epoch public key".into(),
        ))
    }
}

/// The served epoch public key off a fetched bag DTO (the client and
/// runtime lanes serve it beside the stanzas): canonical base64url of
/// exactly 32 bytes, or None when the bag predates it.
pub fn served_epoch_pk(bag: &Value) -> Option<[u8; 32]> {
    let text = bag.get("enc_pk")?.as_str()?;
    let bytes = b64::decode(text).ok()?;
    bytes.as_slice().try_into().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::private::ops;
    use crate::private::record::EpochKey;

    fn fixtures() -> (
        crate::private::keys::KeySetPrivate,
        crate::private::keys::KeySetPrivate,
    ) {
        let wrapper = crate::private::keys::key_set_from_seeds([1u8; 32], [2u8; 32]);
        let recipient = crate::private::keys::key_set_from_seeds([3u8; 32], [4u8; 32]);
        (wrapper, recipient)
    }

    #[test]
    fn served_epoch_requires_a_positive_i32() {
        use serde_json::json;
        assert_eq!(served_epoch(&json!({})), None);
        for epoch in [
            json!(null),
            json!("1"),
            json!(-1),
            json!(0),
            json!(1.5),
            json!(2147483648u64),
            json!(4294967296u64),
        ] {
            assert_eq!(served_epoch(&json!({"epoch": epoch})), None);
        }
        for epoch in [1, 2147483647u32] {
            assert_eq!(served_epoch(&json!({"epoch": epoch})), Some(epoch));
        }
    }

    #[test]
    fn wrap_and_unwrap_round_trip_with_signature() {
        let (wrapper, recipient) = fixtures();
        let key = EpochKey::mint().expect("epoch key");
        let sk = key.sk().expect("sk");
        let session = [7u8; 16];
        let wrapper_public = wrapper.public();
        let stanza = wrap_session_key(
            &wrapper.signing_key(),
            &wrapper_public.sig_kid,
            &recipient.public(),
            &session,
            1,
            sk,
            1_700_000_000,
            None,
        )
        .expect("wrap");
        assert_eq!(stanza.kem, KEM_X25519);
        // The signature verifies against the wrapper's public key.
        let (wrapper_pk, _) =
            keys::validated_public_bytes(&wrapper_public.sig_pk, &wrapper_public.wrap_pk)
                .expect("registered wrapper");
        verify_stanza(&stanza, &wrapper_pk, &session, 1).expect("signature");
        // The recipient recovers the DEK.
        let recovered = unwrap_session_key(&stanza, &recipient, &session, 1).expect("unwrap");
        assert_eq!(recovered.expose_secret(), sk.expose_secret());
        confirm_epoch_key(&recovered, &key.pk()).expect("the sk derives the epoch pk");
    }

    #[test]
    fn f12_planted_stanza_fails_the_view() {
        let (wrapper, recipient) = fixtures();
        let attacker = crate::private::keys::key_set_from_seeds([9u8; 32], [10u8; 32]);
        let key = EpochKey::mint().expect("epoch key");
        let sk = key.sk().expect("sk");
        let session = [7u8; 16];
        // A planted stanza: the attacker's key wraps for the recipient.
        let planted = wrap_session_key(
            &attacker.signing_key(),
            &attacker.public().sig_kid,
            &recipient.public(),
            &session,
            1,
            sk,
            1_700_000_000,
            None,
        )
        .expect("planted wrap");
        let (attacker_pk, _) = attacker.public_bytes();
        // The signature itself is valid (the attacker really signed).
        verify_stanza(&planted, &attacker_pk, &session, 1)
            .expect("the attacker's own signature holds");
        // But the pinned view refuses the signer: "unrecognized wrap".
        let mut view = crate::private::view::PinnedView::new();
        view.add_member(wrapper.public().sig_kid.clone());
        assert!(
            !view.accepts(&planted.wrapped_by),
            "F12: the planted signer is outside the view"
        );
        // And a swap of the wrapper's public key for verification fails.
        let (wrapper_pk, _) = wrapper.public_bytes();
        assert!(verify_stanza(&planted, &wrapper_pk, &session, 1).is_err());
    }

    #[test]
    fn first_writer_wins_on_byte_identity() {
        let (wrapper, recipient) = fixtures();
        let key = EpochKey::mint().expect("epoch key");
        let sk = key.sk().expect("sk");
        let session = [7u8; 16];
        let first = wrap_session_key(
            &wrapper.signing_key(),
            &wrapper.public().sig_kid,
            &recipient.public(),
            &session,
            1,
            sk,
            1,
            None,
        )
        .expect("wrap");
        let second = wrap_session_key(
            &wrapper.signing_key(),
            &wrapper.public().sig_kid,
            &recipient.public(),
            &session,
            1,
            sk,
            2,
            None,
        )
        .expect("wrap");
        // Fresh encapsulation: the bytes differ — a conflict, surfaced.
        assert!(stanza_conflicts(&first, &second));
        let identical = first.clone();
        assert!(!stanza_conflicts(&first, &identical));
    }

    #[test]
    fn strict_parse_rejects_wrong_lengths() {
        let (wrapper, recipient) = fixtures();
        let key = EpochKey::mint().expect("epoch key");
        let sk = key.sk().expect("sk");
        let session = [7u8; 16];
        let mut stanza = wrap_session_key(
            &wrapper.signing_key(),
            &wrapper.public().sig_kid,
            &recipient.public(),
            &session,
            1,
            sk,
            1,
            None,
        )
        .expect("wrap");
        let parsed = stanza.parse_strict().unwrap();
        assert_eq!(b64::encode(&parsed.recipient_kid), stanza.recipient_kid);
        assert_eq!(b64::encode(&parsed.sig), stanza.sig);
        stanza.sig = "!".into();
        assert!(matches!(stanza.parse_strict(), Err(Error::Encoding)));
        stanza.ct = b64::encode(&[0u8; 47]);
        assert!(matches!(stanza.parse_strict(), Err(Error::Invalid(message))
            if message == "ct must decode to 48 bytes"));
        stanza.ct = b64::encode(&[0u8; 48]);
        stanza.enc = b64::encode(&[0u8; 31]);
        assert!(matches!(stanza.parse_strict(), Err(Error::Invalid(message))
            if message == "enc must decode to 32 bytes"));
    }

    #[test]
    fn stanzas_wrap_the_session_sk_in_the_unchanged_envelope() {
        let wrapper = crate::private::keys::key_set_from_seeds([1u8; 32], [2u8; 32]);
        let recipient = crate::private::keys::key_set_from_seeds([3u8; 32], [4u8; 32]);
        let key = EpochKey::mint().expect("mint");
        let session = ops::SessionContext {
            session_uuid: [0u8, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
            wire_session_id: "wire-red-session".to_owned(),
            epoch: 1,
        };
        let sk = key.sk().expect("sk");
        let stanza = wrap_session_key(
            &wrapper.signing_key(),
            &wrapper.public().sig_kid,
            &recipient.public(),
            &session.session_uuid,
            session.epoch,
            sk,
            1_700_000_000,
            Some([0x21; 32]),
        )
        .expect("wrap the session sk");
        // The stanza shapes are byte-identical: enc 32, ct 48 (a 32-byte sk
        // plus the 16-byte tag), the signed stanza bytes.
        assert_eq!(b64::decode(&stanza.enc).expect("canonical").len(), 32);
        assert_eq!(b64::decode(&stanza.ct).expect("canonical").len(), 48);
        let (wrapper_pk, _) = crate::private::keys::validated_public_bytes(
            &wrapper.public().sig_pk,
            &wrapper.public().wrap_pk,
        )
        .expect("canonical");
        verify_stanza(&stanza, &wrapper_pk, &session.session_uuid, session.epoch)
            .expect("the stanza signature still verifies");
        let recovered =
            unwrap_session_key(&stanza, &recipient, &session.session_uuid, session.epoch)
                .expect("unwrap");
        assert_eq!(recovered.expose_secret(), sk.expose_secret());
        // The pk↔sk check at bag open: the recovered sk derives the epoch pk.
        confirm_epoch_key(&recovered, &key.pk()).expect("the sk derives the served pk");
        let mut wrong = key.pk();
        wrong[0] ^= 1;
        assert!(
            confirm_epoch_key(&recovered, &wrong).is_err(),
            "a mismatched pk refuses loudly"
        );
    }
}
