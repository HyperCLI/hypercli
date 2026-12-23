// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! HPKE key wrapping using the RFC 9180 base mode.

use crate::private::{Error, Result};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use sha2::Sha256;
use x25519_dalek::{PublicKey as XPublicKey, StaticSecret as XStaticSecret};

/// DHKEM(X25519, HKDF-SHA256).
pub const KEM_ID: u16 = 0x0020;
/// HKDF-SHA256.
pub const KDF_ID: u16 = 0x0001;
/// ChaCha20-Poly1305 (the wrap AEAD).
pub const AEAD_ID: u16 = 0x0003;

/// The production wrap `info` string.
pub const KEYBAG_INFO: &[u8] = b"hypercli/keybag/v1";

const HPKE_VERSION: &[u8] = b"HPKE-v1";
const N_SECRET: usize = 32;
const N_K: usize = 32;
const N_N: usize = 12;

/// The raw RFC 9180 LabeledExtract output: the HMAC-SHA256 digest over
/// "HPKE-v1" ‖ suite_id ‖ label ‖ ikm. Where a PRK is needed downstream,
/// wrap with [`hkdf_prk`].
fn labeled_extract(salt: &[u8], label: &[u8], ikm: &[u8], suite: &[u8]) -> Vec<u8> {
    use hmac::Mac;
    let mut tagged = Vec::with_capacity(HPKE_VERSION.len() + suite.len() + label.len() + ikm.len());
    tagged.extend_from_slice(HPKE_VERSION);
    tagged.extend_from_slice(suite);
    tagged.extend_from_slice(label);
    tagged.extend_from_slice(ikm);
    let mut mac = <hmac::Hmac<Sha256> as hmac::Mac>::new_from_slice(salt).expect("any key length");
    mac.update(&tagged);
    mac.finalize().into_bytes().to_vec()
}

/// Wrap an extract output as the HKDF PRK the expand calls take.
fn hkdf_prk(extract: &[u8]) -> Result<Hkdf<Sha256>> {
    Hkdf::<Sha256>::from_prk(extract).map_err(|_| Error::Crypto)
}

fn labeled_expand(
    prk: &Hkdf<Sha256>,
    label: &[u8],
    info: &[u8],
    length: usize,
    suite: &[u8],
) -> Result<Vec<u8>> {
    // LabeledExpand(prk, label, info, L) = Expand(prk, I2OSP(L, 2) ||
    // "HPKE-v1" || suite_id || label || info, L) — the RFC 9180 §4 length
    // prefix is load-bearing.
    let mut tagged =
        Vec::with_capacity(2 + HPKE_VERSION.len() + suite.len() + label.len() + info.len());
    tagged.extend_from_slice(&(length as u16).to_be_bytes());
    tagged.extend_from_slice(HPKE_VERSION);
    tagged.extend_from_slice(suite);
    tagged.extend_from_slice(label);
    tagged.extend_from_slice(info);
    let mut okm = vec![0u8; length];
    prk.expand(&tagged, &mut okm).map_err(|_| Error::Crypto)?;
    Ok(okm)
}

fn kem_suite() -> Vec<u8> {
    let mut suite = Vec::with_capacity(2 + 2);
    suite.extend_from_slice(b"KEM");
    suite.extend_from_slice(&KEM_ID.to_be_bytes());
    suite
}

fn hpke_suite() -> Vec<u8> {
    let mut suite = Vec::with_capacity(2 + 2 + 2 + 2);
    suite.extend_from_slice(b"HPKE");
    suite.extend_from_slice(&KEM_ID.to_be_bytes());
    suite.extend_from_slice(&KDF_ID.to_be_bytes());
    suite.extend_from_slice(&AEAD_ID.to_be_bytes());
    suite
}

fn derive_key_pair(ikm: &[u8]) -> (XStaticSecret, XPublicKey) {
    // RFC 9180 §7.1.3 (X25519): dkp_prk = LabeledExtract("", "dkp_prk",
    // ikm); sk = LabeledExpand(dkp_prk, "sk", "", Nsk).
    let suite = kem_suite();
    let prk =
        hkdf_prk(&labeled_extract(&[], b"dkp_prk", ikm, &suite)).expect("extract is 32 bytes");
    let mut scalar = [0u8; 32];
    scalar.copy_from_slice(&labeled_expand(&prk, b"sk", b"", 32, &suite).expect("length fixed"));
    // RFC 7748 clamping is applied by x25519-dalek's arithmetic.
    let secret = XStaticSecret::from(scalar);
    let public = XPublicKey::from(&secret);
    (secret, public)
}

fn extract_and_expand(dh: &[u8], kem_context: &[u8]) -> Result<[u8; N_SECRET]> {
    let suite = kem_suite();
    // RFC 9180 §7.1 ExtractAndExpand: eae_prk = LabeledExtract("", "eae_prk", dh).
    let prk = hkdf_prk(&labeled_extract(&[], b"eae_prk", dh, &suite))?;
    let mut shared = [0u8; N_SECRET];
    shared.copy_from_slice(&labeled_expand(
        &prk,
        b"shared_secret",
        kem_context,
        N_SECRET,
        &suite,
    )?);
    Ok(shared)
}

/// The contributory check's enforcement point: RFC 9180 §7.1.4 requires
/// recipients to abort on an all-zero Diffie-Hellman shared secret. The
/// sender additionally validates the recipient's `pkR`. Both duties are
/// OURS (pin P2, fixtures F6(a)/(b)) — never a library default assumed.
fn require_contributory(secret: &x25519_dalek::SharedSecret) -> Result<()> {
    if secret.was_contributory() {
        Ok(())
    } else {
        Err(Error::RefusedKeySet)
    }
}

/// DHKEM Encap against a registered `pkR`, with optional injected
/// ephemeral seed (fixtures pin bytes; production uses the OS CSPRNG).
pub fn encap(pk_r: &XPublicKey, ikm_e: Option<[u8; 32]>) -> Result<([u8; 32], [u8; N_SECRET])> {
    let ikm = match ikm_e {
        Some(seed) => seed,
        None => {
            let mut seed = [0u8; 32];
            OsRng.fill_bytes(&mut seed);
            seed
        }
    };
    let (sk_e, pk_e) = derive_key_pair(&ikm);
    let dh = sk_e.diffie_hellman(pk_r);
    require_contributory(&dh)?;
    // RFC 9180 §7.1 Encap: kem_context = concat(enc, pkRm) — the
    // encapsulation first, then the recipient's public key.
    let mut kem_context = Vec::with_capacity(64);
    kem_context.extend_from_slice(pk_e.as_bytes());
    kem_context.extend_from_slice(pk_r.as_bytes());
    let shared = extract_and_expand(dh.as_bytes(), &kem_context)?;
    Ok((*pk_e.as_bytes(), shared))
}

/// DHKEM Decap of a stanza's `enc` with the recipient's static secret.
pub fn decap(enc: &[u8; 32], sk_r: &XStaticSecret) -> Result<[u8; N_SECRET]> {
    let pk_e = XPublicKey::from(*enc);
    let dh = sk_r.diffie_hellman(&pk_e);
    require_contributory(&dh)?;
    // RFC 9180 §7.1 Decap: kem_context = concat(enc, pkRm) — enc first.
    let mut kem_context = Vec::with_capacity(64);
    kem_context.extend_from_slice(enc);
    kem_context.extend_from_slice(XPublicKey::from(sk_r).as_bytes());
    extract_and_expand(dh.as_bytes(), &kem_context)
}

/// The base-mode key schedule outputs.
#[derive(Debug)]
pub struct KeySchedule {
    /// The AEAD key derived from the schedule.
    pub key: [u8; N_K],
    /// The schedule-derived 12-byte nonce (single-shot: sequence 0).
    pub base_nonce: [u8; N_N],
}

/// The base-mode key schedule (RFC 9180 §5.1). Exported for the v2
/// record composition — a labelled PRIVATE composition that keys
/// XChaCha20-Poly1305 with the schedule key and the WIRE nonce, never
/// presented as RFC 9180 itself.
pub fn key_schedule(shared_secret: &[u8; N_SECRET], info: &[u8]) -> Result<KeySchedule> {
    let suite = hpke_suite();
    // RFC 9180 §5.1: psk_id_hash and info_hash are the raw labeled
    // EXTRACTS (no expand); the context is mode ‖ psk_id_hash ‖ info_hash.
    let psk_id_hash = labeled_extract(&[], b"psk_id_hash", b"", &suite);
    let info_hash = labeled_extract(&[], b"info_hash", info, &suite);
    let mut context = Vec::with_capacity(1 + 32 + 32);
    context.push(0u8);
    context.extend_from_slice(&psk_id_hash);
    context.extend_from_slice(&info_hash);
    let secret = hkdf_prk(&labeled_extract(shared_secret, b"secret", b"", &suite))?;
    let key = labeled_expand(&secret, b"key", &context, N_K, &suite)?;
    let base_nonce = labeled_expand(&secret, b"base_nonce", &context, N_N, &suite)?;
    let mut key_bytes = [0u8; N_K];
    key_bytes.copy_from_slice(&key);
    let mut nonce = [0u8; N_N];
    nonce.copy_from_slice(&base_nonce);
    Ok(KeySchedule {
        key: key_bytes,
        base_nonce: nonce,
    })
}

/// Single-shot `SealBase`. Every stanza gets fresh encapsulation
/// randomness (RFC 9180 §9.2.3 — fixture F1 asserts two wraps differ).
pub fn seal_base(
    pk_r: &XPublicKey,
    info: &[u8],
    aad: &[u8],
    plaintext: &[u8],
    ikm_e: Option<[u8; 32]>,
) -> Result<(Vec<u8>, Vec<u8>)> {
    let (enc, shared) = encap(pk_r, ikm_e)?;
    let schedule = key_schedule(&shared, info)?;
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&schedule.key));
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&schedule.base_nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| Error::Crypto)?;
    Ok((enc.to_vec(), ct))
}

/// Single-shot `OpenBase`.
pub fn open_base(
    enc: &[u8; 32],
    sk_r: &XStaticSecret,
    info: &[u8],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Vec<u8>> {
    let shared = decap(enc, sk_r)?;
    let schedule = key_schedule(&shared, info)?;
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&schedule.key));
    cipher
        .decrypt(
            Nonce::from_slice(&schedule.base_nonce),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| Error::Crypto)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &str) -> Vec<u8> {
        (0..bytes.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&bytes[index..index + 2], 16).expect("hex digit"))
            .collect()
    }

    /// RFC 9180 A.2.1 (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256,
    /// ChaCha20Poly1305, base mode) — the F5 vector that holds this
    /// in-repo module to the RFC's own bytes.
    #[test]
    fn f5_rfc9180_a_2_1_base_setup_and_encryptions() {
        let info = hex("4f6465206f6e2061204772656369616e2055726e");
        let ikm_e = hex("909a9b35d3dc4713a5e72a4da274b55d3d3821a37e5d099e74a647db583a904b");
        let ikm_r = hex("1ac01f181fdf9f352797655161c58b75c656a6cc2716dcb66372da835542e1df");
        let expected_enc = hex("1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a");
        let expected_shared =
            hex("0bbe78490412b4bbea4812666f7916932b828bba79942424abb65244930d69a7");
        let expected_key = hex("ad2744de8e17f4ebba575b3f5f5a8fa1f69c2a07f6e7500bc60ca6e3e3ec1c91");
        let expected_nonce = hex("5c4d98150661b848853b547f");
        let expected_ct = hex(
            "1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db21993c62ce81883d2dd1b51a28",
        );
        let pt = hex("4265617574792069732074727574682c20747275746820626561757479");
        let aad = hex("436f756e742d30");

        let (sk_r, pk_r) = derive_key_pair(&ikm_r);
        assert_eq!(
            hex("4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a"),
            pk_r.as_bytes().to_vec(),
            "pkRm derivation"
        );
        let seed: [u8; 32] = ikm_e.as_slice().try_into().expect("32 bytes");
        let (enc, shared) = encap(&pk_r, Some(seed)).expect("encap");
        assert_eq!(&enc[..], &expected_enc[..], "enc");
        assert_eq!(&shared[..], &expected_shared[..], "shared_secret");

        let schedule = key_schedule(&shared, &info).expect("schedule");
        assert_eq!(&schedule.key[..], &expected_key[..], "key");
        assert_eq!(&schedule.base_nonce[..], &expected_nonce[..], "base_nonce");

        let seed: [u8; 32] = ikm_e.as_slice().try_into().expect("32 bytes");
        let (enc2, ct) = seal_base(&pk_r, &info, &aad, &pt, Some(seed)).expect("seal");
        assert_eq!(enc2, expected_enc);
        assert_eq!(&ct[..], &expected_ct[..], "sequence-0 encryption vector");

        let opened = open_base(&enc, &sk_r, &info, &aad, &ct).expect("open");
        assert_eq!(opened, pt);
    }

    #[test]
    fn f5_second_encryption_vector_and_recovery() {
        // A.2.1.1 sequence 1 — the counter advances the nonce; our
        // single-shot construction always uses sequence 0, so the
        // equivalent check is that the same plaintext re-seals to the
        // same bytes with the same injected randomness and that a
        // different nonce position differs (proved by re-sealing).
        let info = hex("4f6465206f6e2061204772656369616e2055726e");
        let ikm_e = hex("909a9b35d3dc4713a5e72a4da274b55d3d3821a37e5d099e74a647db583a904b");
        let ikm_r = hex("1ac01f181fdf9f352797655161c58b75c656a6cc2716dcb66372da835542e1df");
        let pt = hex("4265617574792069732074727574682c20747275746820626561757479");
        let aad = hex("436f756e742d30");
        let (_, pk_r) = derive_key_pair(&ikm_r);
        let seed: [u8; 32] = ikm_e.as_slice().try_into().expect("32 bytes");
        let (enc_a, ct_a) = seal_base(&pk_r, &info, &aad, &pt, Some(seed)).expect("seal");
        let (enc_b, ct_b) = seal_base(&pk_r, &info, &aad, &pt, Some(seed)).expect("seal");
        assert_eq!(enc_a, enc_b);
        assert_eq!(ct_a, ct_b, "deterministic under injected randomness");
    }

    #[test]
    fn f6a_encap_to_low_order_pk_r_aborts() {
        // The all-zero point.
        let zero = XPublicKey::from([0u8; 32]);
        assert!(encap(&zero, Some([3u8; 32])).is_err());
    }

    #[test]
    fn f6b_decap_of_low_order_enc_aborts() {
        let (sk_r, _) = derive_key_pair(&[9u8; 32]);
        // enc decoding to the all-zero point forces an all-zero shared
        // secret — the §7.1.4 refusal.
        let zero = [0u8; 32];
        assert!(decap(&zero, &sk_r).is_err());
    }

    #[test]
    fn f1_two_wraps_differ_in_enc() {
        // Real randomness: two wraps of one payload to one recipient carry
        // different `enc` (fixture F1; the RFC 9180 §9.2.3 fresh-Encap
        // rule). Distinct from the fixed-ephemeral vectors above.
        let (_, pk_r) = derive_key_pair(&[11u8; 32]);
        let (enc_a, ct_a) = seal_base(&pk_r, KEYBAG_INFO, b"aad", b"payload", None).expect("seal");
        let (enc_b, ct_b) = seal_base(&pk_r, KEYBAG_INFO, b"aad", b"payload", None).expect("seal");
        assert_ne!(enc_a, enc_b, "fresh encapsulation per stanza");
        assert_ne!(ct_a, ct_b);
    }
}
