// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! The crate's error surface. One undifferentiated encoding error; an
//! explicit unsupported-version state (never a silent empty); the crypto
//! failures a receiver can surface.

/// Every failure the core surfaces.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The authorized current epoch changed during a Room operation.
    #[error("Private Room request refused: stale epoch; refresh room-list")]
    StaleRoomEpoch,
    /// Strict canonical base64url decode failed. Deliberately
    /// undifferentiated: callers learn nothing about which byte failed.
    #[error("malformed encoding")]
    Encoding,
    /// A record named an encryption version no decoder exists for. The
    /// version travels with the error so callers can surface the explicit
    /// unsupported state (pin: unknown `v` is never ignore-and-guess).
    #[error("unsupported encryption version {0}")]
    UnsupportedVersion(u32),
    /// A symmetric operation failed. Verification failures never leak
    /// which comparison failed.
    #[error("crypto operation failed")]
    Crypto,
    /// A replay-ordering rule fired: the record's `idx` is not strictly
    /// greater than the receiver's high-water mark for `(epoch, sender)`.
    #[error("record replayed or out of order")]
    Replay,
    /// A repeated `(epoch, sender, n)` arrived. Rejected outright, never
    /// rendered.
    #[error("duplicate record nonce")]
    DuplicateNonce,
    /// An old-epoch record arrived above the receiver's high-water mark.
    /// Surfaced as the explicit blocked state, never silently accepted
    /// (fixture F11's cross-epoch sub-case).
    #[error("record fenced behind a newer epoch")]
    Fenced,
    /// The per-`(epoch, sender)` record budget was exceeded. Hygiene
    /// rotation is the response, never a silent truncation.
    #[error("record budget exceeded; rotate the epoch")]
    Budget,
    /// The persisted-view fence fired: a served generation is lower than
    /// the highest generation the holder has persisted (pin N4).
    #[error("p0 generation regressed")]
    GenerationRegression,
    /// A pinned-view membership check failed: the stanza's signer is not
    /// in the recipient's pinned view.
    #[error("unrecognized wrap")]
    UnrecognizedWrap,
    /// A key-set registration was refused (small-order/invalid public key,
    /// or the birational self-check fired).
    #[error("refused key set")]
    RefusedKeySet,
    /// Custody discipline refused an operation (hostile file, bad
    /// permissions, unknown version constant).
    #[error("custody refused: {0}")]
    Custody(String),
    /// The operation is not valid for the arguments given.
    #[error("invalid arguments: {0}")]
    Invalid(String),
}

impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self {
        // Serialization failures are never distinct signals here.
        Error::Invalid("serialization".into())
    }
}

/// Shorthand result type.
pub type Result<T, E = Error> = std::result::Result<T, E>;
