use hypercli_sdk::host_access::wire::*;
use hypercli_sdk::host_access::*;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::cell::RefCell;
use uuid::Uuid;

const ID: &str = "170c172b-f301-4c71-8590-61ae780efbb6";
const EXP: &str = "beb1354b-18d8-47d1-9717-a822b15ab66a";

fn round_trip<T: Serialize + DeserializeOwned>(wire: Value) -> T {
    let value = serde_json::from_value::<T>(wire.clone()).unwrap();
    assert_eq!(serde_json::to_value(&value).unwrap(), wire);
    value
}

struct Recording {
    sent: RefCell<Vec<Value>>,
    reply: Value,
}
impl HostTransport for Recording {
    async fn call(&self, params: Value) -> Result<Value, HostError> {
        self.sent.borrow_mut().push(params);
        Ok(self.reply.clone())
    }
}
fn client(reply: Value) -> HostClient<Recording> {
    HostClient(Recording {
        sent: RefCell::default(),
        reply,
    })
}
fn connect(port: Option<u16>) -> ConnectRequest {
    serde_json::from_value(json!({"host":"workstation","port":5173,"local_port":port})).unwrap()
}
fn exec() -> ExecRequest {
    round_trip(json!({"exposure":EXP,"stdin_base64":"AP8="}))
}

#[tokio::test]
async fn exec_rejects_another_clients_open_before_using_its_ticket() {
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::{accept_async, tungstenite::Message};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    let peer = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(socket).await.unwrap();
        let claim = ws.next().await.unwrap().unwrap();
        let claim: Value = serde_json::from_str(claim.to_text().unwrap()).unwrap();
        assert_eq!(claim["exposure"], EXP);
        let approval = json!({"type":"approved","operation":{"kind":"exec","argv":["demo"],"piped_stdin":true}});
        ws.send(Message::text(approval.to_string())).await.unwrap();
        let open = ws.next().await.unwrap().unwrap();
        let open: Value = serde_json::from_str(open.to_text().unwrap()).unwrap();
        assert_eq!(open["type"], "open");
        assert!(Uuid::parse_str(open["client_id"].as_str().unwrap()).is_ok());
        assert_ne!(open["client_id"], ID);
        let other = json!({"type":"open","client_id":ID,"ticket":"not-ours"});
        ws.send(Message::text(other.to_string())).await.unwrap();
    });
    let runtime = HostRuntime::new(url.parse().unwrap(), "test".into(), "proof".into());
    let result = runtime.exec(exec()).await;
    assert!(
        matches!(result, Err(HostError::Transport(msg)) if msg == "unexpected exec stream reply")
    );
    peer.await.unwrap();
}

#[test]
fn owner_wire_defaults_and_exact_resources() {
    for op in [
        json!({"kind":"connect","port":5173}),
        json!({"kind":"exec","argv":["tool","","-flag","two words"],"cwd":"C:\\work dir",
                      "timeout":7,"piped_stdin":true}),
    ] {
        round_trip::<OwnerCommand>(
            json!({"type":"publish","publisher":ID,"agent":EXP,"operation":op}),
        );
    }
    let minimal: Resource = serde_json::from_value(json!({"kind":"exec","argv":["tool"]})).unwrap();
    assert_eq!(
        serde_json::to_value(minimal).unwrap(),
        json!({"kind":"exec","argv":["tool"],"timeout":30,"piped_stdin":false})
    );
    round_trip::<PublicationReply>(json!({"type":"published","publisher":ID,"exposure":EXP}));
    round_trip::<OwnerCommand>(json!({"type":"withdraw","exposure":EXP}));
    round_trip::<ClaimNotice>(
        json!({"type":"claimed","exposure":EXP,"handle":EXP,"expires_at_ms":1800000000123u64}),
    );
    assert!(serde_json::from_value::<ClaimNotice>(
        json!({"type":"claimed","exposure":EXP,"handle":EXP})
    )
    .is_err());
}

#[test]
fn consumer_lookup_excludes_local_bind_and_input() {
    let id = Uuid::parse_str(ID).unwrap();
    assert_eq!(
        connect(Some(4001)).lookup(id),
        round_trip::<Lookup>(json!({
        "request_id":ID,"name":"workstation","operation":{"kind":"connect","port":5173}}))
    );
    assert_eq!(
        exec().lookup(id),
        round_trip::<Lookup>(json!({"request_id":ID,"exposure":EXP,"kind":"exec_with_stdin"}))
    );
    round_trip::<LookupReply>(json!({"type":"unavailable"}));
    assert!(serde_json::from_value::<LookupReply>(json!({"type":"pending"})).is_err());
}

#[tokio::test]
async fn unpublished_returns_after_one_call_and_never_asks() {
    let host = client(json!({"state":"unavailable"}));
    assert!(matches!(
        host.connect(connect(None)).await,
        Err(HostError::Unavailable)
    ));
    assert_eq!(
        host.exec(exec()).await.unwrap(),
        ExecResult::Failed(ExecFailure::Unavailable {})
    );
    assert_eq!(
        *host.0.sent.borrow(),
        [
            json!({"name":"host_connect","arguments":{"host":"workstation","port":5173}}),
            json!({"name":"host_exec","arguments":{"exposure":EXP,"stdin_base64":"AP8="}})
        ]
    );
}

#[tokio::test]
async fn readiness_checks_endpoint_and_explicit_bound_port() {
    for addr in ["127.0.0.1:49152", "[::1]:49152"] {
        let host = client(json!({"state":"ready","address":addr,"id":ID}));
        for port in [None, Some(49152)] {
            assert!(
                matches!(host.connect(connect(port)).await.unwrap(), ConnectResult::Ready {address,..} if address.port()==49152)
            );
        }
        assert!(matches!(
            host.connect(connect(Some(4001))).await,
            Err(HostError::Endpoint(_))
        ));
    }
    for addr in ["127.0.0.1:0", "0.0.0.0:4001"] {
        assert!(client(json!({"state":"ready","id":ID,"address":addr}))
            .connect(connect(None))
            .await
            .is_err());
    }
}

#[tokio::test]
async fn exec_requires_exit_and_both_binary_channels() {
    let host = client(json!({"stdoutBase64":"AP8=","stderrBase64":"/wA=","exit":7}));
    assert_eq!(
        host.exec(exec()).await.unwrap(),
        ExecResult::Exited {
            stdout: Binary(vec![0, 255]),
            stderr: Binary(vec![255, 0]),
            exit: 7
        }
    );
    for invalid in [
        json!({"ok":true}),
        json!({"exit":0,"stdoutBase64":""}),
        json!({"exit":0,"stdoutBase64":"%%%","stderrBase64":""}),
        json!({"state":"unknown","exit":0}),
    ] {
        assert!(client(invalid).exec(exec()).await.is_err());
    }
}

#[tokio::test]
async fn affirmative_choice_is_separate_from_registration_and_readiness() {
    let host = client(json!({"choice":"approved","request_id":ID,"exposure":EXP}));
    assert!(host.connect(connect(None)).await.is_err());
    assert!(host.exec(exec()).await.is_err());
    assert!(serde_json::from_value::<PublicationReply>(host.0.reply).is_err());
}

#[test]
fn mixed_or_mistyped_fields_do_not_disappear() {
    for invalid in [
        json!({"kind":"connect","port":80,"cwd":"/tmp"}),
        json!({"kind":"connect","port":80,"local_port":81}),
        json!({"kind":"exec","argv":["tool"],"timeout_seconds":4}),
        json!({"kind":"exec","argv":["tool"],"stdin_base64":"AA=="}),
    ] {
        assert!(serde_json::from_value::<Resource>(invalid).is_err());
    }
    for invalid in [
        json!({"exposure":EXP,"argv":["tool"]}),
        json!({"exposure":EXP,"stdin_base64":"%%%"}),
        json!({"exposure":"foreign-name"}),
        json!({"exposure":EXP,"wait":true}),
    ] {
        assert!(serde_json::from_value::<ExecRequest>(invalid).is_err());
    }
    assert!(
        serde_json::from_value::<ConnectRequest>(json!({"host":"workstation","port":0})).is_err()
    );
}
