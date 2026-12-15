//! Account billing product API (`{product}/api/balance`, `{product}/api/tx`).
//!
//! Mirrors the Python SDK's `hypercli/billing.py`.

use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};

use crate::{HyperCliClient, HyperCliError};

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

/// One balance transaction.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Transaction {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub amount: i64,
    #[serde(default)]
    pub amount_usd: f64,
    #[serde(default)]
    pub transaction_type: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub rewards: bool,
    #[serde(default)]
    pub job_id: Option<String>,
    #[serde(default)]
    pub created_at: String,
    /// Last status transition; absent on older rows.
    #[serde(default)]
    pub updated_at: String,
    /// Expiry of a reserved debit; None once settled.
    #[serde(default)]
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

    /// List transactions (`limit` maps to the server's `page_size`).
    pub fn transactions(&self, limit: u32, page: u32) -> Result<Vec<Transaction>, HyperCliError> {
        let url = self.client.product_endpoint("api/tx");
        #[derive(Deserialize)]
        struct TransactionPage {
            #[serde(default)]
            transactions: Vec<Transaction>,
        }
        Ok(self
            .client
            .send_json::<TransactionPage>(
                "billing.transactions",
                "GET",
                &url,
                None,
                self.client
                    .http
                    .get(&url)
                    .bearer_auth(self.client.api_key.expose_secret())
                    .query(&[("page", page.to_string()), ("page_size", limit.to_string())]),
            )?
            .transactions)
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

        let transactions = billing.transactions(25, 2).unwrap();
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
