#![cfg(feature = "private-sessions")]

use hypercli_sdk::private::{
    keys::{self, KeySetPrivate},
    ops,
    registry::{Audit, Registry},
    PinnedView,
};
use serde_json::{json, Value};
use uuid::Uuid;

#[test]
fn agent_keys_require_explicit_recipient_and_cannot_authorize() {
    use hypercli_sdk::private::session::{Change, Keybag};
    let a = keys::generate_key_set().unwrap();
    let b = keys::generate_key_set().unwrap();
    let uid = Uuid::new_v4();
    let id = Uuid::new_v4();
    let session_id = Uuid::new_v4();
    let mut agent = device(&b, uid);
    agent["kind"] = json!("agent");
    agent["agent_id"] = json!(id);
    let audit: Audit = serde_json::from_value(json!({"account":Uuid::new_v4(),
        "generations":[{"uid":uid,"generation":1,"invalidated_at":null}],
        "key_sets":[device(&a,uid),agent],"pairing_admissions":[]}))
    .unwrap();
    let pins = PinnedView::new();
    assert!(audit.resolve(&b, &pins, None, None).is_err());
    let bag = Keybag::parse(
        session_id,
        &json!({"sessionId":session_id,"enc_v":2,"epoch":1,"state":"key_missing","stanzas":[]}),
    )
    .unwrap();
    assert!(bag
        .prepare(
            &a,
            &pins,
            &audit,
            Change::First,
            &[a.public(), b.public()],
            0
        )
        .is_err());
    let public = b.public();
    let approval = [(id, public.wrap_kid.as_str())];
    assert!(audit
        .agent_recipient(Uuid::new_v4(), &public.wrap_kid)
        .is_err());
    assert!(audit.agent_recipient(id, &a.public().wrap_kid).is_err());
    let first = bag
        .prepare(&a, &pins, &audit, Change::First, &[a.public()], 0)
        .unwrap();
    let mut published = first.preview();
    published["sessionId"] = json!(session_id);
    let bag = Keybag::parse(session_id, &published).unwrap();
    for change in [Change::Admit, Change::Rotate] {
        let ordinary = if change == Change::Admit {
            vec![]
        } else {
            vec![a.public()]
        };
        let write = bag
            .prepare_with_agents(&a, &pins, &audit, change, &ordinary, &approval, 1)
            .unwrap();
        assert_eq!(
            write.preview()["stanzas"][ordinary.len()]["recipient_kid"],
            public.wrap_kid
        );
    }
    let context = bag.context();
    let key = bag.unlock(&a, &pins, &audit).unwrap();
    let update = json!({"agentId":id,"sessionUpdate":"agent_message_chunk"});
    let sealed = ops::encrypt_item_final(
        &key,
        &context,
        &b,
        0,
        hypercli_sdk::private::IdentityHalf::from_update(&update),
        &serde_json::to_vec(&update).unwrap(),
    )
    .unwrap();
    let mut history = audit;
    history.key_sets[1].revoked_at = json!("2026-01-01T00:00:00Z");
    assert!(history.agent_recipient(id, &public.wrap_kid).is_err());
    let read = |participant: &str| {
        hypercli_sdk::private::history::open_content_for_participant(
            &key,
            &context,
            &history,
            &sealed.leg,
            &sealed.ciphertext,
            Some(&update),
            Some(participant),
        )
    };
    assert_eq!(
        read(&id.to_string()).unwrap()["signature"],
        "verified-revoked"
    );
    assert!(read(&uid.to_string()).is_err());
    assert!(read(&session_id.to_string()).is_err());
}

#[test]
fn session_grants_and_history_use_independent_authorization() {
    use hypercli_sdk::private::{
        history,
        session::{Change, Keybag},
        IdentityHalf, LEG_META_KEY,
    };
    let a = keys::generate_key_set().unwrap();
    let b = keys::generate_key_set().unwrap();
    let uid = Uuid::new_v4();
    let id = Uuid::new_v4();
    let mut snapshot = json!({"account":Uuid::new_v4(),"generations":[{"uid":uid,"generation":1,"invalidated_at":null}],
        "key_sets":[device(&a,uid),device(&b,uid)],"pairing_admissions":[approval(&a,&b)]});
    let audit: Audit = serde_json::from_value(snapshot.clone()).unwrap();
    let pins = PinnedView::new();
    let missing = Keybag::parse(
        id,
        &json!({"sessionId":id,"enc_v":2,"epoch":1,"state":"key_missing","stanzas":[]}),
    )
    .unwrap();
    let first = missing
        .prepare(&a, &pins, &audit, Change::First, &[a.public()], 0)
        .unwrap();
    let mut published = first.preview();
    published["sessionId"] = json!(id);
    let bag = Keybag::parse(id, &published).unwrap();
    first.confirm(&bag).unwrap();
    assert_eq!(bag.stanzas().len(), 1);
    assert!(bag.unlock(&b, &pins, &audit).is_err());
    let add = bag
        .prepare(&a, &pins, &audit, Change::Admit, &[b.public()], 1)
        .unwrap();
    assert!(add.body().get("enc_pk").is_none());
    assert!(add.confirm(&bag).is_err());
    published["stanzas"]
        .as_array_mut()
        .unwrap()
        .push(add.preview()["stanzas"][0].clone());
    let both = Keybag::parse(id, &published).unwrap();
    add.confirm(&both).unwrap();
    let key = both.unlock(&b, &pins, &audit).unwrap();
    snapshot["pairing_admissions"][0]["admission_sig"] = Value::Null;
    let unsigned = serde_json::from_value(snapshot).unwrap();
    assert!(both.unlock(&b, &pins, &unsigned).is_err());
    let rotated = both
        .prepare(&b, &pins, &audit, Change::Rotate, &[b.public()], 2)
        .unwrap();
    assert_eq!(rotated.epoch(), 2);
    assert_ne!(rotated.preview()["enc_pk"], published["enc_pk"]);
    let context = both.context();
    let sealed = ops::encrypt_user_turn(
        &key,
        &context,
        &a,
        0,
        IdentityHalf::default(),
        br#"[{"type":"text","text":"example"}]"#,
    )
    .unwrap();
    let mut frame = json!({"type":"user_message","_meta":{(LEG_META_KEY):sealed.leg},"params":{
        "sessionId":id,"_meta":{(LEG_META_KEY):sealed.leg},"prompt":[{"type":"text","text":sealed.ciphertext}]}});
    let mut later = rotated.preview();
    later["sessionId"] = json!(id);
    let later = Keybag::parse(id, &later).unwrap();
    let next = later.unlock(&b, &pins, &audit).unwrap();
    let after = later.context();
    let msg = ops::encrypt_user_turn(
        &next,
        &after,
        &b,
        0,
        IdentityHalf::default(),
        br#"[{"type":"text","text":"later"}]"#,
    )
    .unwrap();
    let second = json!({"type":"user_message","_meta":{(LEG_META_KEY):msg.leg},"params":{
        "sessionId":id,"_meta":{(LEG_META_KEY):msg.leg},"prompt":[{"type":"text","text":msg.ciphertext}]}});
    let page:hypercli_sdk::SessionMessagePage=serde_json::from_value(json!({"items":[
        {"seq":2,"role":"user","session_id":id,"acp":second},{"seq":1,"role":"user","session_id":id,"acp":frame}
    ],"has_more":false})).unwrap();
    assert_eq!(history::prior_epochs(&page, id, 2).unwrap(), [1].into());
    assert!(history::prior_epochs(&page, id, 1).is_err());
    assert!(history::prior_epochs(&page, uuid::Uuid::nil(), 2).is_err());
    let mut current =
        std::collections::BTreeMap::from([(2, history::Reader::new(&next, &after, &audit))]);
    assert!(history::open_epochs(&page, id, 2, &mut current).is_err());
    let mut readers = std::collections::BTreeMap::from([
        (2, history::Reader::new(&next, &after, &audit)),
        (1, history::Reader::new(&key, &context, &audit)),
    ]);
    let verified = history::open_epochs(&page, id, 2, &mut readers).unwrap();
    assert_eq!(verified[&1]["content"][0]["text"], "example");
    assert_eq!(verified[&2]["content"][0]["text"], "later");
    assert!(verified.values().all(|v| v["signature"] == "verified"));
    assert!(history::open_epochs(&page, id, 2, &mut readers).is_err());
    let mut reader = history::Reader::new(&key, &context, &audit);
    let activity = |update: Value| json!({"type":"session/update","params":{"update":update}});
    let stamp = "2026-01-02T03:04:05.321+01:00";
    for update in [
        json!({"sessionUpdate":"session_info_update"}),
        json!({"sessionUpdate":"session_info_update","_meta":{"vendor":"private"}}),
        json!({"sessionUpdate":"session_info_update","updatedAt":stamp,"title":null}),
        json!({"sessionUpdate":"session_info_update","updatedAt":stamp,"future":"private"}),
        json!({"sessionUpdate":"session_info_update","updatedAt":"2026-02-29T03:04:05Z"}),
        json!({"sessionUpdate":"session_info_update","updatedAt":"private"}),
    ] {
        assert!(reader.open(3, &activity(update)).is_err());
    }
    let bare = activity(json!({"sessionUpdate":"session_info_update","updatedAt":stamp}));
    assert!(reader.open(3, &bare).unwrap().is_none());
    assert_eq!(
        reader.open(1, &frame).unwrap().unwrap()["signature"],
        "verified"
    );
    assert!(reader.open(2, &frame).is_err());
    frame["params"]["sessionId"] = json!(Uuid::new_v4());
    assert!(history::Reader::new(&key, &context, &audit)
        .open(1, &frame)
        .is_err());
    published["stanzas"][0]["sig"] = json!("AA");
    assert!(Keybag::parse(id, &published).is_err());
}

fn device(set: &KeySetPrivate, generation: Uuid) -> Value {
    let mut row = json!(set.public());
    row.as_object_mut().unwrap().extend(
        json!({
            "key_set_id": Uuid::new_v4(), "kind":"cli", "runner_id":null,
            "p0":false,"p0_generation":0,"revoked_at":null,"generation_uid":generation
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    row
}

fn approval(a: &KeySetPrivate, b: &KeySetPrivate) -> Value {
    let id = Uuid::new_v4();
    let public = b.public();
    let (sig, wrap) = keys::validated_public_bytes(&public.sig_pk, &public.wrap_pk).unwrap();
    let digits = "12345678";
    json!({"pairing_id":id,"admitter_sig_kid":a.public().sig_kid,
        "applicant_sig_kid":public.sig_kid,"applicant_wrap_kid":public.wrap_kid,
        "applicant_sig_pk":public.sig_pk,"applicant_wrap_pk":public.wrap_pk,
        "sas_digits":digits,"consumed_at":"2026-01-02T00:00:00Z",
        "admission_sig":ops::sign_pairing_admission(a,id.as_bytes(),digits,&sig,&wrap)})
}

#[test]
fn direct_consumed_pairings_are_bidirectional_and_never_transitive() {
    let [a, b, c] = std::array::from_fn(|_| keys::generate_key_set().unwrap());
    let account = Uuid::new_v4();
    let uid = Uuid::new_v4();
    let snapshot = json!({"account":account,
        "generations":[{"uid":uid,"generation":1,"invalidated_at":null}],
        "key_sets":[device(&a,uid),device(&b,uid),device(&c,uid)],
        "pairing_admissions":[approval(&a,&b),approval(&b,&c)]});
    let saved = PinnedView::new();
    let audit: Audit = serde_json::from_value(snapshot.clone()).unwrap();
    let resolve = |audit: &Audit, holder: &KeySetPrivate| {
        audit.resolve(holder, &saved, Some(account), Some(uid))
    };
    let pins = resolve(&audit, &a).unwrap();
    assert!(pins.accepts(&b.public().sig_kid));
    assert!(!pins.accepts(&c.public().sig_kid));
    assert!(resolve(&audit, &b).unwrap().accepts(&a.public().sig_kid));
    assert!(saved.members.is_empty());
    assert!(audit
        .resolve(&a, &saved, Some(Uuid::new_v4()), None)
        .is_err());
    assert!(audit
        .resolve(&a, &saved, None, Some(Uuid::new_v4()))
        .is_err());
    for (field, value) in [
        ("admission_sig", Value::Null),
        ("admission_sig", json!("invalid")),
        ("consumed_at", Value::Null),
        ("consumed_at", json!("bad")),
        ("sas_digits", json!("87654321")),
        ("pairing_id", json!(Uuid::new_v4())),
        ("applicant_wrap_pk", json!(c.public().wrap_pk)),
        ("applicant_sig_kid", json!(c.public().sig_kid)),
    ] {
        let mut bad = snapshot.clone();
        bad["pairing_admissions"][0][field] = value;
        let view = serde_json::from_value(bad).unwrap();
        assert!(resolve(&view, &a).unwrap().members.is_empty(), "{field}");
    }
    for (field, value) in [
        ("generation_uid", json!(Uuid::new_v4())),
        ("revoked_at", json!("2026-01-03T00:00:00Z")),
        ("kind", json!("runner")),
    ] {
        let mut bad = snapshot.clone();
        bad["key_sets"][1][field] = value;
        assert!(resolve(&serde_json::from_value(bad).unwrap(), &a)
            .unwrap()
            .members
            .is_empty());
    }
    let mut duplicate = snapshot.clone();
    duplicate["pairing_admissions"][1] = approval(&c, &b);
    assert!(
        resolve(&serde_json::from_value(duplicate.clone()).unwrap(), &a)
            .unwrap()
            .members
            .is_empty()
    );
    duplicate["pairing_admissions"][1] = snapshot["pairing_admissions"][0].clone();
    assert!(resolve(&serde_json::from_value(duplicate).unwrap(), &a)
        .unwrap()
        .members
        .is_empty());
}

#[test]
fn first_use_accepts_only_pristine_history_or_the_exact_live_holder() {
    let uid = Uuid::new_v4();
    let set = keys::generate_key_set().unwrap();
    let local = set.public();
    let mut view = json!({"account":Uuid::new_v4(),"generations":[],"key_sets":[],
        "pairing_admissions":[],"pairing_intents":[{"pairing_id":Uuid::new_v4()}]});
    let audit = |v: &Value| serde_json::from_value::<Audit>(v.clone()).unwrap();
    assert!(audit(&view).first_use(None).unwrap().is_none());
    let anchor = json!({"uid":uid,"generation":1,"invalidated_at":null});
    view["generations"] = json!([anchor]);
    let mut ephemeral = device(&set, uid);
    ephemeral["kind"] = json!("agent");
    ephemeral["agent_id"] = json!(Uuid::new_v4());
    view["key_sets"] = json!([ephemeral]);
    assert!(audit(&view).first_use(None).unwrap().is_none());
    view["key_sets"][0]["agent_id"] = Value::Null;
    assert!(audit(&view).first_use(None).is_err());
    view["key_sets"] = json!([]);
    assert!(audit(&view).first_use(Some(&local)).unwrap().is_none());
    for history in [
        json!([anchor, anchor]),
        json!([{"uid":uid,"generation":2,"invalidated_at":null}]),
        json!([{"uid":uid,"generation":1,"invalidated_at":"reset"}]),
    ] {
        let mut bad = view.clone();
        bad["generations"] = history;
        assert!(audit(&bad).first_use(None).is_err());
    }
    view["key_sets"] = json!([device(&set, uid)]);
    for kind in ["cli", "app"] {
        view["key_sets"][0]["kind"] = json!(kind);
        assert!(audit(&view).first_use(Some(&local)).unwrap().is_some());
        assert!(audit(&view).first_use(None).is_err());
    }
    for (field, value) in [
        ("kind", json!("runner")),
        ("revoked_at", json!("revoked")),
        ("generation_uid", json!(Uuid::new_v4())),
        ("wrap_pk", json!("wrong")),
    ] {
        let mut bad = view.clone();
        bad["key_sets"][0][field] = value;
        assert!(audit(&bad).first_use(Some(&local)).is_err());
    }
}

#[test]
fn first_use_registration_requires_exact_readback_even_on_conflict() {
    let set = keys::generate_key_set().unwrap();
    let uid = Uuid::new_v4();
    let mut view = json!({"account":Uuid::new_v4(),"key_sets":[],"pairing_admissions":[],
        "generations":[{"uid":uid,"generation":1,"invalidated_at":null}]});
    let before: Audit = serde_json::from_value(view.clone()).unwrap();
    let row = device(&set, uid);
    for (status, same) in [(200, true), (409, true), (409, false), (200, false)] {
        let mut server = mockito::Server::new();
        let client = Registry::new(server.url().parse().unwrap(), "example".into()).unwrap();
        let post = server
            .mock("POST", "/keys/register")
            .match_body(mockito::Matcher::PartialJson(
                json!({"first_use":true,"kind":"cli"}),
            ))
            .with_status(status)
            .with_body(
                json!({"key_set_id":row["key_set_id"],"generation":1,"p0":false,
                "p0_generation":0,"superseded":[]})
                .to_string(),
            )
            .create();
        view["key_sets"] = json!([if same {
            row.clone()
        } else {
            device(&keys::generate_key_set().unwrap(), uid)
        }]);
        let read = server
            .mock("GET", "/keys")
            .with_body(view.to_string())
            .create();
        assert_eq!(
            client
                .register_initial(&before, &set, "holder", "cli")
                .is_ok(),
            same
        );
        post.assert();
        read.assert();
    }
}

#[test]
fn request_discovery_requires_a_unique_choice_and_does_not_log_error_bodies() {
    let mut server = mockito::Server::new();
    let id = Uuid::new_v4();
    let response = json!({"account":Uuid::new_v4(),"generations":[],"key_sets":[],
        "pairing_admissions":[],"pairing_intents":[{"pairing_id":id,"exchange_line":{}}]});
    let get = server
        .mock("GET", "/keys")
        .with_body(response.to_string())
        .create();
    let client = Registry::new(server.url().parse().unwrap(), "example".into()).unwrap();
    let view = client.audit().unwrap();
    assert_eq!(view.request(None).unwrap()["pairing_id"], id.to_string());
    assert!(view.request(Some(Uuid::new_v4())).is_err());
    let mut several = response;
    several["pairing_intents"]
        .as_array_mut()
        .unwrap()
        .push(json!({"pairing_id":Uuid::new_v4()}));
    let several: Audit = serde_json::from_value(several).unwrap();
    assert!(several.request(None).is_err());
    assert!(several.request(Some(id)).is_ok());
    get.assert();
    let denial = server
        .mock("POST", "/keys/reset")
        .with_status(403)
        .with_body("private marker")
        .create();
    let error = client.reset().unwrap_err().to_string();
    assert!(error.contains("403") && !error.contains("private marker"));
    denial.assert();
}

#[test]
fn dismiss_automatic_intent_once_by_id() {
    let mut server = mockito::Server::new();
    let client = Registry::new(server.url().parse().unwrap(), "example".into()).unwrap();
    assert!(client.dismiss_pairing_intent(Uuid::new_v4()).is_err());
    for (profile, status, valid) in [
        ("8087", 200, true),
        ("8088", 200, true),
        ("8087", 200, false),
        ("8088", 409, false),
        ("8087", 503, false),
    ] {
        let id = Uuid::parse_str(&format!("aaaaaaaa-bbbb-{profile}-8ddd-eeeeeeeeeeee")).unwrap();
        let receipt = if valid { id } else { Uuid::new_v4() };
        let request = server
            .mock("POST", format!("/keys/pairing/{id}/dismiss").as_str())
            .match_body("")
            .with_status(status)
            .with_body(format!(r#"{{"pairing_id":"{receipt}"}}"#))
            .expect(1)
            .create();
        let result = client.dismiss_pairing_intent(id);
        if valid {
            assert_eq!(result.unwrap(), id);
        } else {
            assert!(result.is_err());
        }
        request.assert();
        request.remove();
    }
}
