// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Key-set identity: the kid derivation rule (the restored Edit-H pin)
//! and the two-keypair shape.

use crate::private::{b64, Error, Result};
use ed25519_dalek::VerifyingKey;
use rand_core::{OsRng, RngCore};
use secrecy::{ExposeSecret, SecretBox};
use sha2::Digest;
use x25519_dalek::{PublicKey as XPublicKey, StaticSecret as XStaticSecret};

/// The kid derivation label. Kids are computed over canonical bytes with
/// a labelled hash: no padding or alphabet variants, never truncated,
/// never recycled.
const KID_LABEL: &[u8] = b"hypercli/kid/v1";

/// A canonical key-set kid: base64url of the labelled SHA-256 over the
/// raw public-key bytes.
pub fn kid(public_key: &[u8]) -> String {
    let mut tagged = Vec::with_capacity(KID_LABEL.len() + public_key.len());
    tagged.extend_from_slice(KID_LABEL);
    tagged.extend_from_slice(public_key);
    let digest = sha2::Sha256::digest(&tagged);
    b64::encode(&digest)
}

/// A public key set: the signing (Ed25519) and wrapping (X25519) halves
/// with their kids. Public material only — safe to persist, serve, and
/// log.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KeySetPublic {
    /// The Ed25519 verification key, canonical base64url.
    pub sig_pk: String,
    /// The X25519 wrap key, canonical base64url.
    pub wrap_pk: String,
    /// The signing half's kid.
    pub sig_kid: String,
    /// The wrapping half's kid.
    pub wrap_kid: String,
}

/// A private key set. The scalars live in zeroizing secrecy boxes and are
/// never persisted by the core; custody is the caller's discipline
/// ([`crate::private::custody`]).
pub struct KeySetPrivate {
    signing: SecretBox<[u8; 32]>,
    wrapping: SecretBox<[u8; 32]>,
}

impl Clone for KeySetPrivate {
    fn clone(&self) -> Self {
        // secrecy's CloneableSecret covers scalars only; arrays re-box
        // through the exposed bytes (zeroize on drop covers both lives).
        KeySetPrivate {
            signing: SecretBox::new(Box::new(*self.signing.expose_secret())),
            wrapping: SecretBox::new(Box::new(*self.wrapping.expose_secret())),
        }
    }
}

impl KeySetPrivate {
    /// The Ed25519 signing key.
    pub fn signing_key(&self) -> ed25519_dalek::SigningKey {
        ed25519_dalek::SigningKey::from_bytes(self.signing.expose_secret())
    }

    /// The X25519 static secret.
    pub fn wrap_secret(&self) -> XStaticSecret {
        XStaticSecret::from(*self.wrapping.expose_secret())
    }

    /// The X25519 static secret bytes (already clamped by x25519-dalek).
    pub(crate) fn wrap_secret_bytes(&self) -> SecretBox<[u8; 32]> {
        SecretBox::new(Box::new(*self.wrapping.expose_secret()))
    }

    pub(crate) fn public_bytes(&self) -> ([u8; 32], [u8; 32]) {
        (
            self.signing_key().verifying_key().to_bytes(),
            XPublicKey::from(&self.wrap_secret()).to_bytes(),
        )
    }

    /// The public half of the set.
    pub fn public(&self) -> KeySetPublic {
        let (signing_pk, wrap_pk) = self.public_bytes();
        KeySetPublic {
            sig_pk: b64::encode(&signing_pk),
            wrap_pk: b64::encode(&wrap_pk),
            sig_kid: kid(&signing_pk),
            wrap_kid: kid(&wrap_pk),
        }
    }
}

impl std::fmt::Debug for KeySetPrivate {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("KeySetPrivate")
            .finish_non_exhaustive()
    }
}

/// The birational safety check (pin P5/N1). On 25519 the registry's
/// `sig_pk == wrap_pk` byte-inequality check is blind to a key set whose
/// two halves were converted from one seed: the Ed25519 and X25519
/// encodings differ even when the scalar is shared. This check derives the
/// Montgomery form of the signing public key and refuses the set when it
/// equals the wrap public key. Normative in BOTH generation stacks; the
/// fixture F15 form is a seed-converted pair.
pub fn birational_safe(sig_pk_bytes: &[u8; 32], wrap_pk_bytes: &[u8; 32]) -> bool {
    let compressed = curve25519_dalek::edwards::CompressedEdwardsY(*sig_pk_bytes);
    let Some(edwards) = compressed.decompress() else {
        // A non-decompressable signing key is refused by the strict
        // verification path; not this check's concern.
        return true;
    };
    let montgomery = edwards.to_montgomery();
    montgomery.as_bytes() != wrap_pk_bytes
}

/// Generate a key set from independent randomness, refusing loudly if the
/// birational self-check ever fires (pin P5/N1; fixture F15).
pub fn generate_key_set() -> Result<KeySetPrivate> {
    let mut signing_seed = [0u8; 32];
    let mut wrapping_seed = [0u8; 32];
    // OS CSPRNG only; failure aborts, no fallback.
    OsRng.fill_bytes(&mut signing_seed);
    OsRng.fill_bytes(&mut wrapping_seed);
    // The seeds box directly — the secrecy box zeroizes on drop by
    // itself; a manual zeroize BEFORE boxing would store the wiped array
    // (B1: exactly the bug that gave every mint one shared identity).
    let set = key_set_from_seeds(signing_seed, wrapping_seed);
    let (sig_pk, wrap_pk) = set.public_bytes();
    check_generated_pair(&sig_pk, &wrap_pk)?;
    Ok(set)
}

/// The generation-time self-check against an explicitly supplied pair —
/// the F15 shape: a caller that constructed a seed-converted set is
/// refused here rather than at the registry.
pub fn check_generated_pair(sig_pk_bytes: &[u8; 32], wrap_pk_bytes: &[u8; 32]) -> Result<()> {
    if sig_pk_bytes == wrap_pk_bytes || !birational_safe(sig_pk_bytes, wrap_pk_bytes) {
        return Err(Error::RefusedKeySet);
    }
    Ok(())
}

/// Registration-time public-key validation (fixture F6c/F7c's crate half):
/// strict decoding, small-order refusal, and the birational check across
/// the halves. The backend mirrors these duties in Python over the same
/// public rules.
pub fn validate_public_key_set(sig_pk_text: &str, wrap_pk_text: &str) -> Result<(String, String)> {
    let (sig_pk, wrap_pk) = validated_public_bytes(sig_pk_text, wrap_pk_text)?;
    Ok((kid(&sig_pk), kid(&wrap_pk)))
}

pub(crate) fn wrap_key_bytes(raw: &[u8]) -> Result<[u8; 32]> {
    raw.try_into()
        .map_err(|_| Error::Invalid("wrap_pk must decode to 32 bytes".into()))
}

/// Return the checked signing and wrapping halves for an admission signature.
/// Decode both fields before checking lengths to preserve registration errors.
pub fn validated_public_bytes(
    sig_pk_text: &str,
    wrap_pk_text: &str,
) -> Result<([u8; 32], [u8; 32])> {
    let sig_raw = b64::decode(sig_pk_text)?;
    let wrap_raw = b64::decode(wrap_pk_text)?;
    let sig_pk: &[u8; 32] = sig_raw
        .as_slice()
        .try_into()
        .map_err(|_| Error::Invalid("sig_pk must decode to 32 bytes".into()))?;
    let wrap_pk = wrap_key_bytes(&wrap_raw)?;
    // Strict Ed25519 key decoding: non-canonical encodings and small-order
    // keys are refused (F7c).
    let verifying = VerifyingKey::from_bytes(sig_pk).map_err(|_| Error::RefusedKeySet)?;
    if verifying.is_weak() || verifying.to_edwards().compress().to_bytes() != *sig_pk {
        return Err(Error::RefusedKeySet);
    }
    // X25519 wrap key: the registry refuses the closed set of low-order
    // all-zero wrap keys (F6c) — the enforcement below is the whole check.
    if is_low_order_x25519(&wrap_pk) {
        return Err(Error::RefusedKeySet);
    }
    check_generated_pair(sig_pk, &wrap_pk)?;
    Ok((*sig_pk, wrap_pk))
}

/// The closed set of low-order X25519 points whose shared secret is
/// public (RFC 9180 §7.1.4's registration-time complement; F6c).
fn is_low_order_x25519(public: &[u8; 32]) -> bool {
    const LOW_ORDER: [[u8; 32]; 10] = [
        [0; 32],
        [1; 32],
        [
            0xe0, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae, 0x65, 0x6e, 0xfa, 0xca, 0xbc, 0x9e,
            0xf6, 0x73, 0x9c, 0x1d, 0xf3, 0x16, 0x9c, 0x03, 0x3c, 0x67, 0x8b, 0xa1, 0x0d, 0xd2,
            0x06, 0xc5, 0x8c, 0x83,
        ],
        [
            0x5f, 0x9c, 0x95, 0xbc, 0xa3, 0x50, 0x8c, 0x24, 0xb1, 0xd0, 0xb1, 0x55, 0x9c, 0x83,
            0xef, 0x5b, 0x04, 0x44, 0x5c, 0xc4, 0x58, 0x1c, 0x06, 0xe9, 0x89, 0x60, 0x05, 0x13,
            0x27, 0x03, 0xa4, 0x7c,
        ],
        [
            0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0x7f,
        ],
        [
            0xed, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0x7f,
        ],
        [
            0xee, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0x7f,
        ],
        [
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x80,
        ],
        [
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00,
        ],
        [
            0xe1, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae, 0x65, 0x6e, 0xfa, 0xca, 0xbc, 0x9e,
            0xf6, 0x73, 0x9c, 0x1d, 0xf3, 0x16, 0x9c, 0x03, 0x3c, 0x67, 0x8b, 0xa1, 0x0d, 0xd2,
            0x06, 0xc5, 0x8c, 0x83,
        ],
    ];
    LOW_ORDER.contains(public)
}

/// Build a key set from validated custody scalars or deterministic fixture
/// seeds. New production identities always use [`generate_key_set`].
pub fn key_set_from_seeds(signing_seed: [u8; 32], wrapping_seed: [u8; 32]) -> KeySetPrivate {
    KeySetPrivate {
        signing: SecretBox::new(Box::new(signing_seed)),
        wrapping: SecretBox::new(Box::new(wrapping_seed)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_public_halves_match_the_identity_and_keep_decode_order() {
        let set = key_set_from_seeds([1; 32], [2; 32]);
        let public = set.public();
        assert_eq!(
            validated_public_bytes(&public.sig_pk, &public.wrap_pk).unwrap(),
            set.public_bytes()
        );
        assert_eq!(
            validate_public_key_set(&public.sig_pk, &public.wrap_pk).unwrap(),
            (public.sig_kid, public.wrap_kid)
        );
        let short = b64::encode(&[1; 31]);
        assert!(matches!(
            validated_public_bytes(&short, "!"),
            Err(Error::Encoding)
        ));
        assert!(matches!(
            validated_public_bytes(&short, &short),
            Err(Error::Invalid(message)) if message == "sig_pk must decode to 32 bytes"
        ));
        assert!(matches!(
            validated_public_bytes(&public.sig_pk, &short),
            Err(Error::Invalid(message)) if message == "wrap_pk must decode to 32 bytes"
        ));
    }

    #[test]
    fn kids_are_canonical_and_stable() {
        let set = generate_key_set().expect("independent randomness");
        let public = set.public();
        assert_eq!(
            public.sig_kid,
            kid(&b64::decode(&public.sig_pk).expect("canonical"))
        );
        assert_ne!(public.sig_kid, public.wrap_kid);
        assert!(!public.sig_kid.contains('='));
    }

    /// B1's regression pin: two independent mints must carry DISTINCT
    /// identities on both halves. The bug this pins: the signing seed was
    /// zeroized BEFORE boxing, so every Rust-minted key set shared one
    /// (publicly derivable) signing identity — the golden fixtures never
    /// caught it because they mint from fixed seeds, and single-mint
    /// tests cannot see a shared constant.
    #[test]
    fn two_mints_differ() {
        let a = generate_key_set().expect("mint a");
        let b = generate_key_set().expect("mint b");
        let pa = a.public();
        let pb = b.public();
        assert_ne!(pa.sig_pk, pb.sig_pk, "the signing halves must differ");
        assert_ne!(pa.sig_kid, pb.sig_kid, "the sig kids must differ");
        assert_ne!(pa.wrap_pk, pb.wrap_pk, "the wrap halves must differ");
        assert_ne!(pa.wrap_kid, pb.wrap_kid, "the wrap kids must differ");
    }

    #[test]
    fn f15_birational_refusal_on_seed_converted_pair() {
        // A seed-converted pair: the Ed25519 key and the X25519 key
        // sharing one scalar. Ed25519 derives its scalar as
        // clamp(SHA-512(seed)[0..32]); the X25519 half is built from that
        // same clamped scalar. The byte-inequality check is blind (the
        // encodings differ); the birational check must fire.
        let seed: [u8; 32] = core::array::from_fn(|index| index as u8);
        let signing = ed25519_dalek::SigningKey::from_bytes(&seed);
        let sig_pk = ed25519_dalek::VerifyingKey::from(&signing).to_bytes();
        let expanded = sha2::Sha512::digest(&seed);
        let mut scalar = [0u8; 32];
        scalar.copy_from_slice(&expanded[..32]);
        // The RFC 8032 clamp — identical to the X25519 clamp.
        scalar[0] &= 248;
        scalar[31] &= 127;
        scalar[31] |= 64;
        let wrap_secret = XStaticSecret::from(scalar);
        let wrap_pk = XPublicKey::from(&wrap_secret).to_bytes();
        assert_ne!(sig_pk, wrap_pk, "the registry byte check is blind here");
        assert!(
            check_generated_pair(&sig_pk, &wrap_pk).is_err(),
            "F15: the self-check refuses"
        );
        // The independent path never trips it.
        let set = generate_key_set().expect("independent randomness");
        let public = set.public();
        let sig: [u8; 32] = b64::decode(&public.sig_pk)
            .expect("canonical")
            .as_slice()
            .try_into()
            .expect("32");
        let wrap: [u8; 32] = b64::decode(&public.wrap_pk)
            .expect("canonical")
            .as_slice()
            .try_into()
            .expect("32");
        assert!(check_generated_pair(&sig, &wrap).is_ok());
    }

    #[test]
    fn f6c_low_order_wrap_keys_refused_at_registration() {
        let good = generate_key_set().expect("generated");
        let public = good.public();
        assert!(validate_public_key_set(&public.sig_pk, &public.wrap_pk).is_ok());
        // The all-zero and order-1 points are refused.
        assert!(validate_public_key_set(&public.sig_pk, &b64::encode(&[0u8; 32])).is_err());
        assert!(validate_public_key_set(&public.sig_pk, &b64::encode(&[1u8; 32])).is_err());
        // sig_pk == wrap_pk byte-inequality is kept (free, necessary, no
        // longer sufficient).
        assert!(validate_public_key_set(&public.sig_pk, &public.sig_pk).is_err());
    }
}
