//! Authored product replies, separate from native ACP permission requests.
use crate::{canonical_uuid, HyperCliError, SessionMessage, SessionsClient};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ArtifactOption {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum ArtifactInteraction {
    Reply {
        options: Vec<ArtifactOption>,
    },
    MultiSelect {
        options: Vec<ArtifactOption>,
    },
    Text {
        label: String,
        #[serde(rename = "maxLength", skip_serializing_if = "Option::is_none")]
        max_length: Option<u16>,
        #[serde(skip_serializing_if = "Option::is_none")]
        placeholder: Option<String>,
    },
}

// ECMAScript trim includes BOM, but not NEXT LINE.
fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()))
}

fn positive(n: u64) -> bool {
    (1..(1 << 53)).contains(&n)
}

impl ArtifactInteraction {
    fn supported(&self) -> bool {
        match self {
            Self::Reply { options } | Self::MultiSelect { options } => {
                let mut ids = HashSet::new();
                (1..=8).contains(&options.len())
                    && options.iter().all(|o| {
                        !trim(&o.id).is_empty() && !trim(&o.label).is_empty() && ids.insert(&o.id)
                    })
            }
            Self::Text {
                label, max_length, ..
            } => !trim(label).is_empty() && (1..=240).contains(&max_length.unwrap_or(240)),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SessionArtifact {
    pub v: serde_json::Number,
    pub data: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interaction: Option<ArtifactInteraction>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReceipt {
    pub request_id: String,
    pub actor_id: String,
    pub resolved_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactDecision {
    Pending,
    Answered,
    Dismissed,
    Expired,
}

impl ArtifactReceipt {
    fn committed(&self, decision: &ArtifactDecision, fields: usize) -> bool {
        if trim(&self.request_id).is_empty()
            || self.request_id.chars().count() > 128
            || trim(&self.actor_id).is_empty()
            || trim(&self.resolved_at).is_empty()
        {
            return false;
        }
        // Count original fields too: serde maps explicit null and omission to None.
        match (
            decision,
            fields,
            &self.option_id,
            &self.option_ids,
            &self.text,
        ) {
            (ArtifactDecision::Dismissed, 3, None, None, None) => true,
            (ArtifactDecision::Answered, 4, Some(id), None, None) => !trim(id).is_empty(),
            (ArtifactDecision::Answered, 4, None, Some(ids), None) => {
                let mut seen = HashSet::new();
                (1..=8).contains(&ids.len())
                    && ids.iter().all(|id| !trim(id).is_empty() && seen.insert(id))
            }
            (ArtifactDecision::Answered, 4, None, None, Some(text)) => {
                (1..=240).contains(&text.chars().count()) && trim(text) == text
            }
            _ => false,
        }
    }
}

/// Durable product outcome in history. Expiry has no human receipt.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactResolutionEvent {
    pub session_id: String,
    pub artifact_id: String,
    pub rev: u64,
    pub decision: ArtifactDecision,
    #[serde(deserialize_with = "Option::deserialize")]
    pub receipt: Option<ArtifactReceipt>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRevision {
    pub session_id: String,
    pub artifact_id: String,
    pub rev: u64,
    pub uri: String,
    pub artifact: SessionArtifact,
    pub provenance: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision: Option<ArtifactDecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<ArtifactReceipt>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ArtifactRevision {
    fn parse(mut wire: Value, session_id: &str, evidence: bool) -> Result<Self, HyperCliError> {
        let invalid =
            || HyperCliError::InvalidResponse("Invalid or mismatched artifact revision".into());
        let raw = wire
            .get_mut("artifact")
            .and_then(Value::as_object_mut)
            .and_then(|a| a.remove("interaction"));
        let mut result: Self = serde_json::from_value(wire).map_err(|_| invalid())?;
        let version = result.artifact.v.as_f64().ok_or_else(invalid)?;
        if result.session_id != session_id
            || trim(session_id).is_empty()
            || trim(&result.artifact_id).is_empty()
            || version < 1.0
            || version.fract() != 0.0
            || !positive(result.rev)
        {
            return Err(invalid());
        }
        if let Some(raw) = raw {
            // Explicit null is not an omitted optional interaction field.
            if version == 1.0
                && !["maxLength", "placeholder"]
                    .iter()
                    .any(|k| raw.get(k).is_some_and(Value::is_null))
            {
                result.artifact.interaction = ArtifactInteraction::deserialize(&raw)
                    .ok()
                    .filter(ArtifactInteraction::supported);
            }
            if evidence && result.artifact.interaction.is_none() {
                result.artifact.extra.insert("interaction".into(), raw);
            }
        }
        if !evidence {
            if let (Some(ArtifactInteraction::MultiSelect { options }), Some(ids)) = (
                &result.artifact.interaction,
                result.receipt.as_mut().and_then(|r| r.option_ids.as_mut()),
            ) {
                let selected: HashSet<_> = ids.iter().collect();
                let ordered: Vec<_> = options
                    .iter()
                    .filter(|o| selected.contains(&o.id))
                    .map(|o| o.id.clone())
                    .collect();
                if ordered.len() == ids.len() {
                    *ids = ordered;
                }
            }
        }
        Ok(result)
    }
}

impl SessionMessage {
    /// Narrow a history or observer publication without modifying the original frame.
    pub fn artifact_revision(&self) -> Option<ArtifactRevision> {
        if self.acp.get("type")?.as_str()? != "artifact" {
            return None;
        }
        ArtifactRevision::parse(self.acp.get("revision")?.clone(), &self.session_id, false)
            .ok()
            .filter(|r| r.artifact.v.as_f64() == Some(1.0))
    }

    /// Resolution rows are distinct from publications and never update ACP state.
    pub fn artifact_resolution(&self) -> Option<ArtifactResolutionEvent> {
        if self.acp.get("type")? != "artifact_resolution" {
            return None;
        }
        let mut frame = self.acp.as_object()?.clone();
        frame.remove("type");
        let event: ArtifactResolutionEvent = serde_json::from_value(Value::Object(frame)).ok()?;
        if event.session_id != self.session_id
            || trim(&self.session_id).is_empty()
            || trim(&event.artifact_id).is_empty()
            || !positive(event.rev)
        {
            return None;
        }
        match &event.receipt {
            None if event.decision == ArtifactDecision::Expired
                && self.role == "assistant"
                && self.participant_kind.is_none()
                && self.participant_id.is_none() => {}
            Some(receipt)
                if self.role == "user"
                    && self.participant_kind.as_deref() == Some("user")
                    && self.participant_id.as_ref() == Some(&receipt.actor_id)
                    && receipt
                        .committed(&event.decision, self.acp["receipt"].as_object()?.len()) => {}
            _ => return None,
        }
        Some(event)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum ArtifactAnswer {
    Choose(String),
    MultiSelect(Vec<String>),
    Answer(String),
    Dismiss,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ArtifactResolutionRequest {
    pub rev: u64,
    pub request_id: String,
    pub answer: ArtifactAnswer,
}

impl ArtifactResolutionRequest {
    fn body(&self) -> Result<Value, HyperCliError> {
        let invalid = || HyperCliError::InvalidResponse("Invalid artifact resolution".into());
        if !positive(self.rev)
            || trim(&self.request_id).is_empty()
            || self.request_id.chars().count() > 128
        {
            return Err(invalid());
        }
        let mut body = match &self.answer {
            ArtifactAnswer::Choose(id) if !trim(id).is_empty() => {
                json!({"intent":"choose","optionId":id})
            }
            ArtifactAnswer::MultiSelect(ids) => {
                let mut seen = HashSet::new();
                if ids.is_empty() || ids.iter().any(|id| trim(id).is_empty() || !seen.insert(id)) {
                    return Err(invalid());
                }
                json!({"intent":"choose","optionIds":ids})
            }
            ArtifactAnswer::Answer(text) if (1..=240).contains(&trim(text).chars().count()) => {
                json!({"intent":"answer","text":trim(text)})
            }
            ArtifactAnswer::Dismiss => json!({"intent":"dismiss"}),
            _ => return Err(invalid()),
        };
        body["v"] = json!(1);
        body["rev"] = json!(self.rev);
        body["requestId"] = json!(self.request_id);
        Ok(body)
    }
}

impl SessionsClient<'_> {
    /// Read revision 1 by default, or the exact snapshot when `rev` is supplied.
    pub async fn artifact_revision(
        &self,
        session_id: &str,
        artifact_id: &str,
        rev: Option<u64>,
    ) -> Result<ArtifactRevision, HyperCliError> {
        let mut path = vec![session_id, "artifacts", artifact_id];
        let number;
        if let Some(rev) = rev {
            if !positive(rev) {
                return Err(HyperCliError::InvalidResponse(
                    "Invalid artifact revision".into(),
                ));
            }
            number = rev.to_string();
            path.extend(["revisions", number.as_str()]);
        }
        let wire = Self::read(self.request(Method::GET, &path)?).await?;
        let result = ArtifactRevision::parse(wire, session_id, false)?;
        if result.artifact_id != artifact_id || result.rev != rev.unwrap_or(1) {
            return Err(HyperCliError::InvalidResponse(
                "Artifact revision identity mismatch".into(),
            ));
        }
        Ok(result)
    }

    /// Resolve only an exact final-line permalink using the configured authenticated API.
    pub async fn read_artifact_reference(
        &self,
        session_id: &str,
        text: &str,
    ) -> Result<Option<ArtifactRevision>, HyperCliError> {
        let uri = text.rsplit('\n').next().unwrap_or_default();
        let Some(id) = self.artifact_reference_id(session_id, uri)? else {
            return Ok(None);
        };
        let path = [session_id, "artifacts", id, "revisions", "1"];
        let wire = Self::read(self.request(Method::GET, &path)?).await?;
        Ok(ArtifactRevision::parse(wire, session_id, false)
            .ok()
            .filter(|r| r.artifact_id == id && r.rev == 1 && r.uri == uri))
    }

    fn artifact_reference_id<'a>(
        &self,
        session_id: &str,
        uri: &'a str,
    ) -> Result<Option<&'a str>, HyperCliError> {
        let Some((_, id)) = uri
            .strip_suffix("/revisions/1")
            .and_then(|path| path.rsplit_once('/'))
        else {
            return Ok(None);
        };
        if !uri.starts_with("https://") || canonical_uuid(id).as_deref() != Some(id) {
            return Ok(None);
        }
        let path = [session_id, "artifacts", id, "revisions", "1"];
        Ok((self.session_url(&path)?.as_str() == uri).then_some(id))
    }

    /// Submit once. Preserve the request key and full body across uncertain retries.
    pub async fn resolve_artifact(
        &self,
        session_id: &str,
        artifact_id: &str,
        request: &ArtifactResolutionRequest,
    ) -> Result<ArtifactRevision, HyperCliError> {
        let post = self.request(
            Method::POST,
            &[session_id, "artifacts", artifact_id, "resolutions"],
        )?;
        let wire = Self::read(post.json(&request.body()?)).await?;
        let result = ArtifactRevision::parse(wire, session_id, true)?;
        if result.artifact_id != artifact_id || result.rev != request.rev {
            return Err(HyperCliError::InvalidResponse(
                "Artifact resolution identity mismatch".into(),
            ));
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ClientConfig, HyperCliClient};

    #[test]
    fn recognizes_only_the_authenticated_revision_path() {
        let f: Value =
            serde_json::from_str(include_str!("../tests/fixtures/session-artifacts.json")).unwrap();
        let base: url::Url = f["base"].as_str().unwrap().parse().unwrap();
        let api = HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: base.clone(),
                api_key: "fixture".into(),
                trace_file: None,
                timeout: None,
            },
            base,
        )
        .unwrap();
        let wire = &f["revision"];
        let uri = wire["uri"].as_str().unwrap();
        let sid = wire["sessionId"].as_str().unwrap();
        assert_eq!(
            api.sessions().artifact_reference_id(sid, uri).unwrap(),
            wire["artifactId"].as_str()
        );
        assert_eq!(
            api.sessions().artifact_reference_id("other", uri).unwrap(),
            None
        );
    }
}
