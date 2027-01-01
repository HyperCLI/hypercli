// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Versioned, atomic device custody. The envelope contains device keys
//! and the pinned view. Never persist an epoch secret.
//!
//! Read discipline (unix): `O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC`, then
//! **descriptor** validation — uid-owned, mode 0600, nlink 1: "a hostile
//! existing file is a refusal, not a reason to recreate over it". Write
//! discipline: unique-tmp + fsync + rename with 0700 dirs / 0600 files,
//! refusing unsupported custody versions.

use crate::private::{keys::KeySetPrivate, view::PinnedView, Error, Result};
use rand_core::{OsRng, RngCore};
use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;

#[cfg(unix)]
#[path = "custody/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "custody/windows.rs"]
mod platform;
#[cfg(not(any(unix, windows)))]
compile_error!("custody requires native filesystem access controls");
use platform::Directory;
#[cfg(windows)]
pub use platform::{open_private_reader, PrivateAppendFile};

/// Prepare the custody parent before another writer creates its first entry.
/// Existing directories are validated without changing their permissions.
///
/// # Errors
/// Refuses unsafe parents and failed directory creation.
pub fn ensure_private_directory(path: &Path) -> io::Result<()> {
    Directory::open(path, true).map(drop)
}

/// A persistent lock opened without truncation. Windows already holds the
/// exclusive handle; Unix callers must acquire the kernel lock before writing.
#[derive(Debug)]
#[non_exhaustive]
pub struct LockFile {
    /// Validated read/write handle for both PID diagnostics and updates.
    pub file: File,
    /// Only the exclusive creator may initialize Unix permissions.
    #[cfg(unix)]
    pub created: bool,
}

/// Open a nonsecret lock relative to its validated parent, creating it if absent.
///
/// # Errors
/// Refuses unsafe directories, linked or unowned files, and failed opens.
pub fn open_lock_file(path: &Path) -> io::Result<LockFile> {
    let (parent, name) = parts(path).map_err(|_| io::ErrorKind::InvalidInput)?;
    Directory::open(parent, true)?.open_lock(name)
}

/// The custody file format version. Unknown versions are refused loudly.
pub const CUSTODY_VERSION: u32 = 1;

/// The persisted custody envelope: the holder's own key set and its
/// pinned view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CustodyFile {
    /// The format version (must equal [`CUSTODY_VERSION`]).
    version: u32,
    /// The signing scalar, base64url.
    sig_sk: String,
    /// The wrapping scalar, base64url.
    wrap_sk: String,
    /// The pinned view persisted beside the keys.
    view: PinnedView,
}

/// Load the private key set and its complete pinned view under the `open_sink` discipline.
///
/// # Errors
/// Refuses unreadable files, unknown versions and malformed scalars.
pub fn load_key_set(path: &Path) -> Result<(KeySetPrivate, PinnedView)> {
    load_key_set_if_present(path)?.ok_or_else(|| Error::Custody("missing custody file".into()))
}

/// Return `None` only for an absent file or parent.
///
/// # Errors
/// An unsafe, unreadable or malformed file is never treated as missing.
pub fn load_key_set_if_present(path: &Path) -> Result<Option<(KeySetPrivate, PinnedView)>> {
    let Some(bytes) = read_if_present(path)? else {
        return Ok(None);
    };
    let file: CustodyFile = serde_json::from_slice(&bytes)
        .map_err(|_| Error::Custody("unparseable custody file".into()))?;
    if file.version != CUSTODY_VERSION {
        return Err(Error::Custody(format!(
            "unknown custody version {}",
            file.version
        )));
    }
    let sig_raw = crate::private::b64::decode(&file.sig_sk)
        .map_err(|_| Error::Custody("sig_sk is not canonical".into()))?;
    let wrap_raw = crate::private::b64::decode(&file.wrap_sk)
        .map_err(|_| Error::Custody("wrap_sk is not canonical".into()))?;
    let wrong_length = |_| Error::Custody("scalars must decode to 32 bytes".into());
    let sig = sig_raw.try_into().map_err(wrong_length)?;
    let wrap = wrap_raw.try_into().map_err(wrong_length)?;
    Ok(Some((
        crate::private::keys::key_set_from_seeds(sig, wrap),
        file.view,
    )))
}

/// Persist a key set with the caller's pinned view.
///
/// # Errors
/// Returns a custody error if serialization or the atomic write fails.
pub fn save_key_set(path: &Path, set: &KeySetPrivate, view: &PinnedView) -> Result<()> {
    write_custody(path, &envelope(set, view), true)
}

/// Mint a device identity with an empty pinned view, returning it only after
/// exclusive publication. Reset and view updates use [`save_key_set`] separately.
///
/// # Errors
/// Returns the generation error or a custody error if creation fails.
pub fn mint_device_key_set(path: &Path) -> Result<(KeySetPrivate, PinnedView)> {
    let set = crate::private::keys::generate_key_set()?;
    let view = PinnedView::new();
    create_key_set(path, &set, &view)?;
    Ok((set, view))
}

/// Publish a newly minted key set without replacing any existing entry.
///
/// # Errors
/// Refuses existing entries, including another creator winning the race.
pub fn create_key_set(path: &Path, set: &KeySetPrivate, view: &PinnedView) -> Result<()> {
    write_custody(path, &envelope(set, view), false)
}

fn envelope(set: &KeySetPrivate, view: &PinnedView) -> CustodyFile {
    CustodyFile {
        version: CUSTODY_VERSION,
        sig_sk: crate::private::b64::encode(&set.signing_key().to_bytes()),
        wrap_sk: crate::private::b64::encode(set.wrap_secret_bytes().expose_secret()),
        view: view.clone(),
    }
}

/// Exclusively stage fresh CLI custody bound to one observed generation.
///
/// # Errors
/// Refuses an existing file or failure to durably publish the staged keys.
pub fn stage_cli_keys(
    path: &Path,
    predecessor: &str,
    previous: Option<&str>,
    replace: bool,
) -> Result<()> {
    let set = crate::private::keys::generate_key_set()?;
    let mut record = serde_json::json!(envelope(&set, &PinnedView::new()));
    record["predecessor"] = serde_json::json!(predecessor);
    record["previous"] = serde_json::json!(previous);
    record["replace"] = serde_json::json!(replace);
    let bytes = serde_json::to_vec(&record).map_err(|_| Error::Custody("serialize".into()))?;
    publish(path, false, |file| file.write_all(&bytes))
}

fn write_custody(path: &Path, file: &CustodyFile, replace: bool) -> Result<()> {
    let mut bytes =
        serde_json::to_vec_pretty(file).map_err(|_| Error::Custody("serialize".into()))?;
    bytes.push(b'\n');
    publish(path, replace, |file| file.write_all(&bytes))
}

fn parts(path: &Path) -> Result<(&Path, &OsStr)> {
    let name = path
        .file_name()
        .ok_or_else(|| Error::Custody("invalid file name".into()))?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    Ok((parent, name))
}

fn optional<T>(result: io::Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(Error::Custody("open refused".into())),
    }
}

pub(crate) fn read_if_present(path: &Path) -> Result<Option<Vec<u8>>> {
    read_bounded_if_present(path, usize::MAX)
}

/// Read a private file through its validated handle, or return `None` if absent.
///
/// # Errors
/// Refuses unsafe paths, unreadable files and contents larger than `limit`.
pub fn read_bounded_if_present(path: &Path, limit: usize) -> Result<Option<Vec<u8>>> {
    let (parent, name) = parts(path)?;
    let Some(dir) = optional(Directory::open(parent, false))? else {
        return Ok(None);
    };
    let Some(file) = optional(dir.open_file(name))? else {
        return Ok(None);
    };
    dir.validate(&file)?;
    read_limited(file, limit).map(Some)
}

fn read_limited(file: impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit.saturating_add(1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| Error::Custody("read".into()))?;
    if bytes.len() > limit {
        return Err(Error::Custody("file exceeds size limit".into()));
    }
    Ok(bytes)
}

#[test]
fn oversized_read_stops_after_one_extra_byte() {
    let mut input = io::Cursor::new([0u8; 8192]);
    assert!(read_limited(&mut input, 2048).is_err());
    assert_eq!(input.position(), 2049);
}

/// Keep the lock inode stable across atomic replacements of sender state.
pub(crate) fn sender_lock(path: &Path) -> Result<File> {
    let (parent, name) = parts(path)?;
    let dir = Directory::open(parent, false)
        .map_err(|_| Error::Custody("sender directory refused".into()))?;
    #[cfg(unix)]
    let opened = dir.open_lock(name).and_then(|lock| {
        if lock.created {
            use std::os::unix::fs::PermissionsExt;
            // Restore owner access masked by umask only on our exclusive creation.
            lock.file
                .set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        Ok(lock.file)
    });
    #[cfg(windows)]
    let opened = dir.open_sender_lock(name);
    let file = opened.map_err(|_| Error::Custody("sender lock refused".into()))?;
    file.lock()
        .map_err(|_| Error::Custody("sender lock failed".into()))?;
    Ok(file)
}

/// Flush a private directory after atomic publication.
///
/// # Errors
/// Refuses an unsafe directory or a failed sync.
#[cfg(unix)]
pub fn sync_directory(path: &Path) -> Result<()> {
    Directory::open(path, false)
        .and_then(|dir| dir.sync())
        .map_err(|_| Error::Custody("sender directory sync failed".into()))
}

/// Read from the same handle that passed custody validation.
///
/// # Errors
/// Refuses missing, unsafe or unreadable files.
#[cfg(test)]
fn read_secret_bytes(path: &Path) -> Result<Vec<u8>> {
    read_if_present(path)?.ok_or_else(|| Error::Custody("missing custody file".into()))
}

/// Atomically publish private bytes within a validated directory.
///
/// # Errors
/// Refuses an unsafe destination or failed write, sync or publication.
pub fn write_secret_bytes(path: &Path, bytes: &[u8]) -> Result<()> {
    publish(path, true, |file| file.write_all(bytes))
}

struct Pending<'a> {
    dir: &'a Directory,
    name: String,
    file: File,
    committed: bool,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if !self.committed {
            self.dir.discard(self.name.as_ref(), &self.file);
        }
    }
}

pub(super) fn publish(
    path: &Path,
    replace: bool,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> Result<()> {
    let (parent, name) = parts(path)?;
    let dir =
        Directory::open(parent, true).map_err(|_| Error::Custody("directory refused".into()))?;
    for _ in 0..16 {
        let mut nonce = [0; 16];
        OsRng
            .try_fill_bytes(&mut nonce)
            .map_err(|_| Error::Custody("randomness unavailable".into()))?;
        let tmp = format!(".custody-{:032x}.tmp", u128::from_ne_bytes(nonce));
        let file = match dir.create(tmp.as_ref()) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(Error::Custody("create-new refused".into())),
        };
        let mut pending = Pending {
            dir: &dir,
            name: tmp,
            file,
            committed: false,
        };
        dir.validate_created(&pending.file)?;
        write(&mut pending.file).map_err(|_| Error::Custody("write".into()))?;
        pending
            .file
            .sync_all()
            .map_err(|_| Error::Custody("fsync".into()))?;
        // Never replace an entry we have not been able to open and validate.
        let old = if replace {
            optional(dir.open_file(name))?
        } else {
            None
        };
        let overwrite = if let Some(old) = old {
            dir.validate(&old)?;
            true
        } else {
            false
        };
        dir.commit(pending.name.as_ref(), &pending.file, name, overwrite)
            .map_err(|_| Error::Custody("rename refused".into()))?;
        pending.committed = true;
        return Ok(());
    }
    Err(Error::Custody("temporary name collision".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Only for directories just created by the fixture. Even opening one for
    // reading can fail under an inherited owner mask. Never change global umask here.
    fn prepare_fixture(path: &Path) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(windows)]
        ensure_private_directory(path).unwrap();
    }

    fn private_tempdir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        prepare_fixture(dir.path());
        dir
    }

    // Keep the first-mint race on an absent parent whenever creation can
    // succeed. With owner bits masked, supply a usable parent for the file race.
    fn mint_fixture(name: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = dir.path().metadata().unwrap().permissions().mode();
            prepare_fixture(dir.path());
            if mode & 0o700 != 0o700 {
                fixture_child(dir.path(), name);
            }
        }
        #[cfg(windows)]
        let _ = name;
        dir
    }

    fn fixture_child(parent: &Path, name: &str) -> std::path::PathBuf {
        let path = parent.join(name);
        std::fs::create_dir(&path).unwrap();
        prepare_fixture(&path);
        path
    }

    fn sample() -> CustodyFile {
        CustodyFile {
            version: CUSTODY_VERSION,
            sig_sk: crate::private::b64::encode(&[1u8; 32]),
            wrap_sk: crate::private::b64::encode(&[2u8; 32]),
            view: crate::private::view::PinnedView::new(),
        }
    }

    #[test]
    fn device_mint_persists_the_returned_keys_and_empty_view_once() {
        let directory = mint_fixture("device");
        let path = directory.path().join("device").join("keys.json");
        let (set, view) = mint_device_key_set(&path).unwrap();
        assert_eq!(view, PinnedView::new());
        let before = std::fs::read(&path).unwrap();
        assert!(matches!(mint_device_key_set(&path), Err(Error::Custody(_))));
        assert!(std::fs::read(&path).unwrap() == before);
        let (stored, pinned) = load_key_set(&path).unwrap();
        assert_eq!(stored.public(), set.public());
        assert_eq!(pinned, view);
    }

    #[test]
    fn device_mint_leaves_unreadable_custody_intact() {
        let directory = private_tempdir();
        let path = directory.path().join("keys.json");
        write_secret_bytes(&path, b"malformed").unwrap();
        assert!(matches!(mint_device_key_set(&path), Err(Error::Custody(_))));
        assert_eq!(std::fs::read(&path).unwrap(), b"malformed");
    }

    #[test]
    fn create_only_has_one_winner_and_keeps_the_complete_view() {
        let directory = mint_fixture("new");
        let path = directory.path().join("new").join("keys.json");
        assert!(load_key_set_if_present(&path).unwrap().is_none());
        let barrier = std::sync::Barrier::new(2);
        let create = |id: u8| {
            let set = crate::private::keys::key_set_from_seeds([id; 32], [id + 1; 32]);
            let mut view = PinnedView::new();
            view.observe_p0(id.into(), Some(id.to_string())).unwrap();
            view.add_member(id.to_string());
            barrier.wait();
            create_key_set(&path, &set, &view)
                .ok()
                .map(|()| envelope(&set, &view))
        };
        let winners = std::thread::scope(|s| {
            let first = s.spawn(|| create(1));
            let second = create(3);
            [first.join().unwrap(), second]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
        });
        assert_eq!(winners.len(), 1);
        let (set, view) = load_key_set(&path).unwrap();
        assert_eq!(winners[0], envelope(&set, &view));
        assert_eq!(path.parent().unwrap().read_dir().unwrap().count(), 1);
    }

    #[test]
    fn partial_write_is_inside_the_parent_and_removed_on_error() {
        let root = private_tempdir();
        let parent = fixture_child(root.path(), "state");
        let path = parent.join("keys.json");
        write_secret_bytes(&path, b"old").unwrap();
        let result = publish(&path, true, |file| {
            file.write_all(b"partial")?;
            assert_eq!(parent.read_dir().unwrap().count(), 2);
            assert_eq!(root.path().read_dir().unwrap().count(), 1);
            Err(io::Error::other("injected write failure"))
        });
        assert!(matches!(result, Err(Error::Custody(message)) if message == "write"));
        assert_eq!(parent.read_dir().unwrap().count(), 1);
        assert_eq!(read_secret_bytes(&path).unwrap(), b"old");
    }

    #[test]
    fn refuses_linked_destination_without_replacing_it() {
        let directory = private_tempdir();
        let path = directory.path().join("keys.json");
        let alias = directory.path().join("alias");
        write_secret_bytes(&path, b"original").unwrap();
        std::fs::hard_link(&path, &alias).unwrap();
        assert!(read_secret_bytes(&path).is_err());
        assert!(write_secret_bytes(&path, b"replacement").is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"original");
    }

    #[test]
    fn failed_publication_leaves_no_sibling_or_staging_file() {
        let root = private_tempdir();
        let parent = fixture_child(root.path(), "state");
        let path = fixture_child(&parent, "keys.json");
        assert!(write_secret_bytes(&path, b"test").is_err());
        assert_eq!(root.path().read_dir().unwrap().count(), 1);
        assert_eq!(parent.read_dir().unwrap().count(), 1);
    }

    #[test]
    fn custody_round_trips_under_discipline() {
        let directory = private_tempdir();
        let path = directory.path().join("keys.json");
        let mut file = sample();
        file.view.observe_p0(7, Some("owner".into())).unwrap();
        file.view.add_member("member".into());
        let compact = serde_json::to_vec(&file).expect("legacy JSON");
        write_secret_bytes(&path, &compact).expect("legacy write");
        let (set, view) = load_key_set(&path).expect("legacy read");
        assert_eq!(view, file.view);
        save_key_set(&path, &set, &view).expect("write");
        let text = std::fs::read_to_string(&path).expect("JSON");
        assert!(text.contains("\n  \"sig_sk\": "));
        assert!(text.contains("\n  \"wrap_sk\": "));
        assert!(text.ends_with("\n}\n"));
        let back: CustodyFile = serde_json::from_str(&text).expect("read");
        assert_eq!(back, file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                path.metadata().unwrap().permissions().mode() & 0o7777,
                0o600
            );
        }
    }

    #[test]
    fn malformed_scalars_are_refused() {
        let directory = private_tempdir();
        let path = directory.path().join("keys.json");
        for invalid in [
            String::from("!"),
            crate::private::b64::encode(&[0; 31]),
            crate::private::b64::encode(&[0; 33]),
        ] {
            for file in [
                CustodyFile {
                    sig_sk: invalid.clone(),
                    ..sample()
                },
                CustodyFile {
                    wrap_sk: invalid,
                    ..sample()
                },
            ] {
                write_custody(&path, &file, true).unwrap();
                assert!(matches!(load_key_set(&path), Err(Error::Custody(_))));
            }
        }
    }

    #[test]
    fn unknown_versions_refused_loudly() {
        let directory = private_tempdir();
        let path = directory.path().join("keys.json");
        let mut file = sample();
        file.version = 99;
        write_custody(&path, &file, true).expect("write");
        assert!(matches!(load_key_set(&path), Err(Error::Custody(_))));
    }

    #[cfg(unix)]
    #[test]
    fn existing_parent_modes_are_preserved() {
        use std::os::unix::fs::PermissionsExt;
        let root = private_tempdir();
        let parent = root.path();
        let path = parent.join("keys.json");
        write_secret_bytes(&path, b"old").unwrap();
        let mode = || parent.metadata().unwrap().permissions().mode() & 0o777;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o755)).unwrap();
        write_secret_bytes(&path, b"new").unwrap();
        assert_eq!(mode(), 0o755);
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o770)).unwrap();
        assert!(write_secret_bytes(&path, b"bad").is_err());
        assert!(read_secret_bytes(&path).is_err());
        assert_eq!(mode(), 0o770);
        assert_eq!(std::fs::read(path).unwrap(), b"new");
    }

    #[cfg(unix)]
    #[test]
    fn dangling_links_and_linked_parents_are_never_missing() {
        use std::os::unix::fs::symlink;
        let root = private_tempdir();
        let link = root.path().join("link");
        symlink(root.path().join("absent"), &link).unwrap();
        let alias = root.path().join("alias");
        symlink(root.path(), &alias).unwrap();
        for path in [link, alias.join("nested").join("key")] {
            assert!(load_key_set_if_present(&path).is_err());
            assert!(write_secret_bytes(&path, b"bad").is_err());
        }
        assert_eq!(root.path().read_dir().unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn wrong_permissions_refused() {
        use std::os::unix::fs::PermissionsExt;
        let directory = private_tempdir();
        let path = directory.path().join("keys.json");
        let file = sample();
        write_custody(&path, &file, true).expect("write");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        assert!(
            matches!(load_key_set(&path), Err(Error::Custody(_))),
            "mode 0644 is a refusal"
        );
        assert!(write_secret_bytes(&path, b"bad").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_refused() {
        let directory = private_tempdir();
        let real = directory.path().join("real.json");
        let file = sample();
        write_custody(&real, &file, true).expect("write");
        let link = directory.path().join("keys.json");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");
        assert!(
            matches!(load_key_set(&link), Err(Error::Custody(_))),
            "a hostile symlink is a refusal"
        );
    }
}
