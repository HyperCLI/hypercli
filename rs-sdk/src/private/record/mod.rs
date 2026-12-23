// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! The version→decoder registry: one codec class per encryption version,
//! a plain walkable registry — `v` selects the decoder class and an
//! unknown `v` surfaces the explicit unsupported state.
//!
//! The current codec is v2 (the per-(session,epoch) keypair record
//! codec). Legacy v1 records return `UnsupportedVersion`.

pub mod v2;

use crate::private::aad::{AadInputs, IdentityHalf, RecordClass};
use crate::private::{Error, Result};
use secrecy::{ExposeSecret, SecretBox};

/// A sealed record: the record body (the v2 body carries the 32-byte
/// encapsulation prefix inside it, and a 64-byte Ed25519 signature for
/// signed records) and the public leg record that marks it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealedRecord {
    /// The record body: `enc(32) ‖ ct` (unsigned) or `enc(32) ‖ ct ‖
    /// sig(64)` (signed), the ct carrying its 16-byte tag.
    pub ciphertext: Vec<u8>,
    /// The leg record (the closed five-field correlation record).
    pub leg: crate::private::leg::LegRecord,
}

/// One opened record: the plaintext and the signature state. `signed`
/// is the honest surface — an unsigned record (a delta, the Backend's
/// reserved stream) opens with `false` and the caller surfaces it as
/// unsigned, never as verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenedRecord {
    /// The recovered plaintext.
    pub plaintext: Vec<u8>,
    /// True exactly when the record carried a signature that verified
    /// against the caller-resolved sender key.
    pub signed: bool,
}

/// The deterministic randomness a fixture injects to pin bytes: the
/// wire nonce and the HPKE ephemeral seed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SealSeed {
    /// The 24-byte wire nonce (the AEAD nonce — load-bearing).
    pub nonce: [u8; 24],
    /// The 32-byte DHKEM ephemeral seed.
    pub ikm_e: [u8; 32],
}

/// The signature decision for one seal: unsigned records (deltas, the
/// Backend's reserved stream) or per-final Ed25519 signatures by the
/// sender's key-set signing half (user turns and item finals).
#[derive(Debug, Clone, Copy)]
pub enum RecordSignature<'a> {
    /// An unsigned record — surfaced as unsigned at open.
    Unsigned,
    /// Signed by this key-set's Ed25519 half; the leg `sender` must name
    /// the same set's kid.
    Signed(&'a ed25519_dalek::SigningKey),
}

/// The flat seal inputs: everything the AAD binds except the nonce and
/// the encapsulation, which the codec generates before building the AAD
/// (the returned leg record carries the nonce).
#[derive(Debug)]
pub struct SealInputs<'a> {
    /// The platform session UUID, 16 raw bytes.
    pub session_uuid: [u8; 16],
    /// The visible ACP session id on the wire.
    pub wire_session_id: &'a str,
    /// The session's key-bag epoch.
    pub epoch: u32,
    /// The sender's key-set kid (base64url).
    pub sender_kid: &'a str,
    /// The sender's stream position.
    pub idx: u64,
    /// The record class.
    pub class: RecordClass,
    /// The visible identity half.
    pub identity: &'a IdentityHalf,
    /// The signature decision.
    pub signature: RecordSignature<'a>,
    /// Fixture randomness (production passes `None`: the OS CSPRNG).
    pub seed: Option<SealSeed>,
}

/// One decoder class per encryption version. The class owns its record
/// construction AND its AAD layout (the layout byte is a function of
/// the version: v2 → `0x03`).
pub trait RecordCodec: Send + Sync {
    /// The registry key this class decodes.
    fn version(&self) -> u32;
    /// The layout byte this class's AAD carries.
    fn layout_byte(&self) -> u8;
    /// Seal one record under the epoch key. The nonce and the
    /// encapsulation are generated (or injected for fixtures) before the
    /// AAD is built; the returned leg record carries the nonce.
    fn seal(
        &self,
        epoch_key: &EpochKey,
        inputs: &SealInputs<'_>,
        plaintext: &[u8],
    ) -> Result<SealedRecord>;
    /// Open one record. `signer_pk` is the caller-resolved sender
    /// verification key (the audit view maps the leg `sender` kid to the
    /// registered `sig_pk`):
    ///
    /// * `Some(pk)` — the record is expected SIGNED: the body must carry
    ///   a 64-byte signature, it must verify against `pk`, and the
    ///   result carries `signed: true`. A record without the signature
    ///   tail, or with a failing one, refuses — never a silent
    ///   downgrade to unsigned.
    /// * `None` — the record is expected UNSIGNED: the whole post-`enc`
    ///   body is the AEAD ciphertext and the result carries `signed:
    ///   false` (surfaced as unsigned). A signed record parsed here
    ///   fails its tag and refuses.
    fn open(
        &self,
        epoch_key: &EpochKey,
        inputs: &AadInputs<'_>,
        ciphertext: &[u8],
        signer_pk: Option<&[u8; 32]>,
    ) -> Result<OpenedRecord>;
}

/// The registry. Walkable, ordered, closed: the current codec is v2 and
/// the v1 decoder is gone.
pub fn codec_for(version: u32) -> Result<&'static dyn RecordCodec> {
    match version {
        2 => Ok(&v2::V2),
        _ => Err(Error::UnsupportedVersion(version)),
    }
}

/// Every registered version, ascending — the walkable registry surface
/// the tests and the spec text reference.
pub fn versions() -> &'static [u32] {
    &[2]
}

/// The per-(session,epoch) X25519 session key: the secret that replaces
/// the DEK as the content-encryption root. Never persisted; stanza
/// holders recover it by opening their own stanza.
pub type SessionSk = SecretBox<[u8; 32]>;

/// The per-(session,epoch) X25519 keypair — the content-encryption
/// root. The public half seals (anyone the Backend serves the pk to may
/// seal: sealing is not access); the private half opens (the stanza
/// holders only). The `Public` lane is the Backend's write-only shape:
/// it seals and can never open.
pub enum EpochKey {
    /// The full keypair (a stanza holder): seal with the pk, open with
    /// the sk.
    Pair {
        /// The X25519 private half (zeroizing).
        sk: SessionSk,
        /// The X25519 public half (derived from the sk).
        pk: [u8; 32],
    },
    /// The public half alone (the Backend's write-only lane).
    Public {
        /// The X25519 public half.
        pk: [u8; 32],
    },
}

impl EpochKey {
    /// Mint a fresh keypair from the OS CSPRNG (RNG failure aborts, no
    /// fallback).
    pub fn mint() -> Result<Self> {
        let mut material = [0u8; 32];
        rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, &mut material);
        Ok(Self::from_sk(material))
    }

    /// Build the pair from raw private material (the unwrap path; the pk
    /// is derived, never independent).
    pub fn from_sk(material: [u8; 32]) -> Self {
        let sk: SessionSk = SecretBox::new(Box::new(material));
        Self::Pair {
            sk,
            pk: epoch_pk_of(&material),
        }
    }

    /// The write-only lane: the public half alone.
    pub fn public_only(pk: [u8; 32]) -> Self {
        Self::Public { pk }
    }

    /// The private half, when this holder has one.
    pub fn sk(&self) -> Option<&SessionSk> {
        match self {
            Self::Pair { sk, .. } => Some(sk),
            Self::Public { .. } => None,
        }
    }

    /// The public half (both lanes carry it).
    pub fn pk(&self) -> [u8; 32] {
        match self {
            Self::Pair { pk, .. } => *pk,
            Self::Public { pk } => *pk,
        }
    }

    /// The pk↔sk confirmation check at bag open (the v2 shape of the
    /// key-confirmation duty): the private half must derive exactly this
    /// epoch's served/uploaded public key — a mismatched pair refuses
    /// loudly, never a silent wrong-key unlock.
    pub fn confirm(&self, expected_pk: &[u8; 32]) -> Result<()> {
        match self {
            Self::Pair { sk, .. } => crate::private::bag::confirm_epoch_key(sk, expected_pk),
            Self::Public { pk } => {
                if pk == expected_pk {
                    Ok(())
                } else {
                    Err(Error::Invalid(
                        "the epoch public key does not confirm".into(),
                    ))
                }
            }
        }
    }
}

/// Derive the epoch public key from private material (RFC 7748
/// clamping is applied by x25519-dalek's arithmetic).
pub fn epoch_pk_of(sk: &[u8; 32]) -> [u8; 32] {
    *x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(*sk)).as_bytes()
}

impl Clone for EpochKey {
    fn clone(&self) -> Self {
        match self {
            Self::Pair { sk, pk } => Self::Pair {
                // The scalar re-boxes through the exposed bytes
                // (zeroize on drop covers both lives — the KeySetPrivate
                // precedent).
                sk: SecretBox::new(Box::new(*sk.expose_secret())),
                pk: *pk,
            },
            Self::Public { pk } => Self::Public { pk: *pk },
        }
    }
}

impl std::fmt::Debug for EpochKey {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("EpochKey").finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::private::Error;

    #[test]
    fn the_registry_serves_exactly_the_v2_codec() {
        let codec = codec_for(2).expect("v2 must be the current codec");
        assert_eq!(codec.version(), 2);
    }

    #[test]
    fn the_v1_decoder_is_dropped_not_retained() {
        // A v:1 record must hit
        // the explicit UnsupportedVersion refusal — never a decode.
        assert!(matches!(codec_for(1), Err(Error::UnsupportedVersion(1))));
    }

    #[test]
    fn versions_walks_exactly_v2() {
        assert_eq!(versions(), &[2]);
    }

    #[test]
    fn the_epoch_keypair_mints_derives_and_confirms() {
        let key = EpochKey::mint().expect("mint a per-(session,epoch) keypair");
        let sk = key.sk().expect("a minted keypair holds its private half");
        let pk = key.pk();
        // The pk is the X25519 public of the sk: derived, never independent.
        assert_eq!(EpochKey::from_sk(*sk.expose_secret()).pk(), pk);
        // The pk↔sk check (confirm_newest's v2 shape): a mismatch refuses loudly.
        key.confirm(&pk).expect("the derived pk confirms");
        let mut wrong = pk;
        wrong[0] ^= 1;
        assert!(
            key.confirm(&wrong).is_err(),
            "a foreign pk must refuse loudly"
        );
        // The write-only lane: the public half alone seals, never opens.
        let public_only = EpochKey::public_only(pk);
        assert!(public_only.sk().is_none(), "the backend lane is write-only");
    }
}
