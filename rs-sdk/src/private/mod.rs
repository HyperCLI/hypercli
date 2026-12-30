// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Encrypted sessions, device custody and authenticated key management.
//! Keep custody files private and epoch secrets in memory. Live deltas are
//! unsigned. Verify durable user turns and item finals before displaying them.
//! Signed pairing evidence authenticates direct peers only; it does not
//! authorize automatically granting them access to a session.
pub mod aad;
pub mod attachment;
pub mod b64;
pub mod bag;
pub mod children;
pub mod custody;
pub mod error;
pub mod goal;
pub mod history;
pub mod hosted;
pub mod hpke;
pub mod keys;
pub mod leg;
pub mod ops;
pub mod receiver;
pub mod record;
pub mod registry;
pub mod rooms;
pub mod sas;
pub mod sender;
pub mod session;
pub mod sign;
pub mod view;

pub use aad::IdentityHalf;
pub use error::{Error, Result};
pub use leg::{LegRecord, LEG_META_KEY};
pub use record::{codec_for, versions, EpochKey, RecordCodec, SealedRecord, SessionSk};
pub use secrecy;
pub use view::PinnedView;

#[cfg(test)]
mod tests {
    use super::*;

    /// Only v2 is supported.
    #[test]
    fn the_decoder_registry_walks() {
        assert_eq!(versions(), &[2]);
        assert_eq!(codec_for(2).expect("v2").version(), 2);
        assert_eq!(codec_for(2).expect("v2").layout_byte(), aad::V2_LAYOUT_BYTE);
        assert!(matches!(codec_for(1), Err(Error::UnsupportedVersion(1))));
        assert!(matches!(codec_for(99), Err(Error::UnsupportedVersion(99))));
    }
}
