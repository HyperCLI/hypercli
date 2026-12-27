// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
use super::*;
use crate::private::{aad::IdentityHalf, keys, ops, receiver::ReceiverState, record};

struct SenderHome {
    _root: tempfile::TempDir,
    path: PathBuf,
}

impl SenderHome {
    fn path(&self) -> &Path {
        &self.path
    }
}

fn home() -> SenderHome {
    let root = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    // On Windows a raw temp directory can inherit a different owner. Let
    // custody create the sender directory with its native owner-only policy.
    let path = root.path().join("sender");
    custody::ensure_private_directory(&path).unwrap();
    SenderHome { _root: root, path }
}

#[test]
fn restarted_sender_continues_at_retained_receiver_even_after_an_unsent_reservation() {
    let dir = home();
    let kid = keys::kid(&[1; 32]);
    let context = ops::SessionContext {
        session_uuid: [0xab; 16],
        wire_session_id: "abababab-abab-abab-abab-abababababab".into(),
        epoch: 1,
    };
    let mut receiver = ReceiverState::new(1);
    let key = record::EpochKey::mint().unwrap();
    for expected in [0, 1, 2] {
        let reservation = reserve(dir.path(), context.session_uuid, context.epoch, &kid).unwrap();
        assert_eq!(reservation.idx(), expected);
        if expected == 1 {
            continue;
        }
        let sealed = ops::encrypt_delta(
            &key,
            &context,
            &ops::SenderContext { kid: kid.clone() },
            reservation.idx(),
            IdentityHalf::default(),
            b"[]",
        )
        .unwrap();
        let accepted = receiver.accept(&sealed.leg).unwrap();
        if expected == 2 {
            assert_eq!(accepted, crate::private::receiver::Acceptance::Gapped);
        }
    }
}

#[test]
fn submission_guard_orders_writers_without_blocking_other_streams() {
    let dir = home();
    let kid = keys::kid(&[1; 32]);
    let take = |session, sender: &str| reserve(dir.path(), [session; 16], 1, sender).unwrap();
    let first = take(1, &kid);
    let path = stream_path(dir.path(), [1; 16], &kid).unwrap();
    let probe = File::options()
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))
        .unwrap();
    assert!(matches!(
        probe.try_lock(),
        Err(std::fs::TryLockError::WouldBlock)
    ));
    std::thread::scope(|scope| {
        let waiting = scope.spawn(|| take(1, &kid).idx());
        assert_eq!(take(2, &kid).idx(), 0);
        assert_eq!(take(1, &keys::kid(&[2; 32])).idx(), 0);
        assert!(!waiting.is_finished());
        drop(first);
        assert_eq!(waiting.join().unwrap(), 1);
    });
    assert_eq!(take(1, &kid).idx(), 2);
}

#[test]
fn concurrent_holders_submit_every_position_once_in_order() {
    let dir = home();
    let kid = keys::kid(&[1; 32]);
    let barrier = std::sync::Barrier::new(8);
    let submitted = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                barrier.wait();
                let slot = reserve(dir.path(), [7; 16], 1, &kid).unwrap();
                submitted.lock().unwrap().push(slot.idx());
            });
        }
    });
    assert_eq!(submitted.into_inner().unwrap(), (0..8).collect::<Vec<_>>());
}

#[test]
fn legacy_floor_survives_case_aliases_and_epoch_advance_fences_old_writers() {
    let dir = home();
    let legacy = dir.path().join("private-sessions.json");
    let data = br#"{"version":1,"sessions":{"ABABABAB-ABAB-ABAB-ABAB-ABABABABABAB":{"epoch":3,"nextIdx":9}}}"#;
    custody::write_secret_bytes(&legacy, data).unwrap();
    let kid = keys::kid(&[1; 32]);
    let take = |epoch| reserve(dir.path(), [0xab; 16], epoch, &kid);
    assert!(take(2).is_err());
    assert_eq!(take(3).unwrap().idx(), 9);
    assert_eq!(take(3).unwrap().idx(), 10);
    assert_eq!(take(4).unwrap().idx(), 0);
    assert!(take(3).is_err());
    assert_eq!(take(4).unwrap().idx(), 1);
    assert_eq!(std::fs::read(legacy).unwrap().as_slice(), data);
}

#[test]
fn invalid_or_lost_state_never_rewinds_an_initialized_stream() {
    let dir = home();
    let kid = keys::kid(&[1; 32]);
    let take = || reserve(dir.path(), [1; 16], 1, &kid);
    let legacy = dir.path().join("private-sessions.json");
    for data in [
        r#"{"version":2,"sessions":{}}"#,
        "{",
        r#"{"version":1,"sessions":[]}"#,
        r#"{"version":1,"sessions":{"01010101-0101-0101-0101-010101010101":{"epoch":1,"nextIdx":9},"01010101-0101-0101-0101-010101010101":{"epoch":1,"nextIdx":1}}}"#,
    ] {
        custody::write_secret_bytes(&legacy, data.as_bytes()).unwrap();
        assert!(take().is_err());
    }
    std::fs::remove_file(legacy).unwrap();
    assert_eq!(take().unwrap().idx(), 0);
    let path = stream_path(dir.path(), [1; 16], &kid).unwrap();
    let saved = std::fs::read(&path).unwrap();
    custody::write_secret_bytes(&path, b"{").unwrap();
    assert!(take().is_err());
    assert_eq!(reserve(dir.path(), [2; 16], 1, &kid).unwrap().idx(), 0);
    std::fs::remove_file(&path).unwrap();
    assert!(take().is_err());
    custody::write_secret_bytes(&path, &saved).unwrap();
    assert_eq!(take().unwrap().idx(), 1);
}

#[test]
fn malformed_identity_and_exhaustion_cannot_publish_or_wrap() {
    let dir = home();
    let kid = keys::kid(&[1; 32]);
    let uuid = [1; 16];
    assert!(reserve(dir.path(), uuid, 1, "bad").is_err());
    assert!(reserve(dir.path(), uuid, 0, &kid).is_err());
    let path = stream_path(dir.path(), uuid, &kid).unwrap();
    assert!(!path.exists());
    let state = Position {
        epoch: 1,
        next_idx: RECORD_BUDGET - 1,
    };
    custody::write_secret_bytes(&path, &serde_json::to_vec(&state).unwrap()).unwrap();
    assert_eq!(
        reserve(dir.path(), uuid, 1, &kid).unwrap().idx(),
        RECORD_BUDGET - 1
    );
    assert!(matches!(
        reserve(dir.path(), uuid, 1, &kid),
        Err(Error::Budget)
    ));
    assert_eq!(reserve(dir.path(), uuid, 2, &kid).unwrap().idx(), 0);
}
