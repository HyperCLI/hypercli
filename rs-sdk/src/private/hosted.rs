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
use secrecy::{ExposeSecret, SecretString};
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
    custody::read_bounded_if_present(&home.join(KEY_PATH), LIMIT)?
        .map(|bytes| decode(&bytes, agent))
        .transpose()
}

fn pin_path(dir: &Path, account: Uuid, agent: Uuid) -> PathBuf {
    dir.join("hosted-agents")
        .join(format!("{account}-{agent}.json"))
}

// A confirmed pin retains the original public-only file format. Pending
// evidence must never parse as a confirmed identity, including on older clients.
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Pin {
    Pending { pending: KeySetPublic },
    Confirmed(KeySetPublic),
}

fn read_pin(path: &Path) -> Result<Option<Pin>> {
    custody::read_bounded_if_present(path, LIMIT)?
        .map(|bytes| serde_json::from_slice(&bytes).map_err(Error::from))
        .transpose()
}

/// Local evidence of provisioning. A registry row alone never authorizes a grant.
pub fn pinned(dir: &Path, account: Uuid, agent: Uuid) -> Result<Option<KeySetPublic>> {
    Ok(match read_pin(&pin_path(dir, account, agent))? {
        Some(Pin::Confirmed(public)) => Some(public),
        _ => None,
    })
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
    let path = pin_path(dir, audit.account, agent);
    // Serialize pending evidence on this device. Reef arbitrates across devices.
    let busy = || Error::Custody("cannot lock hosted agent identity".into());
    let _lock = custody::open_lock_file(&path.with_extension("lock")).map_err(|_| busy())?;
    #[cfg(unix)]
    _lock.file.try_lock().map_err(|_| busy())?;
    let expected = read_pin(&path)?;
    let id = agent.to_string();
    let registered = audit
        .key_sets
        .iter()
        .any(|row| row.agent_id.as_ref() == Some(&id));
    if let Some(bytes) = files(None)? {
        let public = decode(&bytes, agent)?.public();
        if registered {
            confirm(audit, agent, &public)?;
        }
        return match expected {
            Some(Pin::Pending { pending }) if pending == public => {
                custody::write_secret_bytes(&path, &serde_json::to_vec(&public)?)
            }
            Some(Pin::Confirmed(pin)) if pin == public => Ok(()),
            Some(_) => Err(Error::RefusedKeySet),
            // Reading an existing volume never grants automatic approval.
            None => Ok(()),
        };
    }
    if matches!(expected, Some(Pin::Confirmed(_))) || registered {
        return Err(Error::Custody(
            "hosted identity missing; review the existing agent key".into(),
        ));
    }
    let bytes = mint(agent)?;
    let public = decode(&bytes, agent)?.public();
    // Keep only public evidence across an interrupted upload or readback.
    let pending = serde_json::to_vec(&Pin::Pending {
        pending: public.clone(),
    })?;
    custody::publish(&path, expected.is_some(), |file| file.write_all(&pending))?;
    files(Some(bytes))?;
    let observed = files(None)?.ok_or(Error::RefusedKeySet)?;
    if decode(&observed, agent)?.public() != public {
        return Err(Error::RefusedKeySet);
    }
    custody::write_secret_bytes(&path, &serde_json::to_vec(&public)?)
}

fn create_file(
    http: &reqwest::blocking::Client,
    url: url::Url,
    token: &SecretString,
    bytes: Vec<u8>,
) -> Result<()> {
    let size = bytes.len() as u64;
    // Legacy Reef accepts unconditional PUT even with If-None-Match.
    // POST is create-only on new servers and rejected by older ones.
    let receipt: DeploymentFileWriteResponse = file_json(
        http.post(url)
            .bearer_auth(token.expose_secret())
            .header(reqwest::header::IF_NONE_MATCH, "*")
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .body(bytes),
        16_384,
    )
    .map_err(|error| {
        let detail = match error.status() {
            Some(reqwest::StatusCode::METHOD_NOT_ALLOWED) => {
                "Reef does not support create-only writes"
            }
            Some(reqwest::StatusCode::PRECONDITION_FAILED) => {
                "another writer created the hosted identity"
            }
            _ => "cannot create hosted identity without replacement",
        };
        Error::Custody(detail.into())
    })?;
    if receipt.path != KEY_PATH || receipt.status != "ok" || receipt.size != size {
        return Err(Error::RefusedKeySet);
    }
    Ok(())
}

/// Prepare hosted custody before START only when stopped. Run on a blocking worker.
/// Only `true` permits a real START. On `false`, callers may check Backend's
/// current projection or refusal with a dry run, never launch unprepared.
/// The caller's local custody directory stores only the generated public pin.
pub fn prepare(client: &HyperCliClient, dir: &Path, row: &Deployment) -> Result<bool> {
    let agent = Uuid::parse_str(&row.id).map_err(|_| Error::RefusedKeySet)?;
    let config = row.launch_config.as_map();
    if row.dry_run
        || !row.private
        || row.kind != PlacementKind::Agent
        || row.runner.is_some()
        || config.get("executor").is_some_and(|v| !v.is_null())
        || row.id != agent.to_string()
        || row.state.is_empty()
    {
        return Err(Error::RefusedKeySet);
    }
    // START may already have landed. Backend owns convergence and refusals,
    // including CREATING's storage provisioning response.
    if row.state != "STOPPED" {
        return Ok(false);
    }
    let home = match row.runtime {
        Some(ManagedRuntime::HermesAcp | ManagedRuntime::HermesAgent) => "/home/hermes",
        _ => "/home/node",
    };
    if config.get("sync_root").and_then(serde_json::Value::as_str) != Some(home) {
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
            create_file(&client.http, url.clone(), &token, bytes)?;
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
    })?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bounded_volume_identity() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join(KEY_PATH);
        let agent = Uuid::new_v4();
        let mut bytes = mint(agent).unwrap();
        bytes.resize(LIMIT, b' ');
        custody::write_secret_bytes(&path, &bytes).unwrap();
        assert!(matches!(load(home.path(), agent), Ok(Some(_))));
        bytes.resize(LIMIT * 4, b' ');
        custody::write_secret_bytes(&path, &bytes).unwrap();
        assert!(matches!(load(home.path(), agent), Err(Error::Custody(_))));
    }

    #[test]
    fn bounded_pin() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pins/pin.json");
        let public = keys::generate_key_set().unwrap().public();
        let mut bytes = serde_json::to_vec(&public).unwrap();
        bytes.resize(LIMIT, b' ');
        custody::write_secret_bytes(&path, &bytes).unwrap();
        assert!(matches!(read_pin(&path), Ok(Some(Pin::Confirmed(_)))));
        bytes.resize(LIMIT * 4, b' ');
        custody::write_secret_bytes(&path, &bytes).unwrap();
        assert!(matches!(read_pin(&path), Err(Error::Custody(_))));
    }

    fn audit(account: Uuid, rows: serde_json::Value) -> Audit {
        serde_json::from_value(json!({"account":account, "key_sets":rows,
            "generations":[{"uid":account,"generation":1,"invalidated_at":null}],
            "pairing_admissions":[]}))
        .unwrap()
    }

    #[test]
    fn start_preflight_leaves_convergence_and_rejection_to_backend() {
        let client = HyperCliClient::new_with_product_api_base(
            crate::ClientConfig {
                api_base: "http://127.0.0.1:1/agents".parse().unwrap(),
                api_key: "fixture".into(),
                trace_file: None,
                timeout: None,
            },
            "http://127.0.0.1:1".parse().unwrap(),
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let mut row = Deployment {
            id: Uuid::new_v4().to_string(),
            private: true,
            kind: PlacementKind::Agent,
            ..Default::default()
        };
        // A retry or a native re-read can observe a different state. Only
        // STOPPED needs a persistent home and may proceed to Files.
        for state in ["STARTING", "RUNNING", "CREATING", "STOPPING", "RESTORING"] {
            row.state = state.into();
            assert!(!prepare(&client, dir.path(), &row).unwrap());
        }
        let preview: Deployment = serde_json::from_value(json!({
            "id":row.id,"private":true,"kind":"agent","state":"STARTING","dry_run":true
        }))
        .unwrap();
        assert!(preview.dry_run);
        assert!(prepare(&client, dir.path(), &preview).is_err());
        row.state = "STOPPED".into();
        assert!(prepare(&client, dir.path(), &row).is_err());
        assert!(dir.path().read_dir().unwrap().next().is_none());
    }

    #[test]
    fn provision_once_and_refuse_substitution_or_loss() {
        let account = Uuid::new_v4();
        let agent = Uuid::new_v4();
        let home = tempfile::tempdir().unwrap();
        let owner = home.path().join("device").join("private-keys.json");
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
    fn create_only_never_falls_back_to_replacing_an_existing_file() {
        let mut server = mockito::Server::new();
        let path = format!("/_reef/files/{KEY_PATH}");
        let url: url::Url = format!("{}{path}", server.url()).parse().unwrap();
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .build()
            .unwrap();
        let token = SecretString::from("fixture");
        let no_replace = server.mock("PUT", path.as_str()).expect(0).create();
        for status in [405, 412, 200] {
            let post = server
                .mock("POST", path.as_str())
                .match_header("if-none-match", "*")
                .match_header("authorization", "Bearer fixture")
                .match_body("bytes")
                .with_status(status)
                .with_body(json!({"path":KEY_PATH,"status":"ok","size":5}).to_string())
                .expect(1)
                .create();
            let result = create_file(&client, url.clone(), &token, b"bytes".to_vec());
            assert_eq!(result.is_ok(), status == 200);
            post.assert();
            post.remove();
        }
        no_replace.assert();
    }

    #[test]
    fn only_the_winning_device_can_pin_a_concurrent_creation() {
        use std::sync::{Barrier, OnceLock};
        let disk = OnceLock::<Vec<u8>>::new();
        let ready = Barrier::new(2);
        let agent = Uuid::new_v4();
        let account = Uuid::new_v4();
        let devices = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
        let results = std::thread::scope(|scope| {
            devices
                .each_ref()
                .map(|device| {
                    scope.spawn(|| {
                        let mut first_read = true;
                        provision(device.path(), &audit(account, json!([])), agent, |body| {
                            if let Some(bytes) = body {
                                disk.set(bytes).map_err(|_| Error::RefusedKeySet)?;
                                return Ok(None);
                            }
                            if first_read {
                                first_read = false;
                                ready.wait();
                                return Ok(None);
                            }
                            Ok(disk.get().cloned())
                        })
                    })
                })
                .map(|thread| thread.join().unwrap())
        });
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        let public = decode(disk.get().unwrap(), agent).unwrap().public();
        for (device, result) in devices.iter().zip(results) {
            let pin = pinned(device.path(), account, agent).unwrap();
            assert_eq!(pin.as_ref(), result.is_ok().then_some(&public));
        }
    }

    #[test]
    fn interrupted_readback_promotes_only_the_original_public_identity() {
        let home = tempfile::tempdir().unwrap();
        let agent = Uuid::new_v4();
        let account = Uuid::new_v4();
        let roster = audit(account, json!([]));
        let mut disk = None;
        let interrupted = provision(home.path(), &roster, agent, |body| {
            if let Some(data) = body {
                disk = Some(data);
            } else if disk.is_some() {
                return Err(Error::Custody("readback interrupted".into()));
            }
            Ok(None)
        });
        assert!(interrupted.is_err());
        assert!(pinned(home.path(), account, agent).unwrap().is_none());
        let original = disk.unwrap();
        let public = decode(&original, agent).unwrap().public();
        let pending = custody::read_if_present(&pin_path(home.path(), account, agent))
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&pending).unwrap(),
            json!({"pending":public})
        );
        assert!(serde_json::from_slice::<KeySetPublic>(&pending).is_err());
        let other = mint(agent).unwrap();
        assert!(provision(home.path(), &roster, agent, |body| {
            assert!(body.is_none());
            Ok(Some(other.clone()))
        })
        .is_err());
        assert!(pinned(home.path(), account, agent).unwrap().is_none());
        provision(home.path(), &roster, agent, |body| {
            assert!(body.is_none());
            Ok(Some(original.clone()))
        })
        .unwrap();
        assert_eq!(pinned(home.path(), account, agent).unwrap(), Some(public));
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
