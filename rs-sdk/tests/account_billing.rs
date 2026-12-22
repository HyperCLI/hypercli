use hypercli_sdk::{
    ClientConfig, HyperCliClient, Invoice, InvoiceFilters, InvoiceListResponse, TransactionFilters,
    UserUpdate,
};
use mockito::{Matcher, Server};
use secrecy::SecretString;
use serde_json::json;
use url::Url;

fn client(server: &Server, trace: Option<std::path::PathBuf>) -> HyperCliClient {
    HyperCliClient::with_http_builders(
        ClientConfig {
            api_base: Url::parse(&format!("{}/prefix/agents", server.url())).unwrap(),
            api_key: SecretString::from("fixture"),
            trace_file: trace,
            timeout: None,
        },
        Url::parse(&format!("{}/product", server.url())).unwrap(),
        reqwest::blocking::Client::builder().no_proxy(),
        reqwest::Client::builder().no_proxy(),
    )
    .unwrap()
}

fn transaction() -> serde_json::Value {
    json!({
        "id":"tx", "user_id":"owner", "amount":-9007199254740993_i64,
        "amount_usd":"-9007199254.740993", "transaction_type":"job", "status":"pending",
        "rewards":false, "job_id":null, "meta":null, "created_at":1700000000.125,
        "updated_at":1700000001, "expires_at":1700000002.5
    })
}

#[test]
fn transaction_wire_types_and_exact_units() {
    let mut server = Server::new();
    let page = server
        .mock("GET", "/product/api/tx?page=1&page_size=50")
        .with_body(
            json!({"transactions":[transaction()],"total_count":1,"page":1,"page_size":50})
                .to_string(),
        )
        .create();
    let detail = server
        .mock("GET", "/product/api/tx/tx")
        .with_body(transaction().to_string())
        .create();
    let sdk = client(&server, None);
    let tx = sdk
        .billing()
        .list_transactions(&TransactionFilters::default())
        .unwrap()
        .transactions
        .remove(0);
    assert_eq!(tx.amount, -9007199254740993);
    assert_eq!(tx.amount_usd, -9007199254.740993_f64);
    assert_eq!(tx.created_at, "1700000000.125");
    assert_eq!(tx.updated_at, "1700000001");
    assert_eq!(tx.expires_at.as_deref(), Some("1700000002.5"));
    assert_eq!(sdk.billing().get_transaction("tx").unwrap(), tx);
    page.assert();
    detail.assert();
}

#[test]
fn product_user_epochs() {
    let mut server = Server::new();
    let body = json!({"user_id":"owner","created_at":1700000000.125,"updated_at":1700000001});
    let get = server
        .mock("GET", "/product/api/user")
        .with_body(body.to_string())
        .create();
    let patch = server
        .mock("PATCH", "/product/api/user")
        .match_body(Matcher::Json(json!({"name":"A"})))
        .with_body(body.to_string())
        .create();
    let sdk = client(&server, None);
    let user = sdk.user().get().unwrap();
    assert_eq!(user.created_at, "1700000000.125");
    assert_eq!(user.updated_at, "1700000001");
    assert_eq!(
        sdk.user()
            .update(&UserUpdate {
                name: Some("A".into()),
                ..Default::default()
            })
            .unwrap(),
        user
    );
    get.assert();
    patch.assert();
}

#[test]
fn nullable_account_ids() {
    let mut server = Server::new();
    let me = server
        .mock("GET", "/product/api/auth/me")
        .with_body(json!({"user_id":"owner","team_id":null,"plan_id":null}).to_string())
        .create();
    let auth = client(&server, None).auth_me().unwrap();
    assert_eq!(auth.team_id, "");
    assert_eq!(auth.plan_id, "");
    me.assert();
}

#[test]
fn malformed_money_and_timestamps_are_not_zeroes() {
    for (field, value) in [
        ("amount_usd", json!("NaN")),
        ("amount_usd", json!("1e500")),
        ("amount_usd", json!("invalid")),
        ("created_at", json!(false)),
        ("expires_at", json!({})),
    ] {
        let mut wire = transaction();
        wire[field] = value;
        assert!(serde_json::from_value::<hypercli_sdk::Transaction>(wire).is_err());
    }
}

#[test]
fn owner_invoices_are_product_json() {
    let mut server = Server::new();
    let sdk = client(&server, None);
    let invoice = json!({
        "id":"inv 1","invoice_id":null,"user_id":"owner","amount":9007199254740993_i64,
        "amount_usd":"9007199254.740993","status":"paid","notes":null,"meta":{"source":"a"},
        "due_date":null,"created_at":1700000000.125,"updated_at":1700000001,
        "transactions":[transaction()]
    });
    let list = server
        .mock(
            "GET",
            "/product/api/billing/invoices?page=2&page_size=1&status=PAID",
        )
        .match_header("authorization", "Bearer fixture")
        .with_body(json!({"invoices":[invoice],"total_count":3,"page":2,"page_size":1}).to_string())
        .create();
    let detail = server
        .mock("GET", "/product/api/billing/invoices/inv%201")
        .match_header("authorization", "Bearer fixture")
        .with_body(invoice.to_string())
        .create();
    let page: InvoiceListResponse = sdk
        .billing()
        .list_invoices(&InvoiceFilters {
            page: Some(2),
            page_size: Some(1),
            status: Some("PAID".into()),
        })
        .unwrap();
    assert_eq!((page.total_count, page.page, page.page_size), (3, 2, 1));
    let item: Invoice = sdk.billing().get_invoice("inv 1").unwrap();
    assert_eq!(item.amount, 9007199254740993);
    assert_eq!(item.amount_usd, "9007199254.740993");
    assert_eq!(item.created_at, "1700000000.125");
    assert_eq!(item.due_date, None);
    assert_eq!(item.transactions[0].amount, -9007199254740993);
    assert_eq!(page.invoices, [item]);
    list.assert();
    detail.assert();
}

#[test]
fn invoice_empty_page_is_distinct_from_error() {
    let mut server = Server::new();
    let sdk = client(&server, None);
    for (body, valid) in [
        (
            r#"{"invoices":[],"total_count":0,"page":1,"page_size":50}"#,
            true,
        ),
        ("{}", false),
    ] {
        let list = server
            .mock("GET", "/product/api/billing/invoices?page=1&page_size=50")
            .with_body(body)
            .create();
        let result = sdk.billing().list_invoices(&InvoiceFilters::default());
        if valid {
            assert!(result.unwrap().invoices.is_empty());
        } else {
            assert!(result.is_err());
        }
        list.assert();
        list.remove();
    }
    let denied = server
        .mock("GET", "/product/api/billing/invoices/a%2Fb%3Fc")
        .with_status(403)
        .create();
    assert_eq!(
        sdk.billing()
            .get_invoice("a/b?c")
            .unwrap_err()
            .status()
            .unwrap(),
        403
    );
    denied.assert();
}
