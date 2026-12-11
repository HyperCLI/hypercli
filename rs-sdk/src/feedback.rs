//! In-app bug reports (`POST {agents}/feedback`): one multipart body with the
//! report text plus screenshot or screen-recording attachments. The backend
//! attributes the report to the authenticated identity and stores attachments
//! in the dedicated reports bucket.

use secrecy::ExposeSecret;
use serde::Deserialize;

use crate::{HyperCliClient, HyperCliError};

/// One report attachment: raw bytes plus the filename (its extension picks
/// the stored object's content type).
pub struct BugReportAttachment<'a> {
    pub filename: String,
    pub content: &'a [u8],
    /// `image/png`-style content type; omitted sends the part unnamed.
    pub content_type: Option<String>,
}

/// A bug-report submission.
pub struct BugReportSubmission<'a> {
    /// Report body; required, 16384 characters max.
    pub text: &'a str,
    /// Screenshots or recordings; at most five, 25 MiB each, 100 MiB total.
    pub attachments: &'a [BugReportAttachment<'a>],
    /// Client version, recorded with the report.
    pub app_version: Option<&'a str>,
    /// Active agent the report is about; best-effort materialized server-side.
    pub agent_id: Option<&'a str>,
    /// Active session the report is about; best-effort materialized server-side.
    pub session_id: Option<&'a str>,
}

/// Backend receipt for a submitted report.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct BugReportReceipt {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub attachment_count: u64,
    #[serde(default)]
    pub status: String,
}

const MAX_BUG_REPORT_ATTACHMENTS: usize = 5;

impl HyperCliClient {
    /// Submit an in-app bug report with up to five attachments. The backend
    /// records the report with the authenticated identity; the receipt
    /// carries the report id, the stored attachment count, and the status.
    pub fn submit_bug_report(
        &self,
        submission: &BugReportSubmission<'_>,
    ) -> Result<BugReportReceipt, HyperCliError> {
        if submission.text.trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "bug report text is required".into(),
            ));
        }
        if submission.attachments.len() > MAX_BUG_REPORT_ATTACHMENTS {
            return Err(HyperCliError::InvalidResponse(format!(
                "bug reports accept at most {MAX_BUG_REPORT_ATTACHMENTS} attachments"
            )));
        }
        let mut form = reqwest::blocking::multipart::Form::new()
            .text("text", submission.text.to_owned());
        if let Some(app_version) = submission.app_version {
            form = form.text("app_version", app_version.to_owned());
        }
        if let Some(agent_id) = submission.agent_id {
            form = form.text("agent_id", agent_id.to_owned());
        }
        if let Some(session_id) = submission.session_id {
            form = form.text("session_id", session_id.to_owned());
        }
        for attachment in submission.attachments {
            let mut part = reqwest::blocking::multipart::Part::bytes(
                Vec::from(attachment.content),
            )
            .file_name(attachment.filename.clone());
            if let Some(content_type) = &attachment.content_type {
                part = part.mime_str(content_type).map_err(|_| {
                    HyperCliError::InvalidResponse("invalid attachment content type".into())
                })?;
            }
            form = form.part("attachments", part);
        }
        let url = self.endpoint("feedback");
        self.send_json(
            "submit_bug_report",
            "POST",
            &url,
            None,
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret())
                .multipart(form),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClientConfig;
    use mockito::Server;
    use secrecy::SecretString;
    use serde_json::json;
    use url::Url;

    #[test]
    fn bug_reports_send_multipart_fields_and_attachments() {
        let mut server = Server::new();
        let receipt = json!({
            "id": "report-1", "attachment_count": 2, "status": "stored",
        });
        let mock = server
            .mock("POST", "/agents/feedback")
            .match_header("authorization", "Bearer test-key")
            .match_body(mockito::Matcher::AnyOf(vec![
                // Multipart bodies are typed only through their parts: one
                // stable part of the contract is the report text field.
                mockito::Matcher::Regex("name=\"text\"".into()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(receipt.to_string())
            .expect(1)
            .create();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-key"),
            trace_file: None,
            timeout: None,
        })
        .unwrap();
        let result = client
            .submit_bug_report(&BugReportSubmission {
                text: "The logs pane renders empty",
                attachments: &[
                    BugReportAttachment {
                        filename: "pane.png".into(),
                        content: b"not-really-png".as_slice(),
                        content_type: Some("image/png".into()),
                    },
                    BugReportAttachment {
                        filename: "clip.mov".into(),
                        content: b"clip".as_slice(),
                        content_type: Some("video/quicktime".into()),
                    },
                ],
                app_version: Some("1.2.3"),
                agent_id: Some("agent-1"),
                session_id: Some("session-1"),
            })
            .unwrap();
        assert_eq!(result.id, "report-1");
        assert_eq!(result.attachment_count, 2);
        mock.assert();
    }

    #[test]
    fn bug_reports_reject_blank_text_and_too_many_attachments() {
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse("https://unused.example/agents").unwrap(),
            api_key: SecretString::from("test-key"),
            trace_file: None,
            timeout: None,
        })
        .unwrap();
        assert!(client
            .submit_bug_report(&BugReportSubmission {
                text: "   ",
                attachments: &[],
                app_version: None,
                agent_id: None,
                session_id: None,
            })
            .is_err());
        let attachments: Vec<BugReportAttachment<'_>> = (0..6)
            .map(|index| BugReportAttachment {
                filename: format!("shot-{index}.png"),
                content: b"x".as_slice(),
                content_type: None,
            })
            .collect();
        assert!(client
            .submit_bug_report(&BugReportSubmission {
                text: "something broke",
                attachments: attachments.as_slice(),
                app_version: None,
                agent_id: None,
                session_id: None,
            })
            .is_err());
    }
}
