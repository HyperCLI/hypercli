//! Standalone product publications use the signed agent-final operation.
//! Publication IDs are not native message IDs.
use super::{
    b64,
    keys::KeySetPrivate,
    ops::{self, SessionContext},
    registry::Audit,
    EpochKey, Error, IdentityHalf, LegRecord, Result,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceLink {
    #[serde(rename = "type")]
    pub kind: String,
    pub uri: String,
    pub name: String,
    pub mime_type: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Content {
    pub id: String,
    pub native_session_id: String,
    pub file: ResourceLink,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Meta {
    #[serde(rename = "com.hypercli/encrypted-leg")]
    leg: LegRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Frame {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    session_id: String,
    native_session_id: String,
    agent_id: String,
    enc: String,
    #[serde(rename = "_meta")]
    meta: Meta,
}

fn invalid() -> Error {
    Error::Invalid("Invalid private attachment".into())
}

fn identity(context: &SessionContext, agent: &str) -> Result<IdentityHalf> {
    if Uuid::from_bytes(context.session_uuid).to_string() != context.wire_session_id
        || agent.is_empty()
        || agent.len() > u16::MAX as usize
    {
        return Err(invalid());
    }
    Ok(IdentityHalf {
        kind: Some("attachment".into()),
        agent_id: Some(agent.into()),
        ..Default::default()
    })
}

impl Content {
    fn validate(&self) -> Result<()> {
        let f = &self.file;
        let uri = url::Url::parse(&f.uri).map_err(|_| invalid())?;
        if self.id.is_empty()
            || self.id.len() > 128
            || self.native_session_id.is_empty()
            || f.kind != "resource_link"
            || f.name.is_empty()
            || f.name.chars().count() > 255
            || f.name.contains(['/', '\\', '\0'])
            || matches!(f.name.as_str(), "." | "..")
            || !f.uri.starts_with("file:///")
            || uri.host().is_some()
            || uri.query().is_some()
            || uri.fragment().is_some()
            || !uri.path().contains("/.outbox/")
            || !matches!(
                f.mime_type.as_str(),
                "application/octet-stream"
                    | "image/png"
                    | "image/jpeg"
                    | "image/gif"
                    | "image/webp"
                    | "application/zip"
                    | "application/pdf"
            )
            || f.size > crate::RUNNER_FILE_MAX_BYTES as u64
            || f.sha256.len() != 64
            || !f.sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(invalid());
        }
        Ok(())
    }
}

/// The caller reserves `idx` on the same stream used by deltas and item finals.
pub fn seal(
    key: &EpochKey,
    context: &SessionContext,
    signer: &KeySetPrivate,
    idx: u64,
    agent: &str,
    content: &Content,
) -> Result<ops::SealedPrompt> {
    content.validate()?;
    ops::encrypt_item_final(
        key,
        context,
        signer,
        idx,
        identity(context, agent)?,
        &serde_json::to_vec(content)?,
    )
}

/// Verify before returning any descriptor, including on the live product lane.
pub fn open(
    key: &EpochKey,
    context: &SessionContext,
    audit: &Audit,
    frame: &Value,
) -> Result<Value> {
    let frame: Frame = serde_json::from_value(frame.clone()).map_err(|_| invalid())?;
    let leg = &frame.meta.leg;
    if frame.kind != "attachment"
        || frame.session_id != context.wire_session_id
        || leg.v != 2
        || leg.epoch != context.epoch
        || leg.sender == "backend0"
    {
        return Err(invalid());
    }
    let (pk, signature) = audit.history_signer(&leg.sender, Some(&frame.agent_id))?;
    if !audit.key_sets.iter().any(|device| {
        device.public.sig_kid == leg.sender
            && matches!(device.kind.as_str(), "runner" | "app" | "agent")
    }) {
        return Err(Error::RefusedKeySet);
    }
    let bytes = ops::decrypt_item_final(
        key,
        context,
        leg,
        identity(context, &frame.agent_id)?,
        &b64::decode(&frame.enc)?,
        &pk,
    )?;
    let content: Content = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    content.validate()?;
    if content.id != frame.id || content.native_session_id != frame.native_session_id {
        return Err(invalid());
    }
    Ok(json!({"signature":signature,"content":content}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::private::{history::Reader, keys, LEG_META_KEY};

    #[test]
    fn signed_product_binding_and_replay() {
        let host = keys::generate_key_set().unwrap();
        let key = EpochKey::mint().unwrap();
        let id = Uuid::from_bytes([1; 16]).to_string();
        let context = SessionContext {
            session_uuid: [1; 16],
            wire_session_id: id.clone(),
            epoch: 2,
        };
        let mut device = json!({"generation_uid":id,"key_set_id":id,"kind":"runner",
            "runner_id":id,"p0":false,"p0_generation":1,"revoked_at":null});
        device.as_object_mut().unwrap().extend(
            serde_json::to_value(host.public())
                .unwrap()
                .as_object()
                .unwrap()
                .clone(),
        );
        let audit: Audit = serde_json::from_value(json!({"account":id,"key_sets":[device],
            "generations":[],"pairing_admissions":[]}))
        .unwrap();
        let body = json!({"id":"publication","nativeSessionId":"native","file":{
            "type":"resource_link","name":"a.pdf","mimeType":"application/pdf","size":1,
            "sha256":"a".repeat(64),"uri":"file:///workspace/.outbox/a.pdf"}});
        let sealed = seal(
            &key,
            &context,
            &host,
            5,
            "agent",
            &serde_json::from_value(body.clone()).unwrap(),
        )
        .unwrap();
        let frame = json!({"type":"attachment","sessionId":id,"agentId":"agent","id":"publication",
            "nativeSessionId":"native","enc":sealed.ciphertext,"_meta":{(LEG_META_KEY):sealed.leg}});
        for field in [
            "type",
            "id",
            "nativeSessionId",
            "agentId",
            "sessionId",
            "file",
            "messageId",
            "enc",
        ] {
            let mut bad = frame.clone();
            bad[field] = json!("changed");
            assert!(open(&key, &context, &audit, &bad).is_err());
        }
        let mut reader = Reader::new(&key, &context, &audit);
        assert!(reader.open(1, &body).unwrap().is_none());
        assert!(reader
            .open(2, &json!({"type":"attachment","file":body["file"]}))
            .is_err());
        assert_eq!(
            reader.open(2, &frame).unwrap().unwrap(),
            json!({"signature":"verified","content":body})
        );
        assert!(reader.open(3, &frame).is_err());
        let sealed = seal(
            &key,
            &context,
            &host,
            6,
            &id,
            &serde_json::from_value(body).unwrap(),
        )
        .unwrap();
        let frame = json!({"type":"attachment","sessionId":id,"agentId":id,"id":"publication",
            "nativeSessionId":"native","enc":sealed.ciphertext,"_meta":{(LEG_META_KEY):sealed.leg}});
        let mut audit = audit;
        audit.key_sets[0].kind = "agent".into();
        audit.key_sets[0].runner_id = Value::Null;
        audit.key_sets[0].agent_id = Some(id);
        audit.key_sets[0].revoked_at = json!("2026-01-01T00:00:00Z");
        assert_eq!(
            open(&key, &context, &audit, &frame).unwrap()["signature"],
            "verified-revoked"
        );
        audit.key_sets[0].agent_id = Some(Uuid::new_v4().to_string());
        assert!(open(&key, &context, &audit, &frame).is_err());
    }
}
