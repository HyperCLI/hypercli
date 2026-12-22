use std::time::Duration;

use hypercli_sdk::{
    ClientConfig, CreateRenderRequest, HyperCliClient, HyperCliError, Render, RenderCatalog,
    RenderCatalogFamily, RenderCatalogInput, RenderCatalogOutput, RenderCatalogTemplate,
};
use mockito::{Matcher, Server};
use serde_json::{json, Map};

const CATALOG: &str = "/tenant/agents/flow/catalog";
const ACCESS: &str = "/tenant/agents/flow/access";
const ACCOUNT: &str = "/product/api/renders";
const AUTH: &str = "Bearer synthetic";

fn client(agents: &Server, product: &Server) -> HyperCliClient {
    HyperCliClient::new_with_product_api_base(
        ClientConfig {
            api_base: format!("{}/tenant/agents/", agents.url()).parse().unwrap(),
            api_key: "synthetic".into(),
            trace_file: None,
            timeout: Some(Duration::from_millis(250)),
        },
        format!("{}/product/", product.url()).parse().unwrap(),
    )
    .unwrap()
}

#[test]
fn submission_receipts_are_strict_on_every_route_but_reads_stay_tolerant() {
    #[derive(serde::Deserialize)]
    struct Case {
        status: usize,
        body: String,
        expected: Option<String>,
    }
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("fixtures/render-receipts.json")).unwrap();
    for (included, path) in [
        (Some(true), CATALOG),
        (Some(false), ACCOUNT),
        (Some(true), "/tenant/agents/flow/text-to-image"),
        (Some(false), "/product/api/flow/text-to-image"),
        (None, ACCOUNT),
    ] {
        for case in &cases {
            let mut server = Server::new();
            let client = client(&server, &server);
            let renders = client.renders();
            let access = server
                .mock("GET", ACCESS)
                .with_body(json!({"render":included}).to_string())
                .expect(usize::from(included.is_some()))
                .create();
            let post = server
                .mock("POST", path)
                .with_status(case.status)
                .with_body(case.body.as_bytes())
                .expect(1)
                .create();
            let extra = server.mock("POST", Matcher::Any).expect(0).create();
            let result = match (included, path) {
                (None, _) => renders.create(&CreateRenderRequest::new(json!({}))),
                (_, CATALOG | ACCOUNT) => renders.submit("family", "template", &Map::new()),
                _ => renders.create_flow("text-to-image", &json!({})),
            };
            if let Some(id) = &case.expected {
                assert_eq!(&result.unwrap().render_id, id);
            } else if case.status >= 400 {
                assert_eq!(
                    result.unwrap_err().status().unwrap().as_u16() as usize,
                    case.status
                );
            } else {
                assert!(
                    matches!(result, Err(HyperCliError::InvalidResponse(message))
                    if message == "Invalid render receipt; submission outcome unknown")
                );
            }
            access.assert();
            post.assert();
            extra.assert();
        }
    }
    assert_eq!(Render::from_value(&json!({})).unwrap().render_id, "");
}

#[test]
fn discovery_exports_callable_descriptors_without_access_or_product_requests() {
    let mut agents = Server::new();
    let mut product = Server::new();
    let discovery = agents
        .mock("GET", CATALOG)
        .match_header("authorization", AUTH)
        .with_body(
            json!({"new-family":{"templates":{"sample":{
                "inputs":{
                    "seed":{"type":"INT","writable":true,"default":0,"label":"Seed","future":1},
                    "source":{"type":"IMAGE","writable":true,"required":true,"media":true}
                },
                "outputs":[{"name":"image","type":"IMAGE"},{"name":"preview","type":"STRING"}]
            }}}})
            .to_string(),
        )
        .expect(1)
        .create();
    let unexpected = agents.mock("GET", Matcher::Any).expect(0).create();
    let account = product.mock("GET", Matcher::Any).expect(0).create();
    let catalog: RenderCatalog = client(&agents, &product).renders().catalog().unwrap();
    let family: &RenderCatalogFamily = &catalog["new-family"];
    let template: &RenderCatalogTemplate = &family.templates["sample"];
    let seed: &RenderCatalogInput = &template.inputs["seed"];
    assert_eq!(seed.input_type, "INT");
    assert_eq!(seed.label.as_deref(), Some("Seed"));
    assert_eq!(seed.default, Some(json!(0)));
    assert!(seed.writable);
    let source = &template.inputs["source"];
    assert_eq!((source.media, source.required), (Some(true), Some(true)));
    assert!(source.default.is_none());
    let output: &RenderCatalogOutput = &template.outputs[0];
    assert_eq!(output.name, "image");
    assert_eq!(output.output_type, "IMAGE");
    assert_eq!(template.outputs[1].name, "preview");
    discovery.assert();
    unexpected.assert();
    account.assert();
}

#[test]
fn discovery_retries_timeout_accepts_empty_catalog_and_rejects_bad_shapes() {
    let mut agents = Server::new();
    let product = Server::new();
    let client = client(&agents, &product);
    let slow = agents
        .mock("GET", CATALOG)
        .with_body_from_request(|_| {
            std::thread::sleep(Duration::from_millis(500));
            b"{}".to_vec()
        })
        .expect(1)
        .create();
    let empty = agents
        .mock("GET", CATALOG)
        .with_body("{}")
        .expect(1)
        .create();
    assert!(client.renders().catalog().unwrap().is_empty());
    slow.assert();
    empty.assert();
    for body in [
        "invalid",
        "[]",
        r#"{"family":{"templates":{"t":{"inputs":{}}}}}"#,
    ] {
        let bad = agents
            .mock("GET", CATALOG)
            .with_body(body)
            .expect(1)
            .create();
        assert!(matches!(
            client.renders().catalog(),
            Err(HyperCliError::InvalidResponse(_))
        ));
        bad.assert();
    }
}

#[test]
fn fresh_access_selects_exactly_one_authenticated_route_and_preserves_inputs() {
    let mut agents = Server::new();
    let mut product = Server::new();
    let client = client(&agents, &product);
    let renders = client.renders();
    let inputs =
        json!({"prompt":"42","seed":0,"enabled":false,"scale":1.5,"source":{"file_id":"owned"}});
    for included in [true, false] {
        let access = agents
            .mock("GET", ACCESS)
            .match_header("authorization", AUTH)
            .with_body(json!({"render":included}).to_string())
            .expect(1)
            .create();
        let params = json!({"family":"family","template":"sample","inputs":inputs});
        let post = if included {
            agents
                .mock("POST", CATALOG)
                .match_body(Matcher::Json(params))
        } else {
            product
                .mock("POST", ACCOUNT)
                .match_body(Matcher::Json(json!({"type":"comfyui","params":params})))
        }
        .match_header("authorization", AUTH)
        .match_header("content-type", "application/json")
        .with_body(
            r#"{"id":"r","state":"pending","meta":{"template":"sample"},"result_file_id":"file"}"#,
        )
        .expect(1)
        .create();
        let render: Render = renders
            .submit("family", "sample", inputs.as_object().unwrap())
            .unwrap();
        assert_eq!(render.render_id, "r");
        assert_eq!(render.template.as_deref(), Some("sample"));
        assert_eq!(render.result_file_id.as_deref(), Some("file"));
        access.assert();
        post.assert();
    }
}

#[test]
fn failed_or_redirected_access_never_authorizes_a_post() {
    let mut agents = Server::new();
    let mut product = Server::new();
    let client = client(&agents, &product);
    let included = agents.mock("POST", Matcher::Any).expect(0).create();
    let account = product.mock("POST", Matcher::Any).expect(0).create();
    let target = product.mock("GET", Matcher::Any).expect(0).create();
    for (status, body) in [
        (200, "{}"),
        (200, r#"{"render":"false"}"#),
        (200, "invalid"),
        (307, r#"{"render":false}"#),
        (403, "{}"),
        (404, "{}"),
        (503, "{}"),
    ] {
        let access = agents
            .mock("GET", ACCESS)
            .with_status(status)
            .with_header("location", &product.url())
            .with_body(body)
            .expect(1)
            .create();
        let error = client.renders().submit("f", "t", &Map::new()).unwrap_err();
        if status == 200 {
            assert!(matches!(error, HyperCliError::InvalidResponse(_)));
        } else {
            assert_eq!(error.status().unwrap().as_u16() as usize, status);
        }
        access.assert();
    }
    included.assert();
    account.assert();
    target.assert();
}

#[test]
fn rejected_or_ambiguous_submissions_never_redirect_replay_or_switch_billing() {
    for included in [true, false] {
        for status in [200, 300, 301, 302, 303, 307, 308, 403, 404, 503, 0] {
            let mut agents = Server::new();
            let mut product = Server::new();
            let client = client(&agents, &product);
            let access = agents
                .mock("GET", ACCESS)
                .with_body(json!({"render":included}).to_string())
                .expect(1)
                .create();
            let params = json!({"family":"f","template":"t","inputs":{}});
            let post = if included {
                agents
                    .mock("POST", CATALOG)
                    .match_body(Matcher::Json(params))
            } else {
                product
                    .mock("POST", ACCOUNT)
                    .match_body(Matcher::Json(json!({"type":"comfyui","params":params})))
            };
            let post = match status {
                0 => post.with_body_from_request(|_| {
                    std::thread::sleep(Duration::from_millis(500));
                    br#"{"id":"accepted"}"#.to_vec()
                }),
                200 => post.with_body("invalid"),
                300 => post.with_status(300).with_body(r#"{"id":"unexpected"}"#),
                _ => post.with_status(status).with_header("location", "/target"),
            }
            .expect(1)
            .create();
            let unexpected = agents.mock("POST", Matcher::Any).expect(0).create();
            let fallback = product.mock("POST", Matcher::Any).expect(0).create();
            let agents_get = agents.mock("GET", Matcher::Any).expect(0).create();
            let product_get = product.mock("GET", Matcher::Any).expect(0).create();
            let error = client.renders().submit("f", "t", &Map::new()).unwrap_err();
            match status {
                0 => assert!(matches!(error, HyperCliError::Transport(_))),
                200 => assert!(matches!(error, HyperCliError::InvalidResponse(_))),
                _ => assert_eq!(error.status().unwrap().as_u16() as usize, status),
            }
            access.assert();
            post.assert();
            unexpected.assert();
            fallback.assert();
            agents_get.assert();
            product_get.assert();
        }
    }
}
