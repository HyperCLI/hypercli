use super::{CreateDeploymentRequest, HyperCliClient, ManagedRuntime, Url};
use crate::{AcpClient, AcpError};
use secrecy::ExposeSecret;

/// A runner snapshot is itself the history boundary. Check the wire fields
/// before serde defaults can turn a partial frame into an empty success.
pub(super) fn log_snapshot(
    frame: serde_json::Value,
    id: &str,
    options: &crate::DeploymentLogsReadOptions,
) -> Result<crate::AgentCapturedLogsSnapshot, crate::HyperCliError> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let invalid = || crate::HyperCliError::InvalidResponse("invalid runner log snapshot".into());
    if frame["agent_id"] != id || frame["transport"] != "runner" {
        return Err(crate::HyperCliError::InvalidResponse(
            "wrong runner log target".into(),
        ));
    }
    if frame.get("logs").is_none() || frame.get("unavailable").is_none() {
        return Err(invalid());
    }
    let rows = frame["captures"].as_array().ok_or_else(invalid)?;
    for row in rows {
        if [
            "file_generation",
            "content_base64",
            "truncated",
            "unavailable",
        ]
        .iter()
        .any(|key| row.get(*key).is_none())
        {
            return Err(invalid());
        }
    }
    let snapshot: crate::AgentCapturedLogsSnapshot =
        serde_json::from_value(frame).map_err(|_| invalid())?;
    let mut sources = std::collections::BTreeSet::new();
    let mut available = false;
    for row in &snapshot.captures {
        if row.assignment_id.trim().is_empty()
            || row.generation != options.generation.as_deref().unwrap_or("current")
            || !matches!(row.source.as_str(), "stdout" | "stderr")
            || !sources.insert(row.source.as_str())
            || row.file_generation.as_deref() == Some("")
        {
            return Err(invalid());
        }
        match (&row.content_base64, &row.unavailable) {
            (Some(content), None) => {
                if content.len() > 87384
                    || STANDARD.decode(content).map_err(|_| invalid())?.len()
                        > options.max_bytes.unwrap_or(65536) as usize
                {
                    return Err(invalid());
                }
                available = true;
            }
            (None, Some(reason)) if !reason.is_empty() => {}
            _ => return Err(invalid()),
        }
    }
    // Transport-wide failures (for example an offline runner) have no rows.
    if !sources.is_empty() {
        let complete = match options.source.as_deref().unwrap_or("both") {
            "both" => sources.len() == 2,
            source => sources.len() == 1 && sources.contains(source),
        };
        if !complete {
            return Err(invalid());
        }
    }
    if snapshot.logs.is_some() != available
        || snapshot.unavailable.is_some() == available
        || snapshot.unavailable.as_deref() == Some("")
    {
        return Err(invalid());
    }
    Ok(snapshot)
}

impl CreateDeploymentRequest {
    /// Apply the managed defaults once, at creation. START must use the
    /// persisted command unchanged, including runner process argv.
    pub fn managed(runtime: ManagedRuntime, process: bool) -> Self {
        use ManagedRuntime::*;
        let mut req = Self::new(runtime);
        if process {
            req.executor = Some("process".into());
        }
        let argv: &[&str] = match runtime {
            Generic => return req,
            Openclaw | OpenclawAcp => &["openclaw", "acp"],
            HermesAgent | HermesAcp => &["hermes-acp"],
            Opencode => &["opencode", "acp"],
            Goose => &["goose", "acp"],
            ClaudeCode => &["claude"],
            Codex => &["codex"],
            KimiCode => &["kimi", "acp"],
            Pi => &["pi-acp"],
            BuzzAgent => &["buzz-agent"],
        };
        let hermes = matches!(runtime, HermesAgent | HermesAcp);
        let owner = if hermes { 10000 } else { 1000 };
        req.sync_uid = Some(owner);
        req.sync_gid = Some(owner);
        req.sync_root = Some(if hermes { "/home/hermes" } else { "/home/node" }.into());
        let image = match runtime {
            Openclaw | OpenclawAcp => {
                req.env.insert("OPENCLAW_CRON_ENABLED".into(), "1".into());
                req.env
                    .insert("OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN".into(), "*".into());
                req.sync_exclude = Some(
                    crate::openclaw::OPENCLAW_SYNC_EXCLUDE
                        .map(String::from)
                        .to_vec(),
                );
                Some(crate::openclaw::OPENCLAW_IMAGE)
            }
            HermesAgent | HermesAcp => {
                req.env.insert("HERMES_CRON_ENABLED".into(), "1".into());
                Some("ghcr.io/hypercli/hypercli-hermes:prod")
            }
            _ => {
                req.sync_include = runtime
                    .default_sync_include()
                    .map(|paths| paths.iter().map(|s| s.to_string()).collect());
                if !process {
                    req.command = vec!["/usr/local/bin/hyper-acp".into()];
                }
                runtime.default_buzz_image()
            }
        };
        if process {
            req.command = vec!["hyper-acp".into(), "--agent-command".into(), argv[0].into()];
            for arg in &argv[1..] {
                req.command.extend(["--agent-arg".into(), arg.to_string()]);
            }
        } else {
            req.image = image.map(String::from);
        }
        req
    }
}

impl HyperCliClient {
    /// Fetch messages and their high-water mark from the same response.
    /// The catalog record may be older than a reconnected message stream.
    pub async fn deployment_session_messages(
        &self,
        session_id: &str,
        options: &crate::SessionMessagesOptions,
    ) -> Result<(crate::SessionMessagePage, Option<u64>), crate::HyperCliError> {
        let request = self
            .sessions()
            .request(reqwest::Method::GET, &[session_id, "messages"])?
            .query(options);
        let mut value: serde_json::Value = crate::SessionsClient::read(request).await?;
        let invalid =
            || crate::HyperCliError::InvalidResponse("invalid session message page".into());
        let head = value
            .get("head_seq")
            .or_else(|| value.get("headSeq"))
            .filter(|v| !v.is_null())
            .map(|v| v.as_u64().ok_or_else(invalid))
            .transpose()?;
        for item in value
            .get_mut("items")
            .and_then(serde_json::Value::as_array_mut)
            .ok_or_else(invalid)?
        {
            if let Some(seq) = item["seq"].as_str() {
                if !seq.bytes().all(|c| c.is_ascii_digit()) {
                    return Err(invalid());
                }
                item["seq"] = serde_json::Value::from(seq.parse::<u64>().map_err(|_| invalid())?);
            }
        }
        let page: crate::SessionMessagePage =
            serde_json::from_value(value).map_err(|_| invalid())?;
        if (page.page.has_more && page.page.next_cursor.as_deref().is_none_or(str::is_empty))
            || page.page.items.iter().any(|row| {
                row.session_id != session_id
                    || !(1..=9_007_199_254_740_991).contains(&row.seq)
                    || !matches!(row.role.as_str(), "user" | "assistant" | "tool")
                    || !row.acp.is_object()
            })
        {
            return Err(invalid());
        }
        Ok((page, head))
    }

    /// Start with the persisted launch configuration. Dropping this future
    /// stops waiting locally; callers must check state before retrying.
    pub async fn start_stored_deployment(
        &self,
        id: &str,
    ) -> Result<crate::Deployment, crate::HyperCliError> {
        self.async_post_json(&format!("deployments/{id}/start"))
            .await
    }

    /// Attach to the selected deployment using the configured product proxy.
    pub async fn connect_deployment_acp(&self, id: &str) -> Result<AcpClient, AcpError> {
        self.connect_deployment_acp_with_source(id, None).await
    }

    /// Product provenance on the gateway connection, outside native ACP.
    pub async fn connect_deployment_acp_with_source(
        &self,
        id: &str,
        source: Option<&str>,
    ) -> Result<AcpClient, AcpError> {
        let base = crate::config::default_hyper_acp_ws_url(self.api_base.as_str())
            .map_err(|_| AcpError::Retryable("invalid agents API base".into()))?;
        let mut url = Url::parse(&format!("{}/acp", base.trim_end_matches('/')))
            .map_err(|_| AcpError::Retryable("invalid ACP proxy URL".into()))?;
        url.query_pairs_mut().append_pair("agent_id", id);
        if let Some(source) = source {
            url.query_pairs_mut().append_pair("source", source);
        }
        self.connect_acp(url.as_str(), self.api_key.expose_secret(), id)
            .await
    }
}
