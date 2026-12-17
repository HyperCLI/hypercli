//! Dynamic persona discovery and Backend-owned Agent context resolution
//! (`{agents}/personas`). Every method calls the authenticated Agents
//! Backend at request time; the service assembles and verifies INDEX.md and
//! this module never reads, writes, or caches a local prompt projection.
//!
//! Validation mirrors the service's own closed shapes (ts personas.ts, py
//! personas.py): a malformed catalog or resolution is refused, never coerced.

use secrecy::ExposeSecret;
use serde_json::{Map, Value};
use thiserror::Error;

use crate::{HyperCliClient, HyperCliError};

/// Reject anything that is not an exact lowercase hyphenated identifier
/// (`[a-z0-9]+(?:-[a-z0-9]+)*`, at most 64 characters).
pub fn assert_persona_id(value: &str) -> Result<&str, PersonaError> {
    let invalid_id = || PersonaError {
        code: PersonaErrorCode::PersonaInvalidId,
        message: "persona id must be an exact lowercase hyphenated identifier".to_owned(),
    };
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        || value.split('-').any(|token| token.is_empty())
    {
        return Err(invalid_id());
    }
    Ok(value)
}

/// A safe skill name: `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`.
fn valid_skill_name(value: &str) -> bool {
    let mut chars = value.chars();
    matches!(chars.next(), Some(first) if first.is_ascii_alphanumeric())
        && value.len() <= 64
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

/// SHA-256 digests: exactly 64 lowercase hex characters.
fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Catalog revisions: `persona-catalog-v1-<digest>`.
fn valid_revision(value: &str) -> bool {
    match value.strip_prefix("persona-catalog-v1-") {
        Some(digest) => valid_digest(digest),
        None => false,
    }
}

/// Agent UUIDs: 8-4-4-4-12 lowercase-or-uppercase hex.
fn valid_agent_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && [8, 13, 18, 23].iter().all(|dash| bytes[*dash] == b'-')
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| matches!(index, 8 | 13 | 18 | 23) || byte.is_ascii_hexdigit())
}

/// Codes a client-side selection/response failure can carry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
pub enum PersonaErrorCode {
    #[error("agent_id_required")]
    AgentIdRequired,
    #[error("persona_invalid_id")]
    PersonaInvalidId,
    #[error("persona_invalid")]
    PersonaInvalid,
}

/// A client-side selection/response failure; Backend HTTP failures stay
/// status-shaped through [`PersonaApiError::Http`].
#[derive(Clone, Debug, Error, PartialEq, Eq)]
#[error("{code}: {message}")]
pub struct PersonaError {
    pub code: PersonaErrorCode,
    pub message: String,
}

/// Errors from the persona surface: typed validation failures stay
/// [`PersonaError`] shape, transport and status failures stay
/// [`HyperCliError`].
#[derive(Debug, Error)]
pub enum PersonaApiError {
    #[error(transparent)]
    Http(#[from] HyperCliError),
    #[error("{message}")]
    Persona {
        code: PersonaErrorCode,
        message: String,
    },
}

impl From<PersonaError> for PersonaApiError {
    fn from(error: PersonaError) -> Self {
        Self::Persona {
            code: error.code,
            message: error.message,
        }
    }
}

/// One source digest inside a catalog entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersonaSourceDigest {
    pub sha256: String,
}

/// One catalog entry describing a published persona.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersonaCatalogEntry {
    /// Exact persona identifier (identical to [`Self::name`]).
    pub id: String,
    /// Published schema name.
    pub name: String,
    pub description: String,
    pub artifact: String,
    pub schema: u32,
    pub sources: std::collections::BTreeMap<String, PersonaSourceDigest>,
    /// SHA-256 of the exact assembled INDEX.md bytes.
    pub digest: String,
    pub revision: String,
    /// Authored catalog revision; defaults to 1 on legacy payloads.
    pub version: u32,
    /// First-run bootstrap flag; defaults to false on legacy payloads.
    pub firstrun: bool,
    /// Unique safe related skill names; defaults to empty on legacy payloads.
    pub related_skills: Vec<String>,
}

/// The catalog-level revision metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersonaCatalogMetadata {
    pub schema: u32,
    pub revision: String,
    pub digest: String,
}

/// The authorized discovery catalog.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersonaCatalog {
    pub personas: Vec<PersonaCatalogEntry>,
    pub catalog: PersonaCatalogMetadata,
}

/// A catalog entry plus its exact service-assembled INDEX.md Markdown, not a
/// client-side concatenation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersonaArtifact {
    pub entry: PersonaCatalogEntry,
    pub markdown: String,
}

/// Whether the effective SOUL came from a selected persona or canonically.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PersonaResolutionSource {
    Persona,
    Canonical,
}

/// Current USER + effective SOUL through the single Backend resolver.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersonaResolution {
    pub agent_id: String,
    pub user_id: String,
    /// Canonical User.meta.profile Markdown, including an intentional empty
    /// string.
    pub user: String,
    /// Selected assembled INDEX.md, or canonical Agent SOUL when selection
    /// is absent: `None` when no SOUL was ever authored, `Some("")` when one
    /// was authored empty.
    pub soul: Option<String>,
    pub persona_id: Option<String>,
    /// Current catalog revision for a selected persona; None for canonical.
    pub revision: Option<String>,
    /// Effective INDEX.md SHA-256 for a selected persona; None for canonical.
    pub digest: Option<String>,
    /// Authored catalog revision for a selected persona; None for canonical.
    pub version: Option<u32>,
    /// First-run bootstrap flag for a selected persona; None for canonical.
    pub firstrun: Option<bool>,
    /// Unique related skill names for a selected persona; None for canonical.
    pub related_skills: Option<Vec<String>>,
    pub source: PersonaResolutionSource,
}

fn record(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn persona_error(message: impl Into<String>) -> PersonaError {
    PersonaError {
        code: PersonaErrorCode::PersonaInvalid,
        message: message.into(),
    }
}

fn required_string(value: &Value, field: &str) -> Result<String, PersonaError> {
    match value.as_str() {
        Some(text) if !text.is_empty() => Ok(text.to_owned()),
        _ => Err(persona_error(format!(
            "Backend persona response has an invalid {field}"
        ))),
    }
}

fn required_digest(value: &Value, field: &str) -> Result<String, PersonaError> {
    let digest = required_string(value, field)?;
    if !valid_digest(&digest) {
        return Err(persona_error(format!(
            "Backend persona response has an invalid {field}"
        )));
    }
    Ok(digest)
}

fn required_revision(value: &Value, field: &str) -> Result<String, PersonaError> {
    let revision = required_string(value, field)?;
    if !valid_revision(&revision) {
        return Err(persona_error(format!(
            "Backend persona response has an invalid {field}"
        )));
    }
    Ok(revision)
}

fn field<'value>(record: &'value Map<String, Value>, key: &str) -> &'value Value {
    record.get(key).unwrap_or(&Value::Null)
}

fn parse_persona_metadata(
    data: &Map<String, Value>,
    label: &str,
) -> Result<(u32, bool, Vec<String>), PersonaError> {
    let version = match data.get("version") {
        None => 1,
        Some(value) => value
            .as_u64()
            .filter(|v| *v >= 1)
            .and_then(|v| u32::try_from(v).ok())
            .ok_or_else(|| {
                persona_error(format!("Backend persona {label} has an invalid version"))
            })?,
    };
    let firstrun = match data.get("firstrun") {
        None => false,
        Some(value) => value.as_bool().ok_or_else(|| {
            persona_error(format!("Backend persona {label} has an invalid firstrun"))
        })?,
    };
    let related_skills = match data.get("related_skills") {
        None => Vec::new(),
        Some(value) => {
            let items = value.as_array().ok_or_else(|| {
                persona_error(format!(
                    "Backend persona {label} has invalid related_skills"
                ))
            })?;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(skill) = item.as_str() else {
                    return Err(persona_error(format!(
                        "Backend persona {label} has invalid related_skills"
                    )));
                };
                if !valid_skill_name(skill) || out.iter().any(|seen| seen == skill) {
                    return Err(persona_error(format!(
                        "Backend persona {label} has invalid related_skills"
                    )));
                }
                out.push(skill.to_owned());
            }
            out
        }
    };
    Ok((version, firstrun, related_skills))
}

/// Validate one catalog entry against the service's closed shape.
pub fn persona_catalog_entry_from_value(
    value: &Value,
) -> Result<PersonaCatalogEntry, PersonaError> {
    let Some(data) = record(value) else {
        return Err(persona_error("Backend persona entry must be an object"));
    };
    let raw_name = match data.get("name") {
        Some(Value::Null) | None => field(data, "id").as_str().unwrap_or("").to_owned(),
        Some(name) => name.as_str().map(str::to_owned).unwrap_or_default(),
    };
    let name = assert_persona_id(&raw_name)?.to_owned();
    if data.get("id").is_some_and(|id| id.as_str() != Some(&name)) {
        return Err(persona_error(format!(
            "Backend persona id/name mismatch for '{name}'"
        )));
    }
    let description = required_string(
        field(data, "description"),
        &format!("description for '{raw_name}'"),
    )?;
    if description.trim().is_empty() || description.chars().count() > 4096 {
        return Err(persona_error(format!(
            "Backend persona '{name}' has an invalid description"
        )));
    }
    let artifact = required_string(
        field(data, "artifact"),
        &format!("artifact for '{raw_name}'"),
    )?;
    if artifact != format!("/personas/{name}/INDEX.md") {
        return Err(persona_error(format!(
            "Backend persona '{name}' has an invalid artifact path"
        )));
    }
    if field(data, "schema").as_u64() != Some(1) {
        return Err(persona_error(format!(
            "Backend persona '{name}' has an unsupported schema"
        )));
    }
    let Some(raw_sources) = record(field(data, "sources")) else {
        return Err(persona_error(format!(
            "Backend persona '{name}' has invalid source digests"
        )));
    };
    let mut source_paths = raw_sources.keys().cloned().collect::<Vec<_>>();
    source_paths.sort();
    let accepted_paths: [&str; 2] = if source_paths == ["GUARDRAILS.md", "SKILL.md"] {
        ["SKILL.md", "GUARDRAILS.md"]
    } else if source_paths == ["GUARDRAIL.md", "PERSONA.md"] {
        ["PERSONA.md", "GUARDRAIL.md"]
    } else {
        return Err(persona_error(format!(
            "Backend persona '{name}' has invalid source digests"
        )));
    };
    let mut sources = std::collections::BTreeMap::new();
    for path in accepted_paths {
        let Some(source) = record(field(raw_sources, path)) else {
            return Err(persona_error(format!(
                "Backend persona '{name}' has invalid source '{path}'"
            )));
        };
        sources.insert(
            path.to_owned(),
            PersonaSourceDigest {
                sha256: required_digest(
                    field(source, "sha256"),
                    &format!("sources.{path}.sha256"),
                )?,
            },
        );
    }
    let entry_digest = required_digest(field(data, "digest"), &format!("digest for '{raw_name}'"))?;
    let entry_revision = required_revision(
        field(data, "revision"),
        &format!("revision for '{raw_name}'"),
    )?;
    let (version, firstrun, related_skills) = parse_persona_metadata(data, &format!("'{name}'"))?;
    Ok(PersonaCatalogEntry {
        id: name.clone(),
        name,
        description,
        artifact,
        schema: 1,
        sources,
        digest: entry_digest,
        revision: entry_revision,
        version,
        firstrun,
        related_skills,
    })
}

/// Validate a whole catalog: closed metadata, deterministic ascending entry
/// order, no duplicate ids, and per-entry revision equality with the
/// catalog's own revision.
pub fn persona_catalog_from_value(value: &Value) -> Result<PersonaCatalog, PersonaError> {
    let Some(data) = record(value) else {
        return Err(persona_error(
            "Backend persona catalog must contain a personas array",
        ));
    };
    let Some(raw_entries) = field(data, "personas").as_array() else {
        return Err(persona_error(
            "Backend persona catalog must contain a personas array",
        ));
    };
    let Some(raw_catalog) = record(field(data, "catalog")) else {
        return Err(persona_error(
            "Backend persona catalog is missing valid catalog metadata",
        ));
    };
    if field(raw_catalog, "schema").as_u64() != Some(1) {
        return Err(persona_error(
            "Backend persona catalog is missing valid catalog metadata",
        ));
    }
    let catalog = PersonaCatalogMetadata {
        schema: 1,
        revision: required_revision(field(raw_catalog, "revision"), "catalog.revision")?,
        digest: required_digest(field(raw_catalog, "digest"), "catalog.digest")?,
    };
    if catalog.revision != format!("persona-catalog-v1-{}", catalog.digest) {
        return Err(persona_error(
            "Backend persona catalog revision/digest mismatch",
        ));
    }
    let mut personas = Vec::new();
    let mut ids: Vec<String> = Vec::new();
    for entry in raw_entries {
        let entry = persona_catalog_entry_from_value(entry)?;
        if ids.contains(&entry.id) {
            return Err(persona_error(format!(
                "Backend persona catalog contains duplicate id '{}'",
                entry.id
            )));
        }
        if let Some(previous) = ids.last() {
            if entry.id <= *previous {
                return Err(persona_error(
                    "Backend persona catalog is not deterministically ordered",
                ));
            }
        }
        if entry.revision != catalog.revision {
            return Err(persona_error(format!(
                "Backend persona '{}' revision does not match its catalog",
                entry.id
            )));
        }
        ids.push(entry.id.clone());
        personas.push(entry);
    }
    Ok(PersonaCatalog { personas, catalog })
}

/// Validate an artifact: the flat `{...entry, markdown}` shape the Backend
/// and MCP publish.
pub fn persona_artifact_from_value(value: &Value) -> Result<PersonaArtifact, PersonaError> {
    let Some(data) = record(value) else {
        return Err(persona_error("Backend persona artifact must be an object"));
    };
    let entry = persona_catalog_entry_from_value(value)?;
    let Some(markdown) = field(data, "markdown").as_str() else {
        return Err(persona_error(format!(
            "Backend persona '{}' is missing assembled Markdown",
            entry.id
        )));
    };
    Ok(PersonaArtifact {
        entry,
        markdown: markdown.to_owned(),
    })
}

/// Validate a resolver reply: exact bound-agent inference, canonical
/// User/profile precedence, and no-fallback error behavior all stay
/// Backend-owned; the client only refuses shapes.
pub fn persona_resolution_from_value(
    value: &Value,
    requested_agent_id: Option<&str>,
) -> Result<PersonaResolution, PersonaError> {
    let Some(data) = record(value) else {
        return Err(persona_error("Backend persona response must be an object"));
    };
    let agent_value = data
        .get("agent_id")
        .filter(|value| !value.is_null())
        .or_else(|| data.get("agentId"))
        .cloned()
        .unwrap_or(Value::Null);
    let agent_id = required_string(&agent_value, "resolution.agent_id")?;
    if !valid_agent_uuid(&agent_id) {
        return Err(persona_error(
            "Backend persona resolution has an invalid agent_id",
        ));
    }
    if let Some(requested) = requested_agent_id {
        let same_agent = agent_id == requested
            || (valid_agent_uuid(requested) && agent_id.eq_ignore_ascii_case(requested));
        if !same_agent {
            return Err(persona_error(format!(
                "Backend resolved Agent '{agent_id}' for exact request '{requested}'"
            )));
        }
    }
    let Some(raw_user) = record(field(data, "user")) else {
        return Err(persona_error(
            "Backend persona resolution must contain string USER and SOUL",
        ));
    };
    let user_id = required_string(field(raw_user, "id"), "resolution.user.id")?;
    let Some(profile) = field(raw_user, "profile").as_str() else {
        return Err(persona_error(
            "Backend persona resolution must contain string USER and SOUL",
        ));
    };
    // `soul` is null when no canonical SOUL was ever authored and a string
    // (possibly empty) otherwise; anything else is malformed.
    let soul_value = field(data, "soul");
    let soul = match soul_value {
        Value::String(text) => Some(text.to_owned()),
        Value::Null => None,
        _ => {
            return Err(persona_error(
                "Backend persona resolution must contain string or null SOUL",
            ));
        }
    };
    let persona_value = field(data, "persona");
    if persona_value.is_null() {
        return Ok(PersonaResolution {
            agent_id,
            user_id,
            user: profile.to_owned(),
            soul,
            persona_id: None,
            revision: None,
            digest: None,
            version: None,
            firstrun: None,
            related_skills: None,
            source: PersonaResolutionSource::Canonical,
        });
    }
    let Some(receipt) = record(persona_value) else {
        return Err(persona_error(
            "Backend selected-persona receipt must be an object",
        ));
    };
    let persona_id = assert_persona_id(
        receipt
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| persona_error("Backend persona id/name mismatch"))?,
    )?
    .to_owned();
    let (version, firstrun, related_skills) =
        parse_persona_metadata(receipt, &format!("receipt '{persona_id}'"))?;
    Ok(PersonaResolution {
        agent_id,
        user_id,
        user: profile.to_owned(),
        soul,
        persona_id: Some(persona_id),
        revision: Some(required_revision(
            field(receipt, "revision"),
            "resolution.persona.revision",
        )?),
        digest: Some(required_digest(
            field(receipt, "digest"),
            "resolution.persona.digest",
        )?),
        version: Some(version),
        firstrun: Some(firstrun),
        related_skills: Some(related_skills),
        source: PersonaResolutionSource::Persona,
    })
}

/// Read stored canonical SOUL from deployment metadata, never the effective
/// selected persona: `meta.soul` when present (null = never authored or
/// cleared), else `meta.ui.soul` when present, else `None`. A present value
/// that is neither a string nor null is malformed.
pub fn canonical_soul(meta: Option<&Value>) -> Result<Option<String>, PersonaError> {
    let Some(meta) = meta.and_then(Value::as_object) else {
        return Ok(None);
    };
    let value = if meta.contains_key("soul") {
        meta.get("soul").unwrap_or(&Value::Null)
    } else {
        match meta.get("ui").and_then(Value::as_object) {
            Some(ui) if ui.contains_key("soul") => ui.get("soul").unwrap_or(&Value::Null),
            _ => return Ok(None),
        }
    };
    match value {
        Value::String(text) => Ok(Some(text.clone())),
        Value::Null => Ok(None),
        _ => Err(persona_error("stored SOUL value is malformed")),
    }
}

/// Blocking persona client over the agents base.
pub struct PersonasClient<'a> {
    client: &'a HyperCliClient,
}

impl HyperCliClient {
    /// Persona discovery and resolution surface.
    pub fn personas(&self) -> PersonasClient<'_> {
        PersonasClient { client: self }
    }
}

impl PersonasClient<'_> {
    fn get_json(
        &self,
        path: &str,
        query: Option<&[(&str, &str)]>,
    ) -> Result<Value, PersonaApiError> {
        let url = self.client.endpoint(path);
        let mut builder = self
            .client
            .http
            .get(&url)
            .bearer_auth(self.client.api_key.expose_secret());
        if let Some(query) = query {
            builder = builder.query(query);
        }
        Ok(self
            .client
            .send_json::<Value>("personas", "GET", &url, None, builder)?)
    }

    /// Read the current authorized discovery catalog through the Backend.
    pub fn list(&self) -> Result<PersonaCatalog, PersonaApiError> {
        let data = self.get_json("personas", None)?;
        Ok(persona_catalog_from_value(&data)?)
    }

    /// Read one exact ID and its current service-assembled INDEX.md through
    /// the Backend.
    pub fn get(&self, id: &str) -> Result<PersonaArtifact, PersonaApiError> {
        let exact_id = assert_persona_id(id).map_err(PersonaApiError::from)?;
        let data = self.get_json(&format!("personas/{exact_id}"), None)?;
        let artifact = persona_artifact_from_value(&data)?;
        if artifact.entry.id != exact_id {
            return Err(PersonaError {
                code: PersonaErrorCode::PersonaInvalid,
                message: format!(
                    "Backend returned persona '{}' for exact request '{exact_id}'",
                    artifact.entry.id
                ),
            }
            .into());
        }
        Ok(artifact)
    }

    /// Resolve current USER + effective SOUL through the single Backend
    /// resolver. It owns exact bound-Agent inference, owner authorization,
    /// metadata rereads, canonical USER/SOUL precedence, and no-fallback
    /// error behavior.
    pub fn resolve(&self, agent_id: Option<&str>) -> Result<PersonaResolution, PersonaApiError> {
        let agent_id = match agent_id {
            Some(agent_id) if agent_id.trim().is_empty() => {
                return Err(PersonaError {
                    code: PersonaErrorCode::AgentIdRequired,
                    message: "agentId must not be blank".to_owned(),
                }
                .into());
            }
            other => other,
        };
        let query = agent_id.map(|agent_id| [("agent_id", agent_id)]);
        let data = self.get_json(
            "personas/resolve",
            query.as_ref().map(|query| query.as_slice()),
        )?;
        Ok(persona_resolution_from_value(&data, agent_id)?)
    }

    /// Resolve for one explicit Agent id.
    pub fn resolve_for_agent(&self, agent_id: &str) -> Result<PersonaResolution, PersonaApiError> {
        self.resolve(Some(agent_id))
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

    const AGENT_ID: &str = "11111111-1111-4111-8111-111111111111";
    const MARKDOWN: &str = "# Effective persona: atlas\n\nExact assembled bytes.\n";
    const CATALOG_DIGEST: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const REVISION: &str =
        "persona-catalog-v1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn client(server: &Server) -> HyperCliClient {
        HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("secret"),
            trace_file: None,
            timeout: None,
        })
        .unwrap()
    }

    fn entry(overrides: Value) -> Value {
        let mut entry = json!({
            "name": "atlas",
            "description": "Coordinate current work.",
            "artifact": "/personas/atlas/INDEX.md",
            "schema": 1,
            "sources": {
                "PERSONA.md": {"sha256": "c".repeat(64)},
                "GUARDRAIL.md": {"sha256": "d".repeat(64)},
            },
            "digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "revision": REVISION,
        });
        if let (Some(target), Some(source)) = (entry.as_object_mut(), overrides.as_object()) {
            for (key, value) in source {
                target.insert(key.clone(), value.clone());
            }
        }
        entry
    }

    fn catalog() -> Value {
        json!({
            "personas": [entry(json!({}))],
            "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST},
        })
    }

    fn selected_resolution() -> Value {
        json!({
            "agent_id": AGENT_ID,
            "user": {
                "id": "user-1",
                "avatar_url": null,
                "profile": "# Canonical USER\n",
                "display_name": null,
            },
            "soul": MARKDOWN,
            "persona": {"name": "atlas", "revision": REVISION,
                        "digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
        })
    }

    #[test]
    fn lists_the_authorized_catalog_with_source_and_revision_metadata() {
        let mut server = Server::new();
        let mock = server
            .mock("GET", "/agents/personas")
            .match_header("authorization", "Bearer secret")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(catalog().to_string())
            .expect(2)
            .create();
        let listed = client(&server).personas().list().unwrap();
        assert_eq!(listed.personas.len(), 1);
        let entry = &listed.personas[0];
        assert_eq!(entry.id, "atlas");
        assert_eq!(entry.artifact, "/personas/atlas/INDEX.md");
        assert_eq!(entry.sources["PERSONA.md"].sha256, "c".repeat(64));
        assert_eq!(entry.revision, listed.catalog.revision);
        assert_eq!(entry.version, 1);
        assert!(!entry.firstrun);
        assert!(entry.related_skills.is_empty());
        // Live read: every call re-requests the Backend, never a cache.
        client(&server).personas().list().unwrap();
        mock.assert();
    }

    #[test]
    fn accepts_canonical_skill_and_guardrails_sources_and_rejects_mixed_keys() {
        let payload = json!({
            "personas": [entry(json!({
                "sources": {
                    "SKILL.md": {"sha256": "c".repeat(64)},
                    "GUARDRAILS.md": {"sha256": "d".repeat(64)},
                },
                "version": 2,
                "firstrun": true,
                "related_skills": ["hypercli", "hypercli-agents"],
            }))],
            "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST},
        });
        let parsed = persona_catalog_from_value(&payload).unwrap();
        let row = &parsed.personas[0];
        assert_eq!(row.sources["SKILL.md"].sha256, "c".repeat(64));
        assert_eq!(row.sources["GUARDRAILS.md"].sha256, "d".repeat(64));
        assert_eq!(row.version, 2);
        assert!(row.firstrun);
        assert_eq!(
            row.related_skills,
            vec!["hypercli".to_owned(), "hypercli-agents".to_owned()]
        );
        for mixed in [
            json!({"SKILL.md": {"sha256": "c".repeat(64)}, "GUARDRAIL.md": {"sha256": "d".repeat(64)}}),
            json!({"PERSONA.md": {"sha256": "c".repeat(64)}, "GUARDRAILS.md": {"sha256": "d".repeat(64)}}),
        ] {
            let bad = json!({
                "personas": [entry(json!({"sources": mixed}))],
                "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST},
            });
            assert_eq!(
                persona_catalog_from_value(&bad).unwrap_err().code,
                PersonaErrorCode::PersonaInvalid
            );
        }
        for bad_meta in [
            json!({"version": 0}),
            json!({"version": "2"}),
            json!({"firstrun": "true"}),
            json!({"related_skills": ["bad/skill"]}),
            json!({"related_skills": ["dup", "dup"]}),
        ] {
            let bad = json!({
                "personas": [entry(bad_meta)],
                "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST},
            });
            assert_eq!(
                persona_catalog_from_value(&bad).unwrap_err().code,
                PersonaErrorCode::PersonaInvalid
            );
        }
    }

    #[test]
    fn gets_exact_markdown_without_id_normalization() {
        let mut server = Server::new();
        let artifact = server
            .mock("GET", "/agents/personas/atlas")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                entry(json!({}))
                    .as_object_mut()
                    .map(|object| {
                        object.insert("markdown".into(), json!(MARKDOWN));
                        Value::Object(object.clone())
                    })
                    .unwrap()
                    .to_string(),
            )
            .create();
        let root = client(&server);
        let api = root.personas();
        let read = api.get("atlas").unwrap();
        assert_eq!(read.markdown, MARKDOWN);
        assert_eq!(read.entry.id, "atlas");
        // Not-an-id spellings are refused before any request.
        let weird = spanish_dash("x");
        for id in ["Atlas", "atlas/", "a b", "", "-atlas", weird.as_str()] {
            assert!(api.get(id).is_err(), "{id:?} must be refused");
        }
        artifact.assert();
    }

    fn spanish_dash(prefix: &str) -> String {
        format!("{prefix}-🙂")
    }

    #[test]
    fn rejects_duplicate_unordered_and_revision_mismatched_catalogs() {
        let mut cases: Vec<(&str, Value)> = vec![("fake case", json!({}))];
        cases = Vec::new();
        // Duplicate id.
        cases.push((
            "duplicate",
            json!({"personas": [entry(json!({})), entry(json!({}))],
                    "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST}}),
        ));
        // Not deterministically ordered: zeta sorts after atlas, so atlas
        // must not appear after it.
        let mut reversed = catalog();
        reversed["personas"][0]["name"] = json!("zeta");
        reversed["personas"][0]["artifact"] = json!("/personas/zeta/INDEX.md");
        reversed["personas"]
            .as_array_mut()
            .unwrap()
            .push(entry(json!({
                "name": "atlas", "artifact": "/personas/atlas/INDEX.md"
            })));
        cases.push(("unordered", reversed));
        // Revision mismatch with catalog.
        let mut mismatched = catalog();
        mismatched["personas"][0]["revision"] = json!(
            "persona-catalog-v1-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
        );
        cases.push(("revision mismatch", mismatched));
        for (label, payload) in cases {
            let error = persona_catalog_from_value(&payload)
                .err()
                .unwrap_or_else(|| panic!("catalog must be rejected: {label}"));
            assert_eq!(error.code, PersonaErrorCode::PersonaInvalid, "{label}");
        }
        assert!(persona_catalog_from_value(&catalog()).is_ok());
    }

    #[test]
    fn rejects_nested_envelopes_and_malformed_entries() {
        for (label, payload) in [
            (
                "nested envelope",
                json!({"personas": {"nested": [entry(json!({}))]},
                       "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST}}),
            ),
            (
                "id/name mismatch",
                json!({"personas": [entry(json!({"id": "other"}))],
                       "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST}}),
            ),
            (
                "missing sources",
                json!({"personas": [entry(json!({"sources": {"PERSONA.md": {"sha256": "c".repeat(64)}}}))],
                       "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST}}),
            ),
            (
                "digest shape",
                json!({"personas": [entry(json!({"digest": "not-hex"}))],
                       "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST}}),
            ),
            (
                "description blank",
                json!({"personas": [entry(json!({"description": "  "}))],
                       "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST}}),
            ),
            (
                "artifact path",
                json!({"personas": [entry(json!({"artifact": "/personas/atlas/OTHER.md"}))],
                       "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST}}),
            ),
            (
                "wrong revision stamp",
                json!({"personas": [entry(json!({"revision": "https://example.test"}))],
                       "catalog": {"schema": 1, "revision": REVISION, "digest": CATALOG_DIGEST}}),
            ),
        ] {
            let error = persona_catalog_from_value(&payload)
                .err()
                .unwrap_or_else(|| panic!("catalog must be rejected: {label}"));
            assert_eq!(error.code, PersonaErrorCode::PersonaInvalid, "{label}");
        }
    }

    #[test]
    fn resolves_the_bound_agent_and_current_canonical_user() {
        let mut server = Server::new();
        let resolver_no_agent = server
            .mock("GET", "/agents/personas/resolve")
            .match_header("authorization", "Bearer secret")
            .match_query(mockito::Matcher::Any)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(selected_resolution().to_string())
            .create();
        let resolver_agent = server
            .mock("GET", "/agents/personas/resolve")
            .match_query(mockito::Matcher::UrlEncoded(
                "agent_id".into(),
                AGENT_ID.into(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(selected_resolution().to_string())
            .create();
        let root = client(&server);
        let api = root.personas();
        let resolved = api.resolve(None).unwrap();
        assert_eq!(resolved.agent_id, AGENT_ID);
        assert_eq!(resolved.user, "# Canonical USER\n");
        assert_eq!(resolved.soul.as_deref(), Some(MARKDOWN));
        assert_eq!(resolved.persona_id.as_deref(), Some("atlas"));
        assert_eq!(resolved.version, Some(1));
        assert_eq!(resolved.firstrun, Some(false));
        assert_eq!(resolved.related_skills, Some(Vec::new()));
        assert_eq!(resolved.source, PersonaResolutionSource::Persona);
        // An explicit Agent UUID passes agent_id to the same resolver.
        let explicit = api.resolve_for_agent(AGENT_ID).unwrap();
        assert_eq!(explicit.agent_id, AGENT_ID);
        resolver_no_agent.assert();
        resolver_agent.assert();
    }

    #[test]
    fn returns_canonical_soul_with_a_null_selection_receipt() {
        let mut server = Server::new();
        let resolver = server
            .mock("GET", "/agents/personas/resolve")
            .match_query(mockito::Matcher::UrlEncoded(
                "agent_id".into(),
                AGENT_ID.into(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": AGENT_ID,
                    "user": {"id": "user-1", "profile": ""},
                    "soul": "",
                    "persona": null,
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let root = client(&server);
        let resolved = root.personas().resolve_for_agent(AGENT_ID).unwrap();
        assert_eq!(resolved.persona_id, None);
        assert_eq!(resolved.revision, None);
        assert_eq!(resolved.digest, None);
        assert_eq!(resolved.version, None);
        assert_eq!(resolved.firstrun, None);
        assert_eq!(resolved.related_skills, None);
        assert_eq!(resolved.source, PersonaResolutionSource::Canonical);
        // Intentional empty strings stay strings, never substituted.
        assert_eq!(resolved.user, "");
        assert_eq!(resolved.soul.as_deref(), Some(""));
        resolver.assert();
    }

    #[test]
    fn never_authored_soul_resolves_to_none() {
        let mut server = Server::new();
        let resolver = server
            .mock("GET", "/agents/personas/resolve")
            .match_query(mockito::Matcher::UrlEncoded(
                "agent_id".into(),
                AGENT_ID.into(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": AGENT_ID,
                    "user": {"id": "user-1", "profile": ""},
                    "soul": null,
                    "persona": null,
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let resolved = client(&server)
            .personas()
            .resolve_for_agent(AGENT_ID)
            .unwrap();
        // null means no canonical SOUL was ever authored; "" (the test above)
        // means one was authored empty. The two never collapse.
        assert_eq!(resolved.soul, None);
        resolver.assert();
    }

    #[test]
    fn rejects_blank_agents_malformed_receipts_and_wrong_agent_replies() {
        let mut server = Server::new();
        let resolver = server
            .mock("GET", "/agents/personas/resolve")
            .match_query(mockito::Matcher::UrlEncoded(
                "agent_id".into(),
                AGENT_ID.into(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": "99999999-9999-4999-8999-999999999999",
                    "user": {"id": "user-1", "profile": "x"},
                    "soul": "y",
                    "persona": {"name": "atlas", "revision": REVISION,
                                "digest": "a".repeat(64)},
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let root = client(&server);
        let api = root.personas();
        // A blank explicit Agent is refused before any request.
        let error = api.resolve(Some("   ")).err().unwrap();
        assert_eq!(
            match error {
                PersonaApiError::Persona { code, .. } => code,
                other => panic!("expected persona error, got {other:?}"),
            },
            PersonaErrorCode::AgentIdRequired
        );
        // A wrong-Agent reply for an exact request is refused.
        let error = api.resolve_for_agent(AGENT_ID).err().unwrap();
        assert!(
            matches!(error, PersonaApiError::Persona { .. }),
            "expected typed persona failure, got {error:?}"
        );
        resolver.assert();
    }

    #[test]
    fn propagates_selection_failure_without_canonical_fallback() {
        let mut server = Server::new();
        let resolver = server
            .mock("GET", "/agents/personas/resolve")
            .match_query(mockito::Matcher::UrlEncoded(
                "agent_id".into(),
                AGENT_ID.into(),
            ))
            .with_status(403)
            .with_header("content-type", "application/json")
            .with_body(json!({"detail": "persona_catalog_unavailable"}).to_string())
            .expect(1)
            .create();
        let error = client(&server)
            .personas()
            .resolve_for_agent(AGENT_ID)
            .err()
            .unwrap();
        assert!(
            matches!(error, PersonaApiError::Http(HyperCliError::Status(code)) if code.as_u16() == 403),
            "selection failures propagate as status, got {error:?}"
        );
        resolver.assert();
    }

    #[test]
    fn canonical_soul_reads_stored_metadata_only() {
        assert_eq!(
            canonical_soul(Some(&json!({"soul": "stored"}))).unwrap(),
            Some("stored".to_string())
        );
        assert_eq!(
            canonical_soul(Some(&json!({"ui": {"soul": "nested"}}))).unwrap(),
            Some("nested".to_string())
        );
        // An explicit soul key wins even when ui also carries one.
        assert_eq!(
            canonical_soul(Some(&json!({"soul": "top", "ui": {"soul": "nested"}}))).unwrap(),
            Some("top".to_string())
        );
        // A present null is a cleared canonical SOUL and suppresses the
        // legacy fallback; absence reads as never-authored (None).
        assert_eq!(
            canonical_soul(Some(&json!({"soul": null, "ui": {"soul": "legacy"}}))).unwrap(),
            None
        );
        assert_eq!(canonical_soul(None).unwrap(), None);
        assert_eq!(canonical_soul(Some(&json!({}))).unwrap(), None);
        // A present value that is neither a string nor null is malformed.
        assert!(canonical_soul(Some(&json!({"soul": 42}))).is_err());
    }

    #[test]
    fn assert_persona_id_enforces_the_exact_shape() {
        for value in ["atlas", "a", "zhi-1", "z-9-9", "999"] {
            assert_persona_id(value).unwrap_or_else(|error| panic!("{value}: {error:?}"));
        }
        for value in [
            "",
            "Atlas",
            "-atlas",
            "atlas-",
            "at--las",
            "a b",
            "atlas!",
            "🙂",
            "a_b",
            &"x".repeat(65),
        ] {
            let error = assert_persona_id(value)
                .err()
                .unwrap_or_else(|| panic!("{value:?} must be rejected"));
            assert_eq!(error.code, PersonaErrorCode::PersonaInvalidId);
        }
    }
}
