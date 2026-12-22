//! Authenticated skill catalog (`{agents}/skills`): the product surface that
//! publishes pinned skill documents and their artifact digests, independent
//! of an agent's native skill registry.

use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, io::Read};

use crate::{HyperCliClient, HyperCliError};

// Same per-artifact bound as the catalog assembler and Backend SkillArtifact.
const MAX_ARTIFACT_BYTES: u64 = 1024 * 1024;

fn default_skill_version() -> u32 {
    1
}

/// One catalog skill entry.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct CatalogSkill {
    pub name: String,
    pub description: String,
    pub commands: Vec<String>,
    /// Authored catalog revision; a legacy catalog without one reads as 1.
    #[serde(default = "default_skill_version")]
    pub version: u32,
    /// Whether the skill runs at first-run bootstrap; a legacy catalog reads as false.
    #[serde(default)]
    pub firstrun: bool,
    /// Unique safe skill names related to this skill; a legacy catalog reads as empty.
    #[serde(default)]
    pub related_skills: Vec<String>,
    /// The one persona this skill belongs to; absent on general skills.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub firstrun_path: Option<String>,
    /// SHA-256 of the served Markdown bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// Length of the served Markdown in bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
}

impl Default for CatalogSkill {
    fn default() -> Self {
        Self {
            name: String::new(),
            description: String::new(),
            commands: Vec::new(),
            version: default_skill_version(),
            firstrun: false,
            related_skills: Vec::new(),
            persona: None,
            tools: None,
            firstrun_path: None,
            sha256: None,
            bytes: None,
        }
    }
}

/// One declared artifact: its rel-path, digest, and size.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct CatalogSkillArtifact {
    pub name: String,
    pub sha256: String,
    pub bytes: u64,
}

/// A full skill document, with its declared artifact manifest.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct CatalogSkillDocument {
    pub name: String,
    pub description: String,
    pub commands: Vec<String>,
    /// Authored catalog revision; a legacy catalog without one reads as 1.
    #[serde(default = "default_skill_version")]
    pub version: u32,
    /// Whether the skill runs at first-run bootstrap; a legacy catalog reads as false.
    #[serde(default)]
    pub firstrun: bool,
    /// Unique safe skill names related to this skill; a legacy catalog reads as empty.
    #[serde(default)]
    pub related_skills: Vec<String>,
    /// The one persona this skill belongs to; absent on general skills.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub firstrun_path: Option<String>,
    /// SHA-256 of the served Markdown bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// Length of the served Markdown in bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    pub markdown: String,
    /// Declared artifacts with name (= rel-path), sha256 and size.
    #[serde(default)]
    pub artifacts: Vec<CatalogSkillArtifact>,
}

impl Default for CatalogSkillDocument {
    fn default() -> Self {
        Self {
            name: String::new(),
            description: String::new(),
            commands: Vec::new(),
            version: default_skill_version(),
            firstrun: false,
            related_skills: Vec::new(),
            persona: None,
            tools: None,
            firstrun_path: None,
            sha256: None,
            bytes: None,
            markdown: String::new(),
            artifacts: Vec::new(),
        }
    }
}

/// Raw artifact body with the transport's optional digest cross-check.
#[derive(Clone, Debug, PartialEq)]
pub struct CatalogArtifactBody {
    /// Bytes exactly as served; a BOM or CRLF endings are preserved so the
    /// document's sha256/bytes metadata stays verifiable over them.
    pub bytes: Vec<u8>,
    /// Digest repeated in the response headers, when the backend sent one.
    pub sha256: Option<String>,
}

/// A skill name: one safe token.
fn valid_skill_name(name: &str) -> bool {
    let mut characters = name.chars();
    matches!(characters.next(), Some(first) if first.is_ascii_alphanumeric())
        && name.chars().count() <= 64
        && name.chars().skip(1).all(|character| {
            character.is_ascii_alphanumeric() || character == '_' || character == '-'
        })
}

/// An artifact rel-path: `/`-separated segments of dot-joined safe names; a
/// path matching this shape can never spell a traversal.
fn valid_artifact_path(path: &str) -> bool {
    path.split('/')
        .all(|segment| segment.split('.').all(valid_skill_name))
}

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn marker(value: &str) -> bool {
    value.len() <= 256
        && value.split('/').all(|part| {
            !matches!(part, "" | "." | "..")
                && part.len() <= 128
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        })
}

fn unique_names(values: &[String]) -> bool {
    let mut seen = HashSet::new();
    values
        .iter()
        .all(|name| valid_skill_name(name) && seen.insert(name))
}

fn invalid_catalog() -> HyperCliError {
    HyperCliError::InvalidResponse("invalid skills catalog".into())
}

impl CatalogSkill {
    /// Validate metadata from either the authenticated catalog or its packaged projection.
    pub fn validate(&self) -> Result<(), HyperCliError> {
        if !valid_skill_name(&self.name)
            || self.description.is_empty()
            || self.version == 0
            || !unique_names(&self.related_skills)
            || self.related_skills.contains(&self.name)
            || self
                .persona
                .as_deref()
                .is_some_and(|s| crate::personas::assert_persona_id(s).is_err())
            || self
                .tools
                .as_ref()
                .is_some_and(|names| !unique_names(names))
            || self.firstrun_path.as_deref().is_some_and(|s| !marker(s))
            || self.sha256.as_deref().is_some_and(|s| !digest(s))
        {
            return Err(invalid_catalog());
        }
        Ok(())
    }
}

impl CatalogSkillDocument {
    /// Validate the metadata and the complete artifact manifest.
    pub fn validate(&self) -> Result<(), HyperCliError> {
        let metadata = CatalogSkill {
            name: self.name.clone(),
            description: self.description.clone(),
            commands: self.commands.clone(),
            version: self.version,
            firstrun: self.firstrun,
            related_skills: self.related_skills.clone(),
            persona: self.persona.clone(),
            tools: self.tools.clone(),
            firstrun_path: self.firstrun_path.clone(),
            sha256: self.sha256.clone(),
            bytes: self.bytes,
        };
        metadata.validate()?;
        let mut paths = HashSet::new();
        if self.markdown.is_empty()
            || self.artifacts.iter().any(|a| {
                a.bytes > MAX_ARTIFACT_BYTES
                    || !valid_artifact_path(&a.name)
                    || !paths.insert(&a.name)
                    || !digest(&a.sha256)
            })
        {
            return Err(invalid_catalog());
        }
        Ok(())
    }
}

/// Blocking skill-catalog reader on the agents base.
pub struct SkillCatalogClient<'a> {
    pub(crate) client: &'a HyperCliClient,
}

impl HyperCliClient {
    /// The authenticated skill catalog; independent of an agent's native
    /// skill registry.
    pub fn skills_catalog(&self) -> SkillCatalogClient<'_> {
        SkillCatalogClient { client: self }
    }
}

impl SkillCatalogClient<'_> {
    /// List the catalog (`GET /skills`). Without a persona, only general
    /// skills are listed; with one, its skills are included as well.
    pub fn list(&self) -> Result<CatalogSkillList, HyperCliError> {
        self.list_for_persona(None)
    }

    /// List the catalog scoped to one exact persona ID (`GET /skills?persona=<id>`).
    pub fn list_for_persona(
        &self,
        persona: Option<&str>,
    ) -> Result<CatalogSkillList, HyperCliError> {
        let persona = match persona {
            Some(value) => Some(
                crate::personas::assert_persona_id(value)
                    .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?,
            ),
            None => None,
        };
        let url = self.client.endpoint("skills");
        let mut builder = self
            .client
            .http
            .get(&url)
            .bearer_auth(self.client.api_key.expose_secret());
        if let Some(value) = persona {
            builder = builder.query(&[("persona", value)]);
        }
        self.client.send_json_checked(
            "skills_catalog.list",
            "GET",
            &url,
            None,
            builder,
            |list: CatalogSkillList| {
                let mut seen = HashSet::new();
                for skill in &list.skills {
                    skill.validate()?;
                    if !seen.insert(skill.name.to_ascii_lowercase())
                        || skill
                            .persona
                            .as_deref()
                            .is_some_and(|id| Some(id) != persona)
                    {
                        return Err(invalid_catalog());
                    }
                }
                Ok(list)
            },
        )
    }

    /// Read one skill document (`GET /skills/{name}`).
    pub fn get(&self, name: &str) -> Result<CatalogSkillDocument, HyperCliError> {
        if !valid_skill_name(name) {
            return Err(HyperCliError::InvalidResponse("Invalid skill name".into()));
        }
        let url = self.client.endpoint(&format!("skills/{name}"));
        self.client.send_json_checked(
            "skills_catalog.get",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
            |doc: CatalogSkillDocument| {
                doc.validate()?;
                Ok(doc)
            },
        )
    }

    /// Fetch one declared artifact's raw body
    /// (`GET /skills/{name}/artifacts/{path}`). The bytes come back exactly
    /// as served; the digest metadata that makes them verifiable travels in
    /// the skill document. The backend may repeat its digest in the
    /// response headers for a cheap transport cross-check.
    pub fn artifact(
        &self,
        name: &str,
        artifact: &str,
    ) -> Result<CatalogArtifactBody, HyperCliError> {
        if !valid_skill_name(name) {
            return Err(HyperCliError::InvalidResponse("Invalid skill name".into()));
        }
        if !valid_artifact_path(artifact) {
            return Err(HyperCliError::InvalidResponse(
                "Invalid artifact path".into(),
            ));
        }
        let url = self
            .client
            .endpoint(&format!("skills/{name}/artifacts/{artifact}"));
        let response = self
            .client
            .http
            .get(&url)
            .bearer_auth(self.client.api_key.expose_secret())
            .send()
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        if !response.status().is_success() {
            return Err(HyperCliError::Status(response.status()));
        }
        let mut headers = response
            .headers()
            .get_all("x-skills-artifact-sha256")
            .iter();
        let sha256 = headers
            .next()
            .map(|value| {
                value
                    .to_str()
                    .ok()
                    .filter(|s| digest(s))
                    .map(str::to_owned)
                    .ok_or_else(invalid_catalog)
            })
            .transpose()?;
        if headers.next().is_some() {
            return Err(invalid_catalog());
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_ARTIFACT_BYTES)
        {
            return Err(invalid_catalog());
        }
        let mut bytes = Vec::new();
        response
            .take(MAX_ARTIFACT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| HyperCliError::Transport("artifact transfer failed".into()))?;
        if bytes.len() as u64 > MAX_ARTIFACT_BYTES {
            return Err(invalid_catalog());
        }
        Ok(CatalogArtifactBody { bytes, sha256 })
    }
}

/// The catalog listing.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct CatalogSkillList {
    pub skills: Vec<CatalogSkill>,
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
    fn artifact_limit_applies_to_manifest_and_fixed_or_chunked_responses() {
        let mut server = Server::new();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-key"),
            trace_file: None,
            timeout: None,
        })
        .unwrap();
        for size in [MAX_ARTIFACT_BYTES, MAX_ARTIFACT_BYTES + 1] {
            let doc: CatalogSkillDocument = serde_json::from_value(json!({
                "name":"demo","description":"A","commands":[],"markdown":"body",
                "artifacts":[{"name":"x","bytes":size,"sha256":"a".repeat(64)}]
            }))
            .unwrap();
            assert_eq!(doc.validate().is_ok(), size == MAX_ARTIFACT_BYTES);
            for chunked in [false, true] {
                let path = format!("data-{size}-{chunked}");
                let mock = server.mock(
                    "GET",
                    format!("/agents/skills/demo/artifacts/{path}").as_str(),
                );
                let bytes = vec![0x42; size as usize];
                let body = if chunked {
                    mock.with_chunked_body(move |writer| writer.write_all(&bytes))
                } else {
                    mock.with_body(bytes)
                }
                .create();
                let result = client.skills_catalog().artifact("demo", &path);
                if size == MAX_ARTIFACT_BYTES {
                    assert_eq!(result.unwrap().bytes.len(), size as usize);
                } else {
                    assert!(matches!(result, Err(HyperCliError::InvalidResponse(_))));
                }
                body.assert();
            }
        }
    }

    #[test]
    fn malformed_catalog_fields_fail_before_delivery() {
        let valid = json!({"name":"alpha","commands":[],"description":"A","markdown":"body"});
        for (field, value) in [
            ("name", json!("bad/name")),
            ("version", json!(0)),
            ("description", json!("")),
            ("markdown", json!("")),
            ("related_skills", json!(["alpha"])),
            ("related_skills", json!(["beta", "beta"])),
            ("persona", json!("Writer")),
            ("tools", json!(["read", "read"])),
            ("tools", json!(["https://example.invalid/?sig=SENTINEL"])),
            ("firstrun_path", json!("../bad")),
            ("firstrun_path", json!("a".repeat(129))),
            ("sha256", json!("F".repeat(64))),
            (
                "artifacts",
                json!([{"name":"bad..path","sha256":"a".repeat(64),"bytes":0}]),
            ),
            ("artifacts", json!([{"name":"x","sha256":"bad","bytes":0}])),
            (
                "artifacts",
                json!([{"name":"x","sha256":"a".repeat(64),"bytes":0},
                                 {"name":"x","sha256":"a".repeat(64),"bytes":0}]),
            ),
        ] {
            let mut row = valid.clone();
            row[field] = value;
            let document: CatalogSkillDocument = serde_json::from_value(row).unwrap();
            assert!(document.validate().is_err(), "{field}");
        }
        assert!(serde_json::from_value::<CatalogSkillList>(json!({})).is_err());
        assert!(serde_json::from_value::<CatalogSkillDocument>(json!({})).is_err());
        assert!(serde_json::from_value::<CatalogSkillArtifact>(
            json!({"name":"x","sha256":"a".repeat(64)})
        )
        .is_err());
    }

    #[test]
    fn wire_rejects_bad_metadata_and_repeated_digest_headers() {
        let mut server = Server::new();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-key"),
            trace_file: None,
            timeout: None,
        })
        .unwrap();
        let list = server
            .mock("GET", "/agents/skills")
            .with_body(
                r#"{"skills":[{"name":"alpha","description":"A","commands":[],"version":0}]}"#,
            )
            .create();
        let doc = server.mock("GET", "/agents/skills/alpha")
            .with_body(r#"{"name":"alpha","description":"A","commands":[],"markdown":"body","firstrun_path":"../SENTINEL"}"#).create();
        let artifact = server
            .mock("GET", "/agents/skills/alpha/artifacts/file")
            .with_header("x-skills-artifact-sha256", &"a".repeat(64))
            .with_header("x-skills-artifact-sha256", &"b".repeat(64))
            .create();
        let catalog = client.skills_catalog();
        assert!(catalog.list().is_err());
        assert!(!catalog
            .get("alpha")
            .unwrap_err()
            .to_string()
            .contains("SENTINEL"));
        assert!(catalog.artifact("alpha", "file").is_err());
        list.assert();
        doc.assert();
        artifact.assert();
    }

    #[test]
    fn listing_round_trips_optional_skill_metadata() {
        let input = json!({"skills": [{
            "name": "sample", "description": "Sample", "commands": [],
            "version": 1, "firstrun": false, "related_skills": [],
            "tools": ["lookup"], "firstrun_path": "sample/SKILL.md",
            "sha256": "a".repeat(64), "bytes": 42
        }]});
        let list: CatalogSkillList = serde_json::from_value(input.clone()).unwrap();
        assert_eq!(serde_json::to_value(list).unwrap(), input);
    }

    #[test]
    fn document_metadata_round_trips_separately_from_artifacts() {
        let input = json!({
            "name": "sample", "description": "Sample", "commands": [],
            "version": 1, "firstrun": false, "related_skills": [],
            "tools": [], "firstrun_path": "sample/SKILL.md", "markdown": "",
            "sha256": "a".repeat(64), "bytes": 0,
            "artifacts": [{"name": "data", "sha256": "b".repeat(64), "bytes": 17}]
        });
        let doc: CatalogSkillDocument = serde_json::from_value(input.clone()).unwrap();
        assert_eq!(serde_json::to_value(doc).unwrap(), input);
    }

    #[test]
    fn catalog_list_get_and_artifact_read_their_contract() {
        let mut server = Server::new();
        let listing = server
            .mock("GET", "/agents/skills")
            .match_header("authorization", "Bearer test-key")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"skills": [
                    {"name": "release-notes", "description": "Draft notes",
                     "commands": ["notes draft"]},
                ]})
                .to_string(),
            )
            .expect(1)
            .create();
        let document = server
            .mock("GET", "/agents/skills/release-notes")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "name": "release-notes", "description": "Draft notes",
                    "commands": ["notes draft"], "markdown": "# Release notes",
                    "artifacts": [{"name": "prompt.md", "sha256": "cafe".repeat(16), "bytes": 17}],
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let artifact = server
            .mock("GET", "/agents/skills/release-notes/artifacts/prompt.md")
            .match_header("authorization", "Bearer test-key")
            .with_status(200)
            .with_header("content-type", "application/octet-stream")
            .with_header("x-skills-artifact-sha256", &"cafe".repeat(16))
            .with_body("# Release notes")
            .expect(1)
            .create();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-key"),
            trace_file: None,
            timeout: None,
        })
        .unwrap();
        let catalog = client.skills_catalog();
        let list = catalog.list().unwrap();
        assert_eq!(list.skills.len(), 1);
        assert_eq!(list.skills[0].commands, vec!["notes draft".to_owned()]);
        assert_eq!(list.skills[0].version, 1);
        assert!(!list.skills[0].firstrun);
        assert!(list.skills[0].related_skills.is_empty());
        assert_eq!(list.skills[0].persona, None);
        let read = catalog.get("release-notes").unwrap();
        assert_eq!(read.markdown, "# Release notes");
        assert_eq!(read.version, 1);
        assert!(!read.firstrun);
        assert!(read.related_skills.is_empty());
        assert_eq!(read.persona, None);
        assert_eq!(read.artifacts.len(), 1);
        assert_eq!(read.artifacts[0].bytes, 17);
        for record in [json!(list.skills[0]), json!(read)] {
            for key in ["tools", "firstrun_path", "sha256", "bytes"] {
                assert!(record.get(key).is_none(), "legacy record emitted {key}");
            }
        }
        let body = catalog.artifact("release-notes", "prompt.md").unwrap();
        assert_eq!(body.bytes, b"# Release notes");
        assert_eq!(body.sha256, Some("cafe".repeat(16)));
        listing.assert();
        document.assert();
        artifact.assert();
    }

    #[test]
    fn catalog_list_for_persona_validates_id_and_preserves_metadata() {
        let mut server = Server::new();
        let scoped = server
            .mock("GET", "/agents/skills")
            .match_query(mockito::Matcher::UrlEncoded(
                "persona".into(),
                "atlas".into(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"skills": [
                    {
                        "name": "atlas-ops",
                        "description": "Atlas ops",
                        "commands": ["hyper agents ls"],
                        "version": 2,
                        "firstrun": true,
                        "related_skills": ["hypercli"],
                        "persona": "atlas",
                    },
                ]})
                .to_string(),
            )
            .expect(1)
            .create();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-key"),
            trace_file: None,
            timeout: None,
        })
        .unwrap();
        let catalog = client.skills_catalog();
        assert!(catalog.list_for_persona(Some("Atlas")).is_err());
        let list = catalog.list_for_persona(Some("atlas")).unwrap();
        assert_eq!(list.skills.len(), 1);
        assert_eq!(list.skills[0].version, 2);
        assert!(list.skills[0].firstrun);
        assert_eq!(list.skills[0].related_skills, vec!["hypercli".to_owned()]);
        assert_eq!(list.skills[0].persona.as_deref(), Some("atlas"));
        scoped.assert();
    }

    #[test]
    fn catalog_names_and_artifact_paths_are_surfaces_not_traversals() {
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse("https://unused.example/agents").unwrap(),
            api_key: SecretString::from("test-key"),
            trace_file: None,
            timeout: None,
        })
        .unwrap();
        let catalog = client.skills_catalog();
        for name in [
            "",
            "two tokens",
            "-leading",
            ".dot",
            "x!".to_owned().as_str(),
        ] {
            assert!(catalog.get(name).is_err(), "{name:?} must be rejected");
        }
        for path in ["../escape", "a//b", ".hidden", "/abs", "a/..", ""] {
            assert!(
                catalog.artifact("release-notes", path).is_err(),
                "{path:?} must be rejected"
            );
        }
        // Valid shapes pass validation and reach the transport; a
        // validation-shape rejection here would be a bug.
        if let Err(HyperCliError::InvalidResponse(_)) = catalog.get("ok-name_1") {
            panic!("valid skill name must not be rejected by validation");
        }
        if let Err(HyperCliError::InvalidResponse(_)) =
            catalog.artifact("ok-name_1", "dir/sub/file.name.ext")
        {
            panic!("valid artifact path must not be rejected by validation");
        }
    }
}
