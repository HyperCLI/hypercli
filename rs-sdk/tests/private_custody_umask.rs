// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
#![cfg(feature = "private-sessions")]
//! Keep this test alone in its binary: umask is process-wide.
#![cfg(unix)]

use hypercli_sdk::private::custody::{ensure_private_directory, write_secret_bytes};
use hypercli_sdk::private::{b64, sender};
use std::os::unix::fs::{MetadataExt, PermissionsExt};

#[test]
fn directory_creation_respects_umask_without_repairing_permissions() {
    // The test harness itself may have inherited a mask removing owner access.
    let inherited = unsafe { libc::umask(0o077) };
    let root = tempfile::tempdir();
    unsafe { libc::umask(inherited) };
    let root = root.unwrap();
    let kid = b64::encode(&[0; 32]);
    for mask in [
        0o000_u16, 0o022, 0o027, 0o077, 0o177, 0o277, 0o377, 0o477, 0o577, 0o677, 0o777,
    ] {
        let parent = root.path().join(format!("{mask:04o}"));
        let nested = parent.join("nested");
        let ordinary = mask & 0o700 == 0;
        let fresh = root.path().join(format!("write-{mask:04o}"));
        let path = fresh.join("nested").join("keys.json");
        // Use the already accessible root to isolate file creation from mkdir.
        let uuid = u128::from(mask).to_be_bytes();
        let reserve = || sender::reserve(root.path(), uuid, 1, &kid);
        let previous = unsafe { libc::umask(mask.into()) };
        let result = ensure_private_directory(if ordinary { &nested } else { &parent });
        let write = write_secret_bytes(&path, b"fixture");
        let first = reserve();
        unsafe { libc::umask(previous) };

        assert_eq!(first.unwrap().idx(), 0);
        let lock = root
            .path()
            .join(format!("private-{mask:032x}-{:064x}.lock", 0));
        let created = lock.metadata().unwrap();
        assert_eq!(created.mode() & 0o777, 0o600, "umask {mask:04o}");
        assert_eq!(reserve().unwrap().idx(), 1);
        std::fs::set_permissions(&lock, std::fs::Permissions::from_mode(0o640)).unwrap();
        assert_eq!(reserve().unwrap().idx(), 2);
        let reopened = lock.metadata().unwrap();
        assert_eq!(reopened.mode() & 0o777, 0o640);
        assert_eq!(reopened.ino(), created.ino());
        assert_eq!(reopened.len(), 1);
        std::fs::set_permissions(&lock, std::fs::Permissions::from_mode(0o620)).unwrap();
        assert!(reserve().is_err());
        assert_eq!(lock.metadata().unwrap().mode() & 0o777, 0o620);

        let mode = || parent.metadata().unwrap().permissions().mode() & 0o777;
        if ordinary {
            result.unwrap();
            write.unwrap();
            for dir in [&fresh, &fresh.join("nested")] {
                assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o777, 0o700);
            }
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(mode(), 0o700);
            assert_eq!(
                nested.metadata().unwrap().permissions().mode() & 0o777,
                0o700
            );
        } else {
            assert!(write.is_err());
            assert_eq!(
                fresh.metadata().unwrap().permissions().mode() & 0o777,
                0o700 & !u32::from(mask)
            );
            assert_eq!(
                result.err().map(|error| error.kind()),
                Some(std::io::ErrorKind::PermissionDenied),
                "umask {mask:04o}"
            );
            assert_eq!(mode(), 0o700 & !u32::from(mask));
            if mask == 0o277 {
                ensure_private_directory(&parent).unwrap();
                assert_eq!(mode(), 0o500, "existing directory must stay read-only");
            }
        }
    }
}
