// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Canonical authenticated data for records and session key wraps.

use crate::private::{leg::LegRecord, Error, Result};

/// The v2 record-AAD layout byte. A new visible identity field is a new
/// flag bit AND a layout-byte bump; the layout byte is a function of
/// `enc_v` (v2 → `0x03`).
pub const V2_LAYOUT_BYTE: u8 = 0x03;

/// The v2 domain-separation label, NUL-terminated.
pub const DOMAIN_LABEL: &[u8] = b"hypercli/enc/v2\0";

/// The wrap-AAD layout byte.
pub const WRAP_LAYOUT_BYTE: u8 = 0x01;

/// The keybag wrap `info`/label.
pub const KEYBAG_LABEL: &[u8] = b"hypercli/keybag/v1";

/// The record class: the direction/class discriminator. 1 = the
/// user-turn (session/prompt) carriage; 2 = the agent-update
/// (session/update) carriage — deltas and finals alike. It is never a
/// delta-vs-final flag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordClass {
    /// The `session/prompt` carriage.
    UserTurn,
    /// The `session/update` carriage (deltas and item finals).
    AgentUpdate,
}

impl RecordClass {
    /// The wire byte.
    pub fn as_byte(self) -> u8 {
        match self {
            RecordClass::UserTurn => 1,
            RecordClass::AgentUpdate => 2,
        }
    }
}

/// The visible identity half of one record (D3=A): a closed, versioned,
/// content-free set. A future field that carries user-influenced strings
/// must never enter this set without a ruling that it is content-free.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IdentityHalf {
    /// The `sessionUpdate` kind (bit 0).
    pub kind: Option<String>,
    /// The chunk `messageId` (bit 1).
    pub message_id: Option<String>,
    /// The `toolCallId` (bit 2).
    pub tool_call_id: Option<String>,
    /// The `compactionId` (bit 3).
    pub compaction_id: Option<String>,
    /// The top-level `agentId` (bit 4).
    pub agent_id: Option<String>,
}

impl IdentityHalf {
    /// Project only top-level string fields; missing and non-string values are absent.
    pub fn from_update(update: &serde_json::Value) -> Self {
        let field = |key: &str| {
            update
                .get(key)
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        };
        Self {
            kind: field("sessionUpdate"),
            message_id: field("messageId"),
            tool_call_id: field("toolCallId"),
            compaction_id: field("compactionId"),
            agent_id: field("agentId"),
        }
    }

    /// The `identity_flags` byte: set bits mirror exactly what the
    /// record's carriage makes visible.
    pub fn flags(&self) -> u8 {
        let mut flags = 0u8;
        if self.kind.is_some() {
            flags |= 1 << 0;
        }
        if self.message_id.is_some() {
            flags |= 1 << 1;
        }
        if self.tool_call_id.is_some() {
            flags |= 1 << 2;
        }
        if self.compaction_id.is_some() {
            flags |= 1 << 3;
        }
        if self.agent_id.is_some() {
            flags |= 1 << 4;
        }
        flags
    }

    fn flagged_ids(&self) -> Vec<&str> {
        // Ascending flag order: messageId, toolCallId, compactionId, agentId.
        let mut ids = Vec::new();
        if let Some(value) = &self.message_id {
            ids.push(value.as_str());
        }
        if let Some(value) = &self.tool_call_id {
            ids.push(value.as_str());
        }
        if let Some(value) = &self.compaction_id {
            ids.push(value.as_str());
        }
        if let Some(value) = &self.agent_id {
            ids.push(value.as_str());
        }
        ids
    }
}

/// The inputs the v1 AAD binds. `session_uuid` is the platform session id
/// (bag/storage identity); `wire_session_id` is the visible ACP
/// sessionId. Binding both kills the transplant question completely.
#[derive(Debug)]
pub struct AadInputs<'a> {
    /// The platform session UUID, 16 raw bytes.
    pub session_uuid: [u8; 16],
    /// The visible ACP session id on the wire.
    pub wire_session_id: &'a str,
    /// The leg record (epoch, sender kid, idx, nonce all bind).
    pub leg: &'a LegRecord,
    /// The record class byte.
    pub class: RecordClass,
    /// The visible identity half.
    pub identity: &'a IdentityHalf,
}

/// Build the v2 record AAD exactly per the pinned layout (the same
/// injective field order the v1 layout established, under the v2 layout
/// byte and domain label; the codec version binds).
pub fn record_aad_v2(inputs: &AadInputs<'_>, sender_kid_bytes: &[u8]) -> Result<Vec<u8>> {
    crate::private::bag::check_epoch(inputs.leg.epoch)?;
    let nonce = inputs.leg.nonce()?;
    let oversized = |_| Error::Invalid("Record identity field too long".into());
    let mut out = Vec::with_capacity(96);
    out.push(V2_LAYOUT_BYTE);
    out.extend_from_slice(DOMAIN_LABEL);
    out.extend_from_slice(&inputs.leg.v.to_be_bytes());
    out.extend_from_slice(&inputs.session_uuid);
    let wire = inputs.wire_session_id.as_bytes();
    out.extend_from_slice(&(u16::try_from(wire.len()).map_err(oversized)?).to_be_bytes());
    out.extend_from_slice(wire);
    out.extend_from_slice(&inputs.leg.epoch.to_be_bytes());
    out.push(u8::try_from(sender_kid_bytes.len()).map_err(oversized)?);
    out.extend_from_slice(sender_kid_bytes);
    out.extend_from_slice(&inputs.leg.idx.to_be_bytes());
    out.extend_from_slice(&nonce);
    out.push(inputs.class.as_byte());
    out.push(inputs.identity.flags());
    if let Some(kind) = &inputs.identity.kind {
        out.push(u8::try_from(kind.len()).map_err(oversized)?);
        out.extend_from_slice(kind.as_bytes());
    }
    for id in inputs.identity.flagged_ids() {
        out.extend_from_slice(&(u16::try_from(id.len()).map_err(oversized)?).to_be_bytes());
        out.extend_from_slice(id.as_bytes());
    }
    Ok(out)
}

/// The binary wrap AAD (the §2.3 rule 6 pin — never a bare string
/// concat): `0x01 ‖ "hypercli/keybag/v1" ‖ 0x00 ‖ session_uuid ‖
/// epoch_u32be ‖ recipient_kid_len(u8) ‖ recipient_kid`.
pub fn wrap_aad(session_uuid: &[u8; 16], epoch: u32, recipient_kid: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(24 + recipient_kid.len());
    out.push(WRAP_LAYOUT_BYTE);
    out.extend_from_slice(KEYBAG_LABEL);
    out.push(0);
    out.extend_from_slice(session_uuid);
    out.extend_from_slice(&epoch.to_be_bytes());
    out.push(recipient_kid.len() as u8);
    out.extend_from_slice(recipient_kid);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_identity_projects_only_visible_strings() {
        let update = serde_json::json!({
            "sessionUpdate": "agent_message_chunk", "messageId": "m", "toolCallId": "t",
            "compactionId": "c", "agentId": ""
        });
        let expected = IdentityHalf {
            kind: Some("agent_message_chunk".into()),
            message_id: Some("m".into()),
            tool_call_id: Some("t".into()),
            compaction_id: Some("c".into()),
            agent_id: Some(String::new()),
        };
        assert_eq!(IdentityHalf::from_update(&update), expected);
        let partial = serde_json::json!({
            "messageId": "m", "toolCallId": 7, "agentId": null, "content": {"compactionId": "c"}
        });
        let expected = IdentityHalf {
            message_id: Some("m".into()),
            ..IdentityHalf::default()
        };
        assert_eq!(IdentityHalf::from_update(&partial), expected);
    }

    fn leg() -> LegRecord {
        LegRecord {
            v: 2,
            epoch: 1,
            sender: crate::private::b64::encode(&[0xab; 32]),
            idx: 9,
            n: crate::private::b64::encode(&[0x11; 24]),
        }
    }

    #[test]
    fn bounded_record_fields() {
        let check = |sender: usize, wire: usize, kind: usize, id: usize| {
            let identity = IdentityHalf {
                kind: Some("é".repeat(kind)),
                message_id: Some("x".repeat(id)),
                ..Default::default()
            };
            let inputs = AadInputs {
                session_uuid: [0; 16],
                wire_session_id: &"x".repeat(wire),
                leg: &leg(),
                class: RecordClass::AgentUpdate,
                identity: &identity,
            };
            record_aad_v2(&inputs, &vec![0; sender]).is_ok()
        };
        assert!(check(255, 65535, 127, 65535));
        assert!(!check(256, 1, 1, 1));
        assert!(!check(1, 65536, 1, 1));
        assert!(!check(1, 1, 128, 1));
        assert!(!check(1, 1, 1, 65536));
    }

    #[test]
    fn binds_every_flagged_field_in_order() {
        let full = IdentityHalf {
            kind: Some("agent_message_chunk".into()),
            message_id: Some("msg-1".into()),
            tool_call_id: Some("tool-1".into()),
            compaction_id: Some("comp-1".into()),
            agent_id: Some("agent-1".into()),
        };
        let sender = vec![1u8; 8];
        let inputs = AadInputs {
            session_uuid: [2u8; 16],
            wire_session_id: "wire-session",
            leg: &leg(),
            class: RecordClass::AgentUpdate,
            identity: &full,
        };
        let aad = record_aad_v2(&inputs, &sender).unwrap();
        // The head is fully deterministic: layout, label, v, uuid, wire id,
        // epoch, sender, idx, nonce, class, flags.
        let mut expected = vec![V2_LAYOUT_BYTE];
        expected.extend_from_slice(DOMAIN_LABEL);
        expected.extend_from_slice(&2u32.to_be_bytes());
        expected.extend_from_slice(&[2u8; 16]);
        expected.extend_from_slice(&12u16.to_be_bytes());
        expected.extend_from_slice(b"wire-session");
        expected.extend_from_slice(&1u32.to_be_bytes());
        expected.push(8);
        expected.extend_from_slice(&sender);
        expected.extend_from_slice(&9u64.to_be_bytes());
        expected.extend_from_slice(&[0x11; 24]);
        expected.push(2);
        expected.push(0b0001_1111);
        assert_eq!(&aad[..expected.len()], &expected[..]);
        // Then kind and the ascending ids.
        let mut tail = Vec::new();
        tail.push(b"agent_message_chunk".len() as u8);
        tail.extend_from_slice(b"agent_message_chunk");
        for id in ["msg-1", "tool-1", "comp-1", "agent-1"] {
            tail.extend_from_slice(&(id.len() as u16).to_be_bytes());
            tail.extend_from_slice(id.as_bytes());
        }
        assert_eq!(&aad[expected.len()..], &tail[..]);
    }

    #[test]
    fn flags_mirror_the_visible_set_only() {
        let partial = IdentityHalf {
            kind: Some("agent_message_chunk".into()),
            ..Default::default()
        };
        assert_eq!(partial.flags(), 1);
        let none = IdentityHalf::default();
        assert_eq!(none.flags(), 0);
    }
}
