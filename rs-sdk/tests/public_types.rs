use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::{
    host_access::{HostPresence, HostRuntime},
    ClientConfig, ConnectionListFilters, HyperCliClient, ProxyOptions,
};
use mockito::Server;
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

#[test]
fn integrations_accept_caller_selected_filters_and_proxy_options() {
    let mut server = Server::new();
    let list = server
        .mock("GET", "/integrations/connections?provider=github")
        .with_body(r#"{"connections":{}}"#)
        .create();
    let proxy = server
        .mock("GET", "/integrations/proxy/github/user")
        .match_header("x-hypercli-connection-id", "work")
        .with_header("content-type", "application/json")
        .with_body(r#"{"login":"octocat"}"#)
        .create();
    let client = HyperCliClient::new_with_product_api_base(
        ClientConfig {
            api_base: format!("{}/agents", server.url()).parse().unwrap(),
            api_key: "test-key".into(),
            trace_file: None,
            timeout: None,
        },
        server.url().parse().unwrap(),
    )
    .unwrap();
    let integrations = client.integrations();
    let filters = ConnectionListFilters {
        provider: Some("github"),
        ..Default::default()
    };
    assert!(integrations.list_connections(&filters).unwrap().is_empty());
    let options = ProxyOptions {
        connection_id: Some("work".into()),
        ..Default::default()
    };
    let user = integrations.proxy("github", "user", &options).unwrap();
    assert_eq!(user["login"], "octocat");
    list.assert();
    proxy.assert();
}

#[tokio::test]
async fn runtime_returns_named_host_presence_records() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("ws://{}/ws", listener.local_addr().unwrap());
    let relay = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(socket).await.unwrap();
        let request = ws.next().await.unwrap().unwrap();
        let hello: serde_json::Value = serde_json::from_slice(&request.into_data()).unwrap();
        assert_eq!(hello["type"], "list");
        ws.send(Message::text(
            r#"{"type":"hosts","hosts":[{"handle":"desk","accepts_requests":false}]}"#,
        ))
        .await
        .unwrap();
    });
    let runtime = HostRuntime::new(base.parse().unwrap(), "test-key".into(), "proof".into());
    let hosts: Vec<HostPresence> = runtime.list_hosts().await.unwrap();
    relay.await.unwrap();
    assert_eq!(hosts[0].handle, "desk");
    assert_eq!(hosts[0].accepts_requests, Some(false));
}
