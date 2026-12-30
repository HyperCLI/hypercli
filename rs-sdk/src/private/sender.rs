// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Durable outbound positions for holders with persistent signing identities.
//! The stable per-session, per-kid lock spans reservation and submission.
//! An epoch advance supersedes the older stream; a late writer cannot revive it.

use crate::private::{b64, custody, receiver::RECORD_BUDGET, Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::File;
use std::path::{Path, PathBuf};

/// Exclusive submission slot. Keep it through the transport write, then drop
/// immediately, before awaiting any turn result. Dropping never refunds an idx.
#[derive(Debug)]
#[must_use]
pub struct Reservation {
    _lock: File,
    idx: u64,
}

impl Reservation {
    /// The position committed to disk for this attempt.
    #[must_use]
    pub fn idx(&self) -> u64 {
        self.idx
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Position {
    epoch: u32,
    next_idx: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Legacy {
    version: u32,
    #[serde(deserialize_with = "legacy_sessions")]
    sessions: BTreeMap<u128, Position>,
}

// A plain map decoder silently keeps the last duplicate. Reject ambiguous
// legacy positions, including two textual aliases of the same UUID.
fn legacy_sessions<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<BTreeMap<u128, Position>, D::Error> {
    use serde::de::{Error as _, MapAccess, Visitor};
    struct Sessions;
    impl<'de> Visitor<'de> for Sessions {
        type Value = BTreeMap<u128, Position>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("private session UUIDs and positions")
        }

        fn visit_map<A: MapAccess<'de>>(
            self,
            mut map: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            let mut rows = BTreeMap::new();
            while let Some((id, position)) = map.next_entry::<String, Position>()? {
                let hex = id.replace('-', "");
                if hex.len() != 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(A::Error::custom("invalid session UUID"));
                }
                let uuid = u128::from_str_radix(&hex, 16).map_err(A::Error::custom)?;
                if rows.insert(uuid, position).is_some() {
                    return Err(A::Error::custom("duplicate session UUID"));
                }
            }
            Ok(rows)
        }
    }
    deserializer.deserialize_map(Sessions)
}

fn invalid() -> Error {
    Error::Custody("invalid private sender state".into())
}

fn stream_path(dir: &Path, uuid: [u8; 16], kid: &str) -> Result<PathBuf> {
    let bytes: [u8; 32] = b64::decode(kid)?.try_into().map_err(|_| invalid())?;
    // Hex avoids case-folding different base64url kids on Windows and macOS.
    let mut name = format!("private-{:032x}-", u128::from_be_bytes(uuid));
    for byte in bytes {
        use std::fmt::Write;
        write!(name, "{byte:02x}").expect("writing to a String");
    }
    Ok(dir.join(name).with_extension("json"))
}

// v1 has no sender identity. Its matching position is a conservative floor
// for each signer, never a reason to lower a native reservation. Leave the
// original file intact; older writers do not participate in this lock.
fn legacy_position(dir: &Path, uuid: [u8; 16]) -> Result<Option<Position>> {
    let Some(bytes) = custody::read_if_present(&dir.join("private-sessions.json"))? else {
        return Ok(None);
    };
    let mut legacy: Legacy = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if legacy.version != 1 {
        return Err(invalid());
    }
    Ok(legacy.sessions.remove(&u128::from_be_bytes(uuid)))
}

fn next(dir: &Path, path: &Path, lock: &File, uuid: [u8; 16], epoch: u32) -> Result<u64> {
    if crate::private::bag::check_epoch(epoch).is_err() {
        return Err(invalid());
    }
    let state = custody::read_if_present(path)?;
    // A nonempty lock file witnesses a previously committed stream. Never
    // silently initialize it again if the position file alone disappears.
    match lock.metadata().map_err(|_| invalid())?.len() {
        0 => {}
        1 if state.is_some() => {}
        _ => return Err(invalid()),
    }
    let stored: Option<Position> = state
        .as_deref()
        .map(serde_json::from_slice)
        .transpose()
        .map_err(|_| invalid())?;
    if stored
        .as_ref()
        .is_some_and(|position| position.next_idx == 0)
    {
        return Err(invalid());
    }
    let mut floor = 0;
    for position in [stored, legacy_position(dir, uuid)?].into_iter().flatten() {
        if crate::private::bag::check_epoch(position.epoch).is_err()
            || position.next_idx > RECORD_BUDGET
        {
            return Err(invalid());
        }
        if position.epoch > epoch {
            return Err(Error::Fenced);
        }
        if position.epoch == epoch {
            floor = floor.max(position.next_idx);
        }
    }
    Ok(floor)
}

/// Reserve before sealing. This waits for the previous submission on this
/// stream; run on a blocking thread when the caller uses an async executor.
///
/// # Errors
/// Refuses malformed state, stale epochs, exhaustion and failed persistence.
pub fn reserve(dir: &Path, uuid: [u8; 16], epoch: u32, kid: &str) -> Result<Reservation> {
    let path = stream_path(dir, uuid, kid)?;
    let lock = custody::sender_lock(&path.with_extension("lock"))?;
    let idx = next(dir, &path, &lock, uuid, epoch)?;
    if idx >= RECORD_BUDGET {
        return Err(Error::Budget);
    }
    let position = Position {
        epoch,
        next_idx: idx + 1,
    };
    custody::write_secret_bytes(&path, &serde_json::to_vec(&position)?)?;
    if lock.metadata().map_err(|_| invalid())?.len() == 0 {
        lock.set_len(1)
            .and_then(|()| lock.sync_all())
            .map_err(|_| Error::Custody("sender initialization failed".into()))?;
    }
    #[cfg(unix)]
    custody::sync_directory(dir)?;
    Ok(Reservation { _lock: lock, idx })
}

#[cfg(test)]
mod tests;
