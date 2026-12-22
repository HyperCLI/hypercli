//! Authenticated skill catalog (`{agents}/skills`): the product surface that
//! publishes pinned skill documents and their artifact digests, independent
//! of an agent's native skill registry.

use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};

use crate::{HyperCliClient, HyperCliError};

fn default_skill_version() -> u32 {
    1
}

/// One catalog skill entry.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct CatalogSkill {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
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
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub bytes: u64,
}

/// A full skill document, with its declared artifact manifest.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct CatalogSkillDocument {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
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
    #[serde(default)]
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
        self.client
            .send_json("skills_catalog.list", "GET", &url, None, builder)
    }

    /// Read one skill document (`GET /skills/{name}`).
    pub fn get(&self, name: &str) -> Result<CatalogSkillDocument, HyperCliError> {
        if !valid_skill_name(name) {
            return Err(HyperCliError::InvalidResponse("Invalid skill name".into()));
        }
        let url = self.client.endpoint(&format!("skills/{name}"));
        self.client.send_json(
            "skills_catalog.get",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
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
        let sha256 = response
            .headers()
            .get("x-skills-artifact-sha256")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let bytes = response
            .bytes()
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        Ok(CatalogArtifactBody {
            bytes: bytes.to_vec(),
            sha256,
        })
    }
}

/// The catalog listing.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct CatalogSkillList {
    #[serde(default)]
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
                    "artifacts": [{"name": "prompt.md", "sha256": "cafe", "bytes": 17}],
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
            .with_header("x-skills-artifact-sha256", "cafe")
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
        assert_eq!(body.sha256.as_deref(), Some("cafe"));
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
