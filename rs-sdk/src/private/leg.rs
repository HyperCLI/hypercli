// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! The five-field encrypted leg carried in message metadata.

use serde::{Deserialize, Serialize};

/// The `_meta` key the leg record rides under.
pub const LEG_META_KEY: &str = "com.hypercli/encrypted-leg";

/// The leg record. Wire field names are exactly the five ratified fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LegRecord {
    /// The encryption-version registry entry (`enc_v`); starts at 1 and
    /// increments. Selects the decoder class.
    pub v: u32,
    /// The session's key-bag epoch. Moves only on an explicit re-key by a
    /// remaining holder — reconnects, imports and replays never mint one.
    pub epoch: u32,
    /// The sender's canonical key-set kid (bytes, base64url).
    pub sender: String,
    /// The sender's stream position, scoped per `(epoch, sender)`.
    pub idx: u64,
    /// The record's 24-byte public random nonce (base64url).
    pub n: String,
}

impl LegRecord {
    /// The nonce bytes, strictly decoded.
    pub fn nonce(&self) -> crate::private::Result<[u8; 24]> {
        let raw = crate::private::b64::decode(&self.n)?;
        let mut nonce = [0u8; 24];
        let bytes: &[u8; 24] = raw
            .as_slice()
            .try_into()
            .map_err(|_| crate::private::Error::Invalid("nonce must decode to 24 bytes".into()))?;
        nonce.copy_from_slice(bytes);
        Ok(nonce)
    }

    /// The sender kid bytes, strictly decoded.
    pub fn sender_bytes(&self) -> crate::private::Result<Vec<u8>> {
        crate::private::b64::decode(&self.sender)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_exactly_the_five_fields() {
        let record = LegRecord {
            v: 1,
            epoch: 1,
            sender: "c2VuZGVy".into(),
            idx: 7,
            n: crate::private::b64::encode(&[7u8; 24]),
        };
        let value = serde_json::to_value(&record).expect("serializes");
        let object = value.as_object().expect("object");
        assert_eq!(object.len(), 5);
        for field in ["v", "epoch", "sender", "idx", "n"] {
            assert!(object.contains_key(field), "missing {field}");
        }
        let back: LegRecord = serde_json::from_value(value).expect("deserializes");
        assert_eq!(back, record);
    }

    #[test]
    fn rejects_a_sixth_field() {
        let text = r#"{"v":1,"epoch":1,"sender":"cA","idx":1,"n":"cA","extra":1}"#;
        let parsed: Result<LegRecord, _> = serde_json::from_str(text);
        // The wire set is closed: unknown fields are refused, never
        // silently carried.
        assert!(parsed.is_err());
    }
}
