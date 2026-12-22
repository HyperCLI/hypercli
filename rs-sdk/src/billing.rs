//! Account balances, transactions, enterprise invoices and top-ups.

use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};

use crate::{client::encode_path_key, types::account_timestamp, HyperCliClient, HyperCliError};

/// Account balance (string amounts, `currency`/`decimals`-annotated).
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Balance {
    #[serde(default, alias = "total_balance")]
    pub total: String,
    #[serde(default, alias = "rewards_balance")]
    pub rewards: String,
    #[serde(default, alias = "balance")]
    pub paid: String,
    #[serde(default, alias = "available_balance")]
    pub available: String,
    /// Amounts reserved by pending debit transactions, string-annotated.
    #[serde(default = "default_zero_amount", alias = "pending_reservations")]
    pub pending_reservations: String,
    #[serde(default = "default_currency")]
    pub currency: String,
    #[serde(default = "default_decimals")]
    pub decimals: u32,
    /// Owning account id, when the backend reports it.
    #[serde(default)]
    pub user_id: String,
}

fn default_currency() -> String {
    "USD".to_owned()
}

fn default_zero_amount() -> String {
    "0".to_owned()
}

const fn default_decimals() -> u32 {
    2
}

/// Balance from a redemption, with amounts in USD and micro-USD.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct TopUpCodeBalance {
    #[serde(rename = "balance")]
    pub paid: String,
    #[serde(rename = "balance_units")]
    pub paid_units: i64,
    #[serde(rename = "rewards_balance")]
    pub rewards: String,
    #[serde(rename = "rewards_balance_units")]
    pub rewards_units: i64,
    #[serde(rename = "total_balance")]
    pub total: String,
    #[serde(rename = "total_balance_units")]
    pub total_units: i64,
    pub pending_reservations: String,
    pub pending_reservations_units: i64,
    #[serde(rename = "available_balance")]
    pub available: String,
    #[serde(rename = "available_balance_units")]
    pub available_units: i64,
    pub currency: String,
    pub decimals: u32,
    pub premium_paused: bool,
}

/// Receipt for a single owner credit.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct TopUpCodeRedemption {
    pub transaction_id: String,
    pub amount_units: i64,
    pub amount_usd: String,
    pub rewards: bool,
    pub adjustment_count: u64,
    pub new_balance: TopUpCodeBalance,
}

impl TopUpCodeRedemption {
    // Validate the two wire owners before discarding both free-text fields.
    fn from_wire(data: serde_json::Value, code: &str, credential: &str) -> Option<Self> {
        let owner = data.get("user_id")?.as_str()?;
        if !(1..=36).contains(&owner.chars().count())
            || owner.chars().any(|c| c.is_whitespace() || c.is_control())
            || owner == code
            || owner.contains(credential)
            || data.get("new_balance")?.get("user_id")?.as_str()? != owner
        {
            return None;
        }
        serde_json::from_value::<Self>(data)
            .ok()
            .filter(|r| r.valid(code, credential))
    }

    fn valid(&self, code: &str, credential: &str) -> bool {
        let b = &self.new_balance;
        let money = |usd: &str, units: i64| {
            let sign = if units < 0 { "-" } else { "" };
            let value = units.unsigned_abs();
            usd == format!("{sign}{}.{:06}", value / 1_000_000, value % 1_000_000)
        };
        // A voucher can be just "4", which occurs in every UUIDv4.
        self.transaction_id != code
            && !self.transaction_id.contains(credential)
            && uuid::Uuid::parse_str(&self.transaction_id).is_ok_and(|id| {
                id.get_version_num() == 4
                    && id.get_variant() == uuid::Variant::RFC4122
                    && id.to_string() == self.transaction_id
            })
            && self.amount_units > 0
            && money(&self.amount_usd, self.amount_units)
            && b.currency == "USD"
            && b.decimals == 6
            && money(&b.paid, b.paid_units)
            && money(&b.rewards, b.rewards_units)
            && money(&b.total, b.total_units)
            && money(&b.available, b.available_units)
            && b.pending_reservations_units >= 0
            && money(&b.pending_reservations, b.pending_reservations_units)
            && b.paid_units.checked_add(b.rewards_units) == Some(b.total_units)
            && b.total_units.checked_sub(b.pending_reservations_units) == Some(b.available_units)
    }
}

fn optional_timestamp<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Option::<serde_json::Value>::deserialize(d)?
        .map(account_timestamp)
        .transpose()
        .map_err(serde::de::Error::custom)
}

fn transaction_usd<'de, D: serde::Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    let amount = match serde_json::Value::deserialize(d)? {
        serde_json::Value::String(s) => s.parse::<f64>().ok(),
        serde_json::Value::Number(n) => n.as_f64(),
        _ => None,
    };
    amount
        .filter(|v| v.is_finite())
        .ok_or_else(|| serde::de::Error::custom("expected a finite USD amount"))
}

/// One balance transaction. Use `amount` for exact integer units;
/// `amount_usd` retains the historical floating-point display value.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Transaction {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub amount: i64,
    #[serde(default, deserialize_with = "transaction_usd")]
    pub amount_usd: f64,
    #[serde(default)]
    pub transaction_type: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub rewards: bool,
    #[serde(default)]
    pub job_id: Option<String>,
    #[serde(default, deserialize_with = "account_timestamp")]
    pub created_at: String,
    /// Last status transition; absent on older rows.
    #[serde(default, deserialize_with = "account_timestamp")]
    pub updated_at: String,
    /// Expiry of a reserved debit; None once settled.
    #[serde(default, deserialize_with = "optional_timestamp")]
    pub expires_at: Option<String>,
    /// Backend-defined transaction metadata, sparsely populated.
    #[serde(default)]
    pub meta: Option<serde_json::Value>,
}

/// Filters for the transaction list; each is optional server-side filtering.
#[derive(Clone, Debug, Default, Serialize)]
pub struct TransactionFilters {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transaction_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
}

/// Filtered transaction page with pagination metadata.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct TransactionListResponse {
    #[serde(default)]
    pub transactions: Vec<Transaction>,
    #[serde(default)]
    pub total_count: u64,
}

/// Enterprise invoice. `id` is the lookup UUID; `invoice_id` is a reference.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Invoice {
    pub id: String,
    pub invoice_id: Option<String>,
    pub user_id: String,
    pub amount: i64,
    pub amount_usd: String,
    pub status: String,
    pub notes: Option<String>,
    #[serde(default, deserialize_with = "optional_timestamp")]
    pub due_date: Option<String>,
    pub meta: Option<serde_json::Value>,
    #[serde(deserialize_with = "account_timestamp")]
    pub created_at: String,
    #[serde(deserialize_with = "account_timestamp")]
    pub updated_at: String,
    pub transactions: Vec<Transaction>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct InvoiceFilters {
    pub page: Option<u32>,
    pub page_size: Option<u32>,
    /// Backend filter values are uppercase, e.g. `PAID`.
    pub status: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct InvoiceListResponse {
    pub invoices: Vec<Invoice>,
    pub total_count: u64,
    pub page: u32,
    pub page_size: u32,
}

/// A Stripe Checkout session for balance top-ups.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct TopUpCheckoutSession {
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub checkout_url: String,
}

/// Blocking client for the product billing API, obtained through
/// [`HyperCliClient::billing`].
pub struct BillingClient<'a> {
    pub(crate) client: &'a HyperCliClient,
}

impl BillingClient<'_> {
    /// Redeem once for the authenticated owner. Check transactions after a lost receipt.
    pub fn redeem_topup_code(&self, code: &str) -> Result<TopUpCodeRedemption, HyperCliError> {
        let code = code.trim();
        if code.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "top-up code required".into(),
            ));
        }
        let key = self.client.api_key.expose_secret();
        if key.is_empty() || !key.bytes().all(|c| c.is_ascii_graphic()) {
            return Err(HyperCliError::Transport(
                "valid API key required for top-up redemption".into(),
            ));
        }
        // The SDK builder forbids redirects. A streaming body cannot be cloned
        // for protocol retries. Bypass send_json's retry loop and trace sink.
        let bytes = serde_json::json!({"code": code}).to_string().into_bytes();
        let length = bytes.len() as u64;
        let response = self
            .client
            .http
            .post(self.client.product_endpoint("api/topup-codes/redeem"))
            .bearer_auth(key)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(reqwest::blocking::Body::sized(
                std::io::Cursor::new(bytes),
                length,
            ))
            .send()
            .map_err(|_| {
                HyperCliError::Transport("top-up outcome unknown; check transactions".into())
            })?;
        if response.status().is_server_error() {
            return Err(HyperCliError::TopUpOutcomeUnknown(response.status()));
        }
        if !response.status().is_success() {
            return Err(HyperCliError::Status(response.status()));
        }
        response
            .json::<serde_json::Value>()
            .ok()
            .and_then(|data| TopUpCodeRedemption::from_wire(data, code, key))
            .ok_or_else(|| {
                HyperCliError::InvalidResponse("invalid top-up receipt; check transactions".into())
            })
    }

    /// Get the account balance.
    pub fn balance(&self) -> Result<Balance, HyperCliError> {
        let url = self.client.product_endpoint("api/balance");
        self.client.send_json(
            "billing.balance",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
        )
    }

    /// Get one transaction.
    pub fn get_transaction(&self, transaction_id: &str) -> Result<Transaction, HyperCliError> {
        let url = self
            .client
            .product_endpoint(&format!("api/tx/{transaction_id}"));
        self.client.send_json(
            "billing.get_transaction",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
        )
    }

    /// List transactions with filters and pagination metadata
    /// (`GET /api/tx`).
    pub fn list_transactions(
        &self,
        filters: &TransactionFilters,
    ) -> Result<TransactionListResponse, HyperCliError> {
        let url = self.client.product_endpoint("api/tx");
        let mut query: Vec<(String, String)> = Vec::new();
        let defaults = TransactionFilters {
            page: Some(1),
            page_size: Some(50),
            ..Default::default()
        };
        for (key, value) in [
            ("page", filters.page.or(defaults.page)),
            ("page_size", filters.page_size.or(defaults.page_size)),
        ] {
            if let Some(value) = value {
                query.push((key.to_owned(), value.to_string()));
            }
        }
        for (key, value) in [
            ("transaction_type", &filters.transaction_type),
            ("status", &filters.status),
            ("job_id", &filters.job_id),
        ] {
            if let Some(value) = value {
                query.push((key.to_owned(), value.clone()));
            }
        }
        let query: Vec<(&str, &str)> = query
            .iter()
            .map(|(key, value)| (key.as_str(), value.as_str()))
            .collect();
        self.client.send_json(
            "billing.list_transactions",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret())
                .query(&query),
        )
    }

    /// List the authenticated account's enterprise invoices as JSON.
    pub fn list_invoices(
        &self,
        filters: &InvoiceFilters,
    ) -> Result<InvoiceListResponse, HyperCliError> {
        let url = self.client.product_endpoint("api/billing/invoices");
        let query = InvoiceFilters {
            page: Some(filters.page.unwrap_or(1)),
            page_size: Some(filters.page_size.unwrap_or(50)),
            status: filters.status.clone(),
        };
        self.client.send_json(
            "billing.list_invoices",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret())
                .query(&query),
        )
    }

    /// Read one enterprise invoice by its UUID, including its transactions.
    pub fn get_invoice(&self, invoice_uuid: &str) -> Result<Invoice, HyperCliError> {
        if matches!(invoice_uuid.trim(), "" | "." | "..") {
            return Err(HyperCliError::InvalidResponse("invoice ID required".into()));
        }
        let url = self.client.product_endpoint(&format!(
            "api/billing/invoices/{}",
            encode_path_key(invoice_uuid)
        ));
        self.client.send_json(
            "billing.get_invoice",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
        )
    }

    /// Create a Stripe Checkout session for balance top-ups
    /// (`POST /api/stripe/top_up`). Follow the returned URL promptly;
    /// sessions expire.
    pub fn create_top_up_checkout(
        &self,
        amount: u64,
    ) -> Result<TopUpCheckoutSession, HyperCliError> {
        let url = self.client.product_endpoint("api/stripe/top_up");
        self.client.send_json(
            "billing.create_top_up_checkout",
            "POST",
            &url,
            Some(serde_json::json!({ "amount": amount })),
            self.client
                .http
                .post(&url)
                .bearer_auth(self.client.api_key.expose_secret())
                .json(&serde_json::json!({ "amount": amount })),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClientConfig;
    use mockito::{Matcher, Server};
    use secrecy::SecretString;
    use serde_json::json;
    use url::Url;

    #[test]
    fn owner_redemption_is_single_attempt() {
        let mut server = Server::new();
        let dir = tempfile::tempdir().unwrap();
        let trace = dir.path().join("trace.jsonl");
        let client = HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from("fixture"),
                trace_file: Some(trace.clone()),
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap();
        let billing = client.billing();
        assert!(billing.redeem_topup_code("  ").is_err());
        let receipt = json!({
            "user_id":"u", "transaction_id":"22222222-2222-4222-8222-222222222222", "amount_units":1, "amount_usd":"0.000001",
            "rewards":false, "adjustment_count":0, "new_balance":{
                "user_id":"u","balance":"0.000001","balance_units":1,
                "rewards_balance":"0.000000","rewards_balance_units":0,
                "total_balance":"0.000001","total_balance_units":1,
                "pending_reservations":"0.000002","pending_reservations_units":2,
                "available_balance":"-0.000001","available_balance_units":-1,
                "currency":"USD","decimals":6,"premium_paused":false
            }
        });
        let sink = server.mock("POST", "/sink").expect(0).create();
        for status in [307, 308, 401, 403, 404, 409, 410, 503, 200, 201] {
            let mock = server
                .mock("POST", "/api/topup-codes/redeem")
                .match_header("authorization", "Bearer fixture")
                .match_body(Matcher::Json(json!({"code":"voucher"})))
                .with_header("location", "/sink")
                .with_status(status)
                .with_body(if status == 200 {
                    receipt.to_string()
                } else {
                    r#"{"detail":"voucher"}"#.into()
                })
                .expect(1)
                .create();
            let result = billing.redeem_topup_code(" voucher ");
            if status == 200 {
                let r: crate::TopUpCodeRedemption = result.unwrap();
                assert_eq!(r.new_balance.available_units, -1);
            } else {
                let e = result.unwrap_err();
                assert!(!format!("{e:?}").contains("voucher"));
                assert_eq!(e.to_string().contains("outcome unknown"), status == 503);
                if status != 201 {
                    assert_eq!(e.status().unwrap().as_u16() as usize, status);
                }
            }
            mock.assert();
            mock.remove();
        }
        sink.assert();
        assert!(!trace.exists());
        let mut r = TopUpCodeRedemption::from_wire(receipt.clone(), "4", "fixture").unwrap();
        assert!(r.valid("4", "fixture"));
        assert!(!r.valid(&r.transaction_id, "fixture"));
        assert!(!r.valid("4", &r.transaction_id));
        assert!(!r.valid("4", "2222-4222"));
        let with_owner = |owner: &str| {
            let mut wire = receipt.clone();
            wire["user_id"] = json!(owner);
            wire["new_balance"]["user_id"] = json!(owner);
            wire
        };
        for (owner, code) in [
            ("legacy-4", "4"),
            ("legacy-Q7Z", "Q7Z"),
            ("11111111-1111-4111-8111-111111111111", "4"),
        ] {
            let result =
                TopUpCodeRedemption::from_wire(with_owner(owner), code, "fixture").unwrap();
            assert_eq!(result, r);
            let text = format!("{result:?}");
            assert!(
                !text.contains("user_id") && !text.contains("Q7Z") && !text.contains("fixture")
            );
        }
        for owner in ["4", "fixture", "legacy-fixture", &"a".repeat(37)] {
            assert!(TopUpCodeRedemption::from_wire(with_owner(owner), "4", "fixture").is_none());
        }
        r.amount_units = 8_589_934_592_000_001;
        r.amount_usd = "8589934592.000001".into();
        assert!(r.valid("voucher", "fixture"));
        r.amount_usd = "8589934592.000002".into();
        assert!(!r.valid("voucher", "fixture"));
        for (field, value) in [
            ("amount_usd", json!("0.000002")),
            ("transaction_id", json!("voucher")),
            ("transaction_id", json!("tx-Q7Z")),
            (
                "transaction_id",
                json!("22222222-2222-1222-8222-222222222222"),
            ),
            (
                "transaction_id",
                json!("22222222-2222-4222-7222-222222222222"),
            ),
            ("transaction_id", json!("22222222222242228222222222222222")),
            ("user_id", json!("other")),
        ] {
            let mut bad = receipt.clone();
            bad[field] = value;
            assert!(TopUpCodeRedemption::from_wire(bad, "voucher", "fixture").is_none());
        }
    }

    #[test]
    fn missing_key_fails_before_topup() {
        let mut server = Server::new();
        let no_post = server
            .mock("POST", "/api/topup-codes/redeem")
            .expect(0)
            .create();
        let client = HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from(""),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap();
        let error = client.billing().redeem_topup_code("voucher").unwrap_err();
        assert!(error.to_string().contains("API key required"));
        no_post.assert();
    }

    #[test]
    fn lost_receipt_does_not_open_a_second_connection() {
        // Let the kernel queue connections without ever answering the POST.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let client = HyperCliClient::with_http_builders(
            ClientConfig {
                api_base: url.join("agents").unwrap(),
                api_key: SecretString::from("fixture"),
                trace_file: None,
                timeout: None,
            },
            url,
            reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(std::time::Duration::from_millis(200)),
            reqwest::Client::builder().no_proxy(),
        )
        .unwrap();
        let error = client.billing().redeem_topup_code("voucher").unwrap_err();
        assert!(matches!(error, HyperCliError::Transport(_)));
        assert!(!format!("{error:?}").contains("voucher"));
        listener.set_nonblocking(true).unwrap();
        let _first = listener.accept().unwrap();
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[test]
    fn balance_and_transactions_round_trip() {
        let mut server = Server::new();
        let balance = server
            .mock("GET", "/api/balance")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "total_balance": "10.00",
                    "rewards_balance": "1.00",
                    "balance": "9.00",
                    "available_balance": "8.00"
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let tx = server
            .mock("GET", "/api/tx")
            .match_query(Matcher::AllOf(vec![
                Matcher::UrlEncoded("page".into(), "2".into()),
                Matcher::UrlEncoded("page_size".into(), "25".into()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"transactions": [{"id": "tx-1", "amount": 500, "amount_usd": 5.0, "transaction_type": "charge", "status": "ok", "rewards": false}]})
                .to_string(),
            )
            .expect(1)
            .create();
        let tx_get = server
            .mock("GET", "/api/tx/tx-1")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"id": "tx-1", "amount": 500, "transaction_type": "charge", "status": "ok"})
                    .to_string(),
            )
            .expect(1)
            .create();
        let client = HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap();

        let billing = client.billing();
        let fetched = billing.balance().unwrap();
        assert_eq!(fetched.total, "10.00");
        assert_eq!(fetched.paid, "9.00");
        assert_eq!(fetched.available, "8.00");
        assert_eq!(fetched.currency, "USD");
        assert_eq!(fetched.decimals, 2);

        let transactions = billing
            .list_transactions(&TransactionFilters {
                page: Some(2),
                page_size: Some(25),
                ..Default::default()
            })
            .unwrap()
            .transactions;
        assert_eq!(transactions.len(), 1);
        assert_eq!(transactions[0].id, "tx-1");
        assert_eq!(transactions[0].amount, 500);

        assert_eq!(billing.get_transaction("tx-1").unwrap().id, "tx-1");
        balance.assert();
        tx.assert();
        tx_get.assert();
    }

    #[test]
    fn list_filters_top_up_and_extended_fields_read_their_contract() {
        let mut server = mockito::Server::new();
        let tx_page = server
            .mock("GET", "/api/tx")
            .match_query(mockito::Matcher::AllOf(vec![
                mockito::Matcher::UrlEncoded("page".into(), "3".into()),
                mockito::Matcher::UrlEncoded("page_size".into(), "10".into()),
                mockito::Matcher::UrlEncoded("transaction_type".into(), "charge".into()),
                mockito::Matcher::UrlEncoded("status".into(), "pending".into()),
                mockito::Matcher::UrlEncoded("job_id".into(), "job-1".into()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "transactions": [{
                        "id": "tx-9", "user_id": "user-1", "amount": 250,
                        "amount_usd": 2.5, "transaction_type": "charge",
                        "status": "pending", "rewards": false,
                        "job_id": "job-1", "created_at": "2026-01-01T00:00:00Z",
                        "updated_at": "2026-01-02T00:00:00Z",
                        "expires_at": "2026-02-01T00:00:00Z",
                        "meta": {"reason": "render"},
                    }],
                    "total_count": 7,
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let balance_mock = server
            .mock("GET", "/api/balance")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "total_balance": "10.00", "balance": "9.00",
                    "available_balance": "7.50", "pending_reservations": "1.50",
                    "user_id": "user-1",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let top_up = server
            .mock("POST", "/api/stripe/top_up")
            .match_header("authorization", "Bearer test-credential")
            .match_body(mockito::Matcher::Json(json!({"amount": 2500})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"session_id": "cs-1", "checkout_url": "https://checkout.example.test"})
                    .to_string(),
            )
            .expect(1)
            .create();
        let client = HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap();
        let billing = client.billing();
        let page = billing
            .list_transactions(&TransactionFilters {
                page: Some(3),
                page_size: Some(10),
                transaction_type: Some("charge".into()),
                status: Some("pending".into()),
                job_id: Some("job-1".into()),
            })
            .unwrap();
        assert_eq!(page.total_count, 7);
        assert_eq!(page.transactions.len(), 1);
        let transaction = &page.transactions[0];
        assert_eq!(transaction.updated_at, "2026-01-02T00:00:00Z");
        assert_eq!(
            transaction.expires_at.as_deref(),
            Some("2026-02-01T00:00:00Z")
        );
        assert_eq!(
            transaction
                .meta
                .as_ref()
                .and_then(|meta| meta.get("reason")),
            Some(&json!("render"))
        );
        let balance = billing.balance().unwrap();
        assert_eq!(balance.pending_reservations, "1.50");
        assert_eq!(balance.user_id, "user-1");
        let checkout = billing.create_top_up_checkout(2500).unwrap();
        assert_eq!(checkout.session_id, "cs-1");
        assert_eq!(checkout.checkout_url, "https://checkout.example.test");
        tx_page.assert();
        balance_mock.assert();
        top_up.assert();
    }
}
