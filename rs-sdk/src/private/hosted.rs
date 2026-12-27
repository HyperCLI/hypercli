//! Hosted agent identity on an owner-trusted persistent home.

use super::{
    b64, custody,
    keys::{self, KeySetPrivate, KeySetPublic},
    registry::Audit,
    Error, Result,
};
use crate::{
    client::{bounded_file_body, file_json},
    Deployment, DeploymentFileWriteResponse, HyperCliClient, ManagedRuntime, PlacementKind,
};
use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

/// Relative to both the Reef root and the hosted runtime's home.
pub const KEY_PATH: &str = ".hypercli/hosted-agent.json";
const LIMIT: usize = 2048;

// Separate from device custody. No operation accepts a holder or an arbitrary
// private key to serialize for upload.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AgentFile {
    version: u8,
    agent_id: Uuid,
    signing: String,
    wrapping: String,
}

fn mint(agent_id: Uuid) -> Result<Vec<u8>> {
    let set = keys::generate_key_set()?;
    Ok(serde_json::to_vec(&AgentFile {
        version: 1,
        agent_id,
        signing: b64::encode(&set.signing_key().to_bytes()),
        wrapping: b64::encode(set.wrap_secret_bytes().expose_secret()),
    })?)
}

fn decode(bytes: &[u8], agent: Uuid) -> Result<KeySetPrivate> {
    if bytes.len() > LIMIT {
        return Err(Error::RefusedKeySet);
    }
    let file: AgentFile = serde_json::from_slice(bytes)?;
    if file.version != 1 || file.agent_id != agent {
        return Err(Error::RefusedKeySet);
    }
    let seed = |s: &str| b64::decode(s)?.try_into().map_err(|_| Error::Encoding);
    let set = keys::key_set_from_seeds(seed(&file.signing)?, seed(&file.wrapping)?);
    let (sig, wrap) = set.public_bytes();
    keys::check_generated_pair(&sig, &wrap)?;
    Ok(set)
}

/// Read only this runtime's scoped identity using native custody checks.
/// Absence is distinct from an invalid or inaccessible file.
pub fn load(home: &Path, agent: Uuid) -> Result<Option<KeySetPrivate>> {
    custody::read_if_present(&home.join(KEY_PATH))?
        .map(|bytes| decode(&bytes, agent))
        .transpose()
}

fn pin_path(dir: &Path, account: Uuid, agent: Uuid) -> PathBuf {
    dir.join("hosted-agents")
        .join(format!("{account}-{agent}.json"))
}

/// Local evidence of provisioning. A registry row alone never authorizes a grant.
pub fn pinned(dir: &Path, account: Uuid, agent: Uuid) -> Result<Option<KeySetPublic>> {
    custody::read_if_present(&pin_path(dir, account, agent))?
        .map(|bytes| serde_json::from_slice(&bytes).map_err(Error::from))
        .transpose()
}

/// Verify both public halves against the one live recipient on the current generation.
pub fn confirm(audit: &Audit, agent: Uuid, expected: &KeySetPublic) -> Result<()> {
    if audit.agent_recipient(agent, &expected.wrap_kid)?.public != *expected {
        return Err(Error::RefusedKeySet);
    }
    Ok(())
}

fn provision(
    dir: &Path,
    audit: &Audit,
    agent: Uuid,
    mut files: impl FnMut(Option<Vec<u8>>) -> Result<Option<Vec<u8>>>,
) -> Result<()> {
    let expected = pinned(dir, audit.account, agent)?;
    let id = agent.to_string();
    let registered = audit
        .key_sets
        .iter()
        .any(|row| row.agent_id.as_ref() == Some(&id));
    if let Some(bytes) = files(None)? {
        let public = decode(&bytes, agent)?.public();
        if expected.as_ref().is_some_and(|pin| pin != &public) {
            return Err(Error::RefusedKeySet);
        }
        if registered {
            confirm(audit, agent, &public)?;
        }
        // A different device can restart an existing agent but does not
        // acquire automatic approval by reading its file.
        return Ok(());
    }
    if expected.is_some() || registered {
        return Err(Error::Custody(
            "hosted identity missing; review the existing agent key".into(),
        ));
    }
    let bytes = mint(agent)?;
    let public = decode(&bytes, agent)?.public();
    let receipt = files(Some(bytes));
    // A lost write acknowledgement is not permission to replay the PUT.
    let Some(observed) = files(None)? else {
        receipt?;
        return Err(Error::RefusedKeySet);
    };
    if decode(&observed, agent)?.public() != public {
        return Err(Error::RefusedKeySet);
    }
    let bytes = serde_json::to_vec(&public)?;
    custody::publish(&pin_path(dir, audit.account, agent), false, |f| {
        f.write_all(&bytes)
    })
}

/// Prepare the exact stopped hosted Agent before START. Run on a blocking worker.
/// The caller's local custody directory stores only the generated public pin.
pub fn prepare(client: &HyperCliClient, dir: &Path, row: &Deployment) -> Result<()> {
    let agent = Uuid::parse_str(&row.id).map_err(|_| Error::RefusedKeySet)?;
    let config = row.launch_config.as_map();
    let home = match row.runtime {
        Some(ManagedRuntime::HermesAcp | ManagedRuntime::HermesAgent) => "/home/hermes",
        _ => "/home/node",
    };
    if !row.private
        || row.kind != PlacementKind::Agent
        || row.runner.is_some()
        || config.get("executor").is_some_and(|v| !v.is_null())
        || row.state != "STOPPED"
        || row.id != agent.to_string()
        || config.get("sync_root").and_then(serde_json::Value::as_str) != Some(home)
    {
        return Err(Error::Custody(
            "expected a stopped hosted private agent with a persistent home".into(),
        ));
    }
    let unavailable = |_| Error::Custody("hosted private files unavailable".into());
    let audit: Audit = file_json(
        client
            .http
            .get(format!(
                "{}/keys",
                client.agents_api_base().as_str().trim_end_matches('/')
            ))
            .bearer_auth(client.api_key.expose_secret()),
        16 * 1024 * 1024,
    )
    .map_err(|_| Error::Custody("cannot confirm private registry".into()))?;
    let (url, token) = client.hosted_key_target(&row.id).map_err(unavailable)?;
    provision(dir, &audit, agent, |body| {
        if let Some(bytes) = body {
            let size = bytes.len() as u64;
            let receipt: DeploymentFileWriteResponse = file_json(
                client
                    .http
                    .put(url.clone())
                    .bearer_auth(token.expose_secret())
                    .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                    .body(bytes),
                16_384,
            )
            .map_err(unavailable)?;
            if receipt.path != KEY_PATH || receipt.status != "ok" || receipt.size != size {
                return Err(Error::RefusedKeySet);
            }
            return Ok(None);
        }
        let response = client
            .http
            .get(url.clone())
            .bearer_auth(token.expose_secret())
            .send()
            .map_err(|_| Error::Custody("cannot read hosted private file".into()))?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            // A missing ingress route or a generic 404 cannot authorize minting.
            let body: serde_json::Value = serde_json::from_reader(response.take(4096))?;
            if matches!(
                body["detail"].as_str(),
                Some("File not found" | "Path not found")
            ) {
                return Ok(None);
            }
            return Err(Error::Custody("hosted private files unavailable".into()));
        }
        bounded_file_body(response, LIMIT)
            .map(Some)
            .map_err(unavailable)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn audit(account: Uuid, rows: serde_json::Value) -> Audit {
        serde_json::from_value(json!({"account":account, "key_sets":rows,
            "generations":[{"uid":account,"generation":1,"invalidated_at":null}],
            "pairing_admissions":[]}))
        .unwrap()
    }

    #[test]
    fn provision_once_and_refuse_substitution_or_loss() {
        let account = Uuid::new_v4();
        let agent = Uuid::new_v4();
        let home = tempfile::tempdir().unwrap();
        let owner = home.path().join("private-keys.json");
        let (holder, _) = custody::mint_device_key_set(&owner).unwrap();
        let roster = audit(account, json!([]));
        let mut disk = None;
        let mut writes = 0;
        let mut files = |body: Option<Vec<u8>>| {
            if let Some(bytes) = body {
                writes += 1;
                disk = Some(bytes);
                return Ok(None);
            }
            Ok(disk.clone())
        };
        provision(home.path(), &roster, agent, &mut files).unwrap();
        provision(home.path(), &roster, agent, &mut files).unwrap();
        assert_eq!(writes, 1);
        let bytes = disk.unwrap();
        let public = pinned(home.path(), account, agent).unwrap().unwrap();
        assert!(pinned(home.path(), Uuid::new_v4(), agent)
            .unwrap()
            .is_none());
        let volume = tempfile::tempdir().unwrap();
        custody::write_secret_bytes(&volume.path().join(KEY_PATH), &bytes).unwrap();
        assert_eq!(
            load(volume.path(), agent).unwrap().unwrap().public(),
            public
        );
        assert!(load(volume.path(), Uuid::new_v4()).is_err());
        assert_ne!(public, holder.public());
        assert_eq!(decode(&bytes, agent).unwrap().public(), public);
        assert!(decode(&bytes, Uuid::new_v4()).is_err());
        assert!(decode(&std::fs::read(owner).unwrap(), agent).is_err());
        let other = mint(agent).unwrap();
        for value in [None, Some(other), Some(b"bad".to_vec())] {
            assert!(provision(home.path(), &roster, agent, |body| {
                assert!(body.is_none());
                Ok(value.clone())
            })
            .is_err());
        }
        let mut row = serde_json::to_value(&public).unwrap();
        row.as_object_mut().unwrap().extend(
            json!({"kind":"agent","agent_id":agent,
            "generation_uid":account,"key_set_id":Uuid::new_v4(),"runner_id":null,
            "p0":false,"p0_generation":0,"revoked_at":"2026-01-01T00:00:00Z"})
            .as_object()
            .unwrap()
            .clone(),
        );
        assert!(
            provision(home.path(), &audit(account, json!([row])), agent, |_| Ok(
                Some(bytes.clone())
            ))
            .is_err()
        );
        row["revoked_at"] = serde_json::Value::Null;
        let live = audit(account, json!([row]));
        assert!(provision(home.path(), &live, agent, |_| Ok(Some(bytes.clone()))).is_ok());
        assert!(confirm(&live, Uuid::new_v4(), &public).is_err());
        assert!(confirm(&live, agent, &holder.public()).is_err());
        assert!(confirm(&audit(account, json!([row, row])), agent, &public).is_err());
    }

    #[test]
    fn readback_must_match_the_local_mint() {
        let agent = Uuid::new_v4();
        let home = tempfile::tempdir().unwrap();
        let mut wrote = false;
        assert!(provision(
            home.path(),
            &audit(Uuid::new_v4(), json!([])),
            agent,
            |body| {
                if body.is_some() {
                    wrote = true;
                    Ok(None)
                } else if wrote {
                    mint(agent).map(Some)
                } else {
                    Ok(None)
                }
            }
        )
        .is_err());
        assert!(wrote);
    }
}
