// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
#![cfg(feature = "private-sessions")]
//! Read the custody envelope independently of the current writer, then
//! use both restored key halves and the persisted view through the
//! public operations.

use hypercli_sdk::private::secrecy::ExposeSecret;
use hypercli_sdk::private::{b64, bag, custody, keys, ops, record, sign, Error};
use serde_json::json;
use std::fs;

fn fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    }
    dir
}

#[test]
fn view_update_preserves_registration_and_access_to_existing_wraps() {
    let dir = fixture();
    let path = dir.path().canonicalize().unwrap().join("device.json");
    let device = keys::key_set_from_seeds([1; 32], [2; 32]);
    let public = device.public();
    let wrapper = keys::key_set_from_seeds([3; 32], [4; 32]);
    let signer = wrapper.public();
    let original = json!({
        "version": 1, "sig_sk": b64::encode(&[1; 32]), "wrap_sk": b64::encode(&[2; 32]),
        "view": {"members": [signer.sig_kid], "p0_generation": 7, "p0_kid": null}
    });
    custody::write_secret_bytes(&path, &serde_json::to_vec(&original).unwrap()).unwrap();

    let session = ops::SessionContext {
        session_uuid: [5; 16],
        wire_session_id: "fixture".into(),
        epoch: 3,
    };
    let epoch_key = record::EpochKey::mint().unwrap();
    let sk = epoch_key.sk().unwrap();
    let rows =
        ops::wrap_session_key_for_view(&wrapper, &session, &sk, std::slice::from_ref(&public), 1)
            .unwrap();
    let (loaded, mut view) = custody::load_key_set(&path).unwrap();
    assert_eq!(loaded.public(), public);
    assert!(matches!(
        view.observe_p0(6, None),
        Err(Error::GenerationRegression)
    ));
    let (_, recovery) = ops::bootstrap_p0_after(view.p0_generation).unwrap();
    view.observe_p0(recovery.p0_generation, recovery.p0_kid)
        .unwrap();
    custody::save_key_set(&path, &loaded, &view).unwrap();
    drop(loaded);

    let (restored, pinned) = custody::load_key_set(&path).unwrap();
    assert_eq!(pinned, view);
    assert_eq!(pinned.p0_generation, 8);
    assert!(pinned.p0_kid.is_some());
    let row = bag::first_for_recipient(&rows, &restored.public().wrap_kid).unwrap();
    assert!(pinned.accepts(&row.wrapped_by));
    let wrapper_pk = wrapper.signing_key().verifying_key().to_bytes();
    bag::verify_stanza(row, &wrapper_pk, &session.session_uuid, session.epoch).unwrap();
    let opened = ops::open_own_session_key(row, &restored, &session).unwrap();
    assert!(opened.expose_secret() == sk.expose_secret());
    ops::confirm_epoch_key(&opened, &epoch_key.pk()).unwrap();
    let proof = ops::sign_proof_of_possession(&restored).unwrap();
    let sig = b64::decode(&proof).unwrap().try_into().unwrap();
    let pk = device.signing_key().verifying_key().to_bytes();
    let wrap = b64::decode(&public.wrap_pk).unwrap();
    sign::verify_strict(&pk, &sig, &ops::pop_message(&pk, &wrap)).unwrap();
}

#[test]
fn incomplete_view_is_neither_a_new_device_nor_an_empty_view() {
    let dir = fixture();
    let path = dir.path().canonicalize().unwrap().join("device.json");
    let incomplete = json!({
        "version": 1, "sig_sk": b64::encode(&[1; 32]), "wrap_sk": b64::encode(&[2; 32]),
        "view": {"members": [], "p0_kid": null}
    });
    let bytes = serde_json::to_vec(&incomplete).unwrap();
    custody::write_secret_bytes(&path, &bytes).unwrap();
    assert!(matches!(
        custody::load_key_set_if_present(&path),
        Err(Error::Custody(_))
    ));
    assert!(custody::mint_device_key_set(&path).is_err());
    assert!(fs::read(path).unwrap() == bytes);
}
