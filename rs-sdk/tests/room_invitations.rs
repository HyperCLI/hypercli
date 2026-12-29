use hypercli_sdk::{
    deployment_event_from_wire, ClientConfig, DeploymentEvent, GrantResource, HyperCliClient,
    RoomGrantSubject, RoomInvitationEmailStatus, RoomInvitationStatus, RoomMemberTarget,
};
#[path = "support/room_peer.rs"]
mod room_peer;
use mockito::Matcher;
use secrecy::SecretString;
use serde_json::json;
use url::Url;

const ROOM: &str = "11111111-2222-3333-4444-555555555555";
const INVITE: &str = "22222222-2222-3333-4444-555555555555";
const CHILD: &str = "33333333-2222-3333-4444-555555555555";
const MEMBER: &str = "44444444-2222-3333-4444-555555555555";
const GRANT: &str = "55555555-2222-3333-4444-555555555555";

#[test]
fn invitation_access_and_catalog_ticks_have_no_payload() {
    for (kind, expected) in [
        (
            "roomInvitationsChanged",
            DeploymentEvent::RoomInvitationsChanged,
        ),
        ("roomAccessChanged", DeploymentEvent::RoomAccessChanged),
        ("roomCatalogChanged", DeploymentEvent::RoomCatalogChanged),
    ] {
        let tick = json!({"type": kind});
        let event = deployment_event_from_wire(&tick).unwrap().unwrap();
        assert_eq!(event, expected);
        assert_eq!(event.event_type(), kind);
        let extra = json!({"type": kind, "room_id": ROOM});
        assert!(deployment_event_from_wire(&extra).unwrap().is_none());
    }
}

#[test]
fn parent_only_creation_allows_a_null_child() {
    let tick = json!({"type":"roomCreated","room_id":ROOM,"session_id":null});
    assert!(
        matches!(deployment_event_from_wire(&tick).unwrap(),Some(DeploymentEvent::RoomCreated(room)) if room.room_id==ROOM && room.session_id.is_none())
    );
}

#[test]
fn room_title_tick_is_closed_and_carries_identity_only() {
    let tick = json!({"type": "roomSessionTitleChanged", "room_id": ROOM, "session_id": CHILD});
    let event = deployment_event_from_wire(&tick).unwrap().unwrap();
    assert_eq!(event.event_type(), "roomSessionTitleChanged");
    match event {
        DeploymentEvent::RoomSessionTitleChanged(value) => {
            assert_eq!(value.room_id, ROOM);
            assert_eq!(value.session_id, CHILD);
        }
        other => panic!("unexpected event: {other:?}"),
    }
    for malformed in [
        json!({"type": "roomSessionTitleChanged", "room_id": ROOM}),
        json!({"type": "roomSessionTitleChanged", "room_id": ROOM, "session_id": CHILD, "title": "excluded"}),
        json!({"type": "roomSessionTitleChanged", "room_id": "", "session_id": CHILD}),
    ] {
        assert!(deployment_event_from_wire(&malformed).unwrap().is_none());
    }
}

#[test]
fn invitations_require_explicit_recipient_decisions() {
    let server = room_peer::Server::new("fixture");
    let client = HyperCliClient::new(ClientConfig {
        api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
        api_key: SecretString::from("fixture"),
        trace_file: None,
        timeout: None,
    })
    .unwrap();
    let owner = json!({"op":"inviteRoomMember","roomId":ROOM});

    let pending = json!({
        "invitation_id": INVITE, "room_id": ROOM, "session_ids": [CHILD], "status": "pending",
        "created_at": "2026-01-01T00:00:00Z", "expires_at": "2026-01-08T00:00:00Z",
        "email_status": "test_mode", "email_sent": false, "member_grant_id": null
    });
    let page = json!({"invitations": [pending]});
    let create = server
        .mock(owner.clone())
        .match_body(Matcher::Json(
            json!({"email": "guest@example.test", "session_ids": [CHILD]}),
        ))
        .with_status(200)
        .expect(1)
        .with_body(pending.to_string())
        .create();
    let mut mocks = vec![create];
    for path in [
        json!({"op":"listRoomInvitations","roomId":ROOM}),
        json!({"op":"listMyRoomInvitations"}),
    ] {
        mocks.push(server.mock(path).with_body(page.to_string()).create());
    }

    mocks.push(
        server
            .mock(json!({"op":"getRoomInvitation","invitationId":INVITE}))
            .with_body(pending.to_string())
            .create(),
    );
    for (path, status) in [
        (
            json!({"op":"acceptRoomInvitation","invitationId":INVITE}),
            "accepted",
        ),
        (
            json!({"op":"declineRoomInvitation","invitationId":INVITE}),
            "declined",
        ),
        (
            json!({"op":"cancelRoomInvitation","invitationId":INVITE,"roomId":ROOM}),
            "cancelled",
        ),
        (
            json!({"op":"resendRoomInvitation","invitationId":INVITE,"roomId":ROOM}),
            "pending",
        ),
    ] {
        let mut row = pending.clone();
        row["status"] = json!(status);
        if status == "accepted" {
            row["member_grant_id"] = json!(MEMBER);
            row["session_grants"] = json!([{"session_id": CHILD, "grant_id": GRANT}]);
        }
        mocks.push(
            server
                .mock(path.clone())
                .with_body(row.to_string())
                .create(),
        );
    }
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let api = client.rooms();
        let target = RoomMemberTarget::Email(" guest@example.test ".into());
        let row = api.invite_room_member(ROOM, &target, &[CHILD.into()]).await.unwrap();
        assert_eq!(row.status, RoomInvitationStatus::Pending);
        assert_eq!(row.email_status, Some(RoomInvitationEmailStatus::TestMode));
        assert_eq!(api.list_room_invitations(ROOM).await.unwrap().invitations[0], row);
        assert_eq!(api.list_my_room_invitations().await.unwrap().invitations[0], row);
        assert_eq!(api.get_room_invitation(INVITE).await.unwrap(), row);
        assert_eq!(api.resend_room_invitation(ROOM, INVITE).await.unwrap(), row);
        assert_eq!(api.cancel_room_invitation(ROOM, INVITE).await.unwrap().status, RoomInvitationStatus::Cancelled);
        assert_eq!(api.decline_room_invitation(INVITE).await.unwrap().status, RoomInvitationStatus::Declined);
        let accepted = api.accept_room_invitation(INVITE).await.unwrap();
        assert_eq!(accepted.status, RoomInvitationStatus::Accepted);
        assert_eq!(accepted.member_grant_id.as_deref(), Some(MEMBER));
        assert_eq!(accepted.session_grants.unwrap()[0].grant_id, GRANT);
        let subject = RoomGrantSubject { subject_type: "user", subject_id: CHILD, member_grant_id: None };
        let err = api.issue_member(GrantResource::Rooms, ROOM, INVITE, &subject).await.unwrap_err();
        assert!(err.to_string().contains("invite_room_member"));
    });
    for request in mocks {
        request.assert();
    }
}

#[test]
fn mismatched_invitation_receipts_fail_closed() {
    let server = room_peer::Server::new("fixture");
    let client = HyperCliClient::new(ClientConfig {
        api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
        api_key: SecretString::from("fixture"),
        trace_file: None,
        timeout: None,
    })
    .unwrap();
    let owner = json!({"op":"inviteRoomMember","roomId":ROOM});

    let pending = json!({
        "invitation_id": INVITE, "room_id": ROOM, "session_ids": [CHILD], "status": "pending",
        "created_at": "2026-01-01T00:00:00Z", "expires_at": "2026-01-08T00:00:00Z"
    });
    let mut accepted = pending.clone();
    accepted["status"] = json!("accepted");
    accepted["member_grant_id"] = json!(MEMBER);
    accepted["session_grants"] = json!([{"session_id": CHILD, "grant_id": GRANT}]);
    let rt = tokio::runtime::Runtime::new().unwrap();
    let api = client.rooms();
    let target = RoomMemberTarget::UserId(MEMBER.into());
    let duplicate = [CHILD.to_string(), CHILD.replace('-', "")];
    let error = rt.block_on(api.invite_room_member(ROOM, &target, &duplicate)).unwrap_err();
    assert!(error.to_string().contains("Duplicate"));
    for (field, value) in [
        ("room_id", json!(CHILD)), ("status", json!("expired")),
        ("session_ids", json!([])), ("session_ids", json!([ROOM])),
        ("session_ids", json!([CHILD, CHILD])), ("member_grant_id", json!(MEMBER)),
    ] {
        let mut row = pending.clone();
        row[field] = value;
        let mock = server
            .mock(owner.clone())
            .with_body(row.to_string())
            .create();
        assert!(rt
            .block_on(api.invite_room_member(ROOM, &target, &[CHILD.into()]))
            .is_err());
        mock.assert();
    }
    for patch in [
        json!({"status": "pending", "member_grant_id": null, "session_grants": null}),
        json!({"invitation_id": ROOM}), json!({"member_grant_id": null}),
        json!({"session_grants": null}), json!({"session_grants": []}),
        json!({"session_grants": [{"session_id": ROOM, "grant_id": GRANT}]}),
        json!({"session_grants": [{"session_id": CHILD, "grant_id": "invalid"}]}),
        json!({"session_grants": [{"session_id": CHILD, "grant_id": GRANT},
                                 {"session_id": CHILD, "grant_id": ROOM}]}),
        json!({"session_ids": [CHILD, ROOM], "session_grants": [
            {"session_id": CHILD, "grant_id": GRANT}, {"session_id": ROOM, "grant_id": GRANT}]}),
    ] {
        let mut row = accepted.clone();
        row.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        let path = json!({"op":"acceptRoomInvitation","invitationId":INVITE});
        let mock = server
            .mock(path.clone())
            .with_body(row.to_string())
            .create();
        assert!(rt.block_on(api.accept_room_invitation(INVITE)).is_err());
        mock.assert();
    }
    let mut expired = pending;
    expired["status"] = json!("expired");
    for path in [
        json!({"op":"declineRoomInvitation","invitationId":INVITE}),
        json!({"op":"cancelRoomInvitation","invitationId":INVITE,"roomId":ROOM}),
        json!({"op":"resendRoomInvitation","invitationId":INVITE,"roomId":ROOM}),
    ] {
        let mock = server
            .mock(path.clone())
            .with_body(expired.to_string())
            .create();
        let response = if path["op"] == "declineRoomInvitation" {
            rt.block_on(api.decline_room_invitation(INVITE))
        } else if path["op"] == "cancelRoomInvitation" {
            rt.block_on(api.cancel_room_invitation(ROOM, INVITE))
        } else {
            rt.block_on(api.resend_room_invitation(ROOM, INVITE))
        };
        assert!(response.is_err());
        mock.assert();
    }
}
