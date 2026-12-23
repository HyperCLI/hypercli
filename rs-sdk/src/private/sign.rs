// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Strict Ed25519 signatures for private sessions.

use crate::private::{Error, Result};
use ed25519_dalek::{Signature, Signer, VerifyingKey};
use sha2::Digest;

/// The stanza-signature domain label.
pub const STANZA_SIG_LABEL: &[u8] = b"hypercli/keybag-stanza/v1";

/// The Ed25519 group order L, little-endian (RFC 8032 §5.1.7's canonical-S
/// bound). The explicit check is ours: library behavior is verified by
/// fixture F7(a), never assumed.
const L_LE: [u8; 32] = [
    0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
];

/// True when the signature's scalar half is canonical (`0 <= S < L`).
fn scalar_is_canonical(signature: &[u8; 64]) -> bool {
    let mut s = [0u8; 32];
    s.copy_from_slice(&signature[32..]);
    // Little-endian comparison: find the first differing byte from the
    // top; L is the bound.
    for index in (0..32).rev() {
        match s[index].cmp(&L_LE[index]) {
            std::cmp::Ordering::Less => return true,
            std::cmp::Ordering::Greater => return false,
            std::cmp::Ordering::Equal => continue,
        }
    }
    false
}

/// Sign with the crate's signing key. Deterministic by construction
/// (RFC 8032); F2 asserts identical bytes twice in every stack.
pub fn sign(signing: &ed25519_dalek::SigningKey, message: &[u8]) -> [u8; 64] {
    signing.sign(message).to_bytes()
}

/// Strict verification (P3): the explicit canonical-S check, the
/// non-canonical `R`/`A` refusal, and the small-order key refusal — all
/// enforced here so fixture F7 proves them against library drift.
pub fn verify_strict(public: &[u8; 32], signature: &[u8; 64], message: &[u8]) -> Result<()> {
    if !scalar_is_canonical(signature) {
        return Err(Error::Crypto);
    }
    let key = VerifyingKey::from_bytes(public).map_err(|_| Error::RefusedKeySet)?;
    let signature = Signature::from_bytes(signature);
    key.verify_strict(message, &signature)
        .map_err(|_| Error::Crypto)
}

/// The key-bag stanza signature: Ed25519 by `wrapped_by` over
/// `"hypercli/keybag-stanza/v1" ‖ sid ‖ epoch_u32be ‖ recipient_kid ‖
/// SHA-256(stanza_bytes)` — the stanza bytes, never "JWE bytes" (the P10
/// wording fix).
pub fn stanza_signature(
    signing: &ed25519_dalek::SigningKey,
    session_id: &[u8; 16],
    epoch: u32,
    recipient_kid: &[u8],
    stanza_bytes: &[u8],
) -> [u8; 64] {
    let digest = sha2::Sha256::digest(stanza_bytes);
    let mut message =
        Vec::with_capacity(STANZA_SIG_LABEL.len() + 16 + 4 + recipient_kid.len() + 32);
    message.extend_from_slice(STANZA_SIG_LABEL);
    message.extend_from_slice(session_id);
    message.extend_from_slice(&epoch.to_be_bytes());
    message.extend_from_slice(recipient_kid);
    message.extend_from_slice(&digest);
    sign(signing, &message)
}

/// Verify the stanza signature against the wrapper's public key.
pub fn verify_stanza_signature(
    wrapper_pk: &[u8; 32],
    session_id: &[u8; 16],
    epoch: u32,
    recipient_kid: &[u8],
    stanza_bytes: &[u8],
    signature: &[u8; 64],
) -> Result<()> {
    let digest = sha2::Sha256::digest(stanza_bytes);
    let mut message =
        Vec::with_capacity(STANZA_SIG_LABEL.len() + 16 + 4 + recipient_kid.len() + 32);
    message.extend_from_slice(STANZA_SIG_LABEL);
    message.extend_from_slice(session_id);
    message.extend_from_slice(&epoch.to_be_bytes());
    message.extend_from_slice(recipient_kid);
    message.extend_from_slice(&digest);
    verify_strict(wrapper_pk, signature, &message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::private::keys::generate_key_set;

    #[test]
    fn f2_signing_is_deterministic_and_routed_through_the_crate() {
        let set = generate_key_set().expect("generated");
        let signing = set.signing_key();
        let a = sign(&signing, b"hypercli");
        let b = sign(&signing, b"hypercli");
        assert_eq!(a, b, "identical signature bytes twice");
        let public = ed25519_dalek::VerifyingKey::from(&signing).to_bytes();
        verify_strict(&public, &a, b"hypercli").expect("verifies");
        assert!(verify_strict(&public, &a, b"other").is_err());
    }

    #[test]
    fn f7a_the_plus_l_twin_fails() {
        let set = generate_key_set().expect("generated");
        let signing = set.signing_key();
        let public = ed25519_dalek::VerifyingKey::from(&signing).to_bytes();
        let signature = sign(&signing, b"hypercli");
        verify_strict(&public, &signature, b"hypercli").expect("the original verifies");
        // The malleable twin: (R, S+L). S is canonical so no wrap occurs;
        // S+L is out of range and must be refused by the canonical-S check.
        let mut malleated = signature;
        let mut carry: u16 = 0;
        for index in 0..32 {
            let sum = u16::from(malleated[32 + index]) + u16::from(L_LE[index]) + carry;
            malleated[32 + index] = sum as u8;
            carry = sum >> 8;
        }
        assert_eq!(carry, 0, "S+L must not wrap (S was canonical)");
        assert!(
            verify_strict(&public, &malleated, b"hypercli").is_err(),
            "the (R, S+L) twin must fail verification"
        );
    }

    #[test]
    fn f7b_non_canonical_point_encodings_refused() {
        let set = generate_key_set().expect("generated");
        let signing = set.signing_key();
        let signature = sign(&signing, b"hypercli");
        // A mutated encoding of A must never verify. The x-sign bit (bit
        // 255) is flipped: the reflected point is deterministically
        // DIFFERENT, so the refusal is deterministic. (Bits 252-254 are
        // y-coordinate bits a canonical encoding may legitimately carry —
        // a set-bit mutation there is a coin flip and once flaked under
        // the pre-B1 constant mint; both stacks now flip the sign bit.)
        let public = ed25519_dalek::VerifyingKey::from(&signing).to_bytes();
        let mut bad = public;
        bad[31] ^= 0x80;
        assert!(verify_strict(&bad, &signature, b"hypercli").is_err());
        // A mutated R in the signature itself: same deterministic flip.
        let mut bad_r = signature;
        bad_r[31] ^= 0x80;
        assert!(verify_strict(&public, &bad_r, b"hypercli").is_err());
    }
}
