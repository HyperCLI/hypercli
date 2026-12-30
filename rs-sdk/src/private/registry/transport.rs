use super::{Audit, Error, KeySetPrivate, Result, Uuid, Value};
use crate::private::{
    ops,
    session::{Keybag, PreparedWrite},
};
use crate::{ClientConfig, SessionRecord};
use reqwest::{blocking::Client, Method};
use secrecy::{ExposeSecret, SecretString};
use serde_json::json;
use std::time::{Duration, Instant};
use url::Url;

/// Blocking Agents API transport. Use on a blocking worker, outside an
/// async runtime. Never log ceremony bodies or replay requests.
pub struct Registry {
    http: Client,
    base: String,
    key: SecretString,
    timeout: Duration,
    pub deadline: Option<Instant>,
}

fn invalid() -> Error {
    Error::Invalid("Unconfirmed registry response; check state before retrying".into())
}

impl Registry {
    pub fn from_config(config: ClientConfig) -> Result<Self> {
        let mut api = Self::new(config.api_base, config.api_key)?;
        if let Some(timeout) = config.timeout {
            api.timeout = timeout;
        }
        Ok(api)
    }

    pub fn new(base: Url, key: SecretString) -> Result<Self> {
        if !matches!(base.scheme(), "http" | "https")
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
        {
            return Err(Error::Invalid("Invalid registry URL".into()));
        }
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map_err(|_| Error::Invalid("Cannot initialize registry client".into()))?;
        Ok(Self {
            http,
            base: base.as_str().trim_end_matches('/').to_owned(),
            key,
            timeout: crate::DEFAULT_REQUEST_TIMEOUT,
            deadline: None,
        })
    }

    pub fn remaining(&self) -> Result<Duration> {
        match self.deadline {
            Some(end) => end
                .checked_duration_since(Instant::now())
                .filter(|d| !d.is_zero())
                .ok_or_else(|| Error::Invalid("Pairing expired".into())),
            None => Ok(self.timeout),
        }
    }

    pub(in crate::private) fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        Self::decode(self.request(method, path, body)?)
    }

    fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<reqwest::blocking::Response> {
        let mut req = self
            .http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(self.key.expose_secret())
            .timeout(self.remaining()?.min(self.timeout));
        if let Some(body) = body {
            req = req.json(&body);
        }
        req.send().map_err(|_| {
            Error::Invalid("Registry request failed; check state before retrying".into())
        })
    }

    fn decode(res: reqwest::blocking::Response) -> Result<Value> {
        if !res.status().is_success() {
            return Err(Error::Invalid(format!(
                "Private registry request failed (HTTP {})",
                res.status().as_u16()
            )));
        }
        res.json().map_err(|_| invalid())
    }

    pub fn audit(&self) -> Result<Audit> {
        serde_json::from_value(self.send(Method::GET, "/keys", None)?).map_err(|_| invalid())
    }

    pub fn pairing_request(&self, id: Option<Uuid>) -> Result<Value> {
        Ok(self.audit()?.request(id)?.clone())
    }

    pub fn announce(&self, body: Value) -> Result<Value> {
        self.send(Method::POST, "/keys/pairing/intent", Some(body))
    }

    pub fn pairing_status(&self, id: Uuid) -> Result<Value> {
        self.send(Method::GET, &format!("/keys/pairing/{id}/response"), None)
    }

    pub fn reply(&self, id: Uuid, body: Value) -> Result<Value> {
        self.send(
            Method::POST,
            &format!("/keys/pairing/{id}/response"),
            Some(body),
        )
    }

    /// End an automatic request account-wide before signed approval, even after a reply.
    pub fn dismiss_pairing_intent(&self, id: Uuid) -> Result<Uuid> {
        if !matches!(id.as_fields().2, 0x8087 | 0x8088) {
            return Err(Error::Invalid("Invalid automatic pairing ID".into()));
        }
        let receipt = self.send(Method::POST, &format!("/keys/pairing/{id}/dismiss"), None)?;
        if receipt["pairing_id"] != id.to_string() {
            return Err(invalid());
        }
        Ok(id)
    }

    pub fn cancel_reply(&self, id: Uuid, body: Value) -> Result<Value> {
        self.send(
            Method::POST,
            &format!("/keys/pairing/{id}/cancel"),
            Some(body),
        )
    }

    pub fn record_pairing(&self, body: Value) -> Result<Value> {
        let id = body["pairing_id"].as_str().ok_or_else(invalid)?.to_owned();
        let receipt = self.send(Method::POST, "/keys/pairing", Some(body))?;
        if receipt["pairing_id"] != id || receipt["consumed"] != false {
            return Err(invalid());
        }
        Ok(receipt)
    }

    fn proof(set: &KeySetPrivate, label: &str) -> Result<Value> {
        let mut body = json!(set.public());
        body["label"] = json!(label);
        body["admission_sig"] = json!(ops::sign_proof_of_possession(set)?);
        Ok(body)
    }

    pub fn register(
        &self,
        set: &KeySetPrivate,
        label: &str,
        kind: &str,
        pairing: Option<Uuid>,
        runner: Option<Uuid>,
    ) -> Result<Value> {
        if kind == "agent" && (pairing.is_some() || runner.is_some()) {
            return Err(invalid());
        }
        let mut body = Self::proof(set, label)?;
        body["kind"] = json!(kind);
        if let Some(id) = pairing {
            body["pairing_id"] = json!(id);
        }
        if let Some(id) = runner {
            body["runner_id"] = json!(id);
        }
        self.send(Method::POST, "/keys/register", Some(body))
    }

    /// Submit one conditional registration. A competing write is acceptable
    /// only when the same holder won in the original account and generation.
    pub fn register_initial(
        &self,
        before: &Audit,
        set: &KeySetPrivate,
        label: &str,
        kind: &str,
    ) -> Result<Audit> {
        before.first_use(None)?;
        if !matches!(kind, "app" | "cli") {
            return Err(Error::RefusedKeySet);
        }
        let mut body = Self::proof(set, label)?;
        body["kind"] = json!(kind);
        body["first_use"] = json!(true);
        let response = self.request(Method::POST, "/keys/register", Some(body))?;
        let receipt = if response.status() == reqwest::StatusCode::CONFLICT {
            None
        } else {
            Some(Self::decode(response)?)
        };
        let after = self.audit()?;
        let holder = after.first_use(Some(&set.public()))?.ok_or_else(invalid)?;
        if after.account != before.account
            || holder.kind != kind
            || after.generations.len() != 1
            || after.generation()?.generation != 1
            || before
                .generations
                .first()
                .is_some_and(|g| g.uid != holder.generation_uid)
            || receipt.is_some_and(|r| {
                r["key_set_id"] != holder.key_set_id.to_string()
                    || r["generation"] != 1
                    || r["p0"] != false
                    || r["p0_generation"] != 0
                    || r["superseded"] != json!([])
            })
        {
            return Err(invalid());
        }
        Ok(after)
    }

    pub fn register_recovery(&self, set: &KeySetPrivate, label: &str) -> Result<Value> {
        self.send(Method::POST, "/keys/key0", Some(Self::proof(set, label)?))
    }

    pub fn replace(&self, set: &KeySetPrivate, label: &str, expected: Uuid) -> Result<Value> {
        let mut body = Self::proof(set, label)?;
        body["expected_generation_uid"] = json!(expected);
        self.send(Method::POST, "/keys/replace", Some(body))
    }

    pub fn reset(&self) -> Result<Value> {
        let receipt = self.send(Method::POST, "/keys/reset", Some(json!({})))?;
        let previous = receipt["invalidated_generation"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(invalid)?;
        if receipt["reset"] != true
            || receipt["next_generation"]
                .as_u64()
                .is_none_or(|n| n <= previous)
        {
            return Err(invalid());
        }
        Ok(receipt)
    }

    pub fn revoke(&self, id: Uuid) -> Result<()> {
        let receipt = self.send(Method::DELETE, &format!("/keys/{id}"), None)?;
        if receipt["revoked"] != true
            || !self.audit()?.key_sets.iter().any(|r| {
                r.key_set_id == id
                    && r.revoked_at
                        .as_str()
                        .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
            })
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub fn heal(&self, id: Uuid, kid: &str) -> Result<Value> {
        let receipt = self.send(
            Method::POST,
            &format!("/sessions/{id}/keybag/heal"),
            Some(json!({"asker_sig_kid":kid})),
        )?;
        if receipt["session_id"] != id.to_string()
            || receipt["asker_sig_kid"] != kid
            || !receipt["refreshed"].is_boolean()
            || receipt["expires_at"]
                .as_str()
                .is_none_or(|s| chrono::DateTime::parse_from_rfc3339(s).is_err())
        {
            return Err(invalid());
        }
        Ok(receipt)
    }

    pub fn session_header(&self, id: Uuid) -> Result<(SessionRecord, bool)> {
        let body = self.send(Method::GET, &format!("/sessions/{id}"), None)?;
        let private = match body.get("private") {
            None => false,
            Some(v) => v.as_bool().ok_or_else(invalid)?,
        };
        let row: SessionRecord = serde_json::from_value(body).map_err(|_| invalid())?;
        if row.id != id.to_string() {
            return Err(invalid());
        }
        Ok((row, private))
    }

    pub fn keybag(&self, id: Uuid) -> Result<Keybag> {
        Keybag::parse(
            id,
            &self.send(Method::GET, &format!("/sessions/{id}/keybag"), None)?,
        )
    }

    /// Fetch only an earlier published bag. The caller must still unlock
    /// its own signed stanza against the live registry and local pins.
    pub fn prior_keybag(&self, id: Uuid, epoch: u32, current: u32) -> Result<Keybag> {
        crate::private::bag::check_epoch(current)?;
        if epoch == 0 || epoch >= current {
            return Err(invalid());
        }
        let body = self.send(Method::GET, &format!("/sessions/{id}/keybag/{epoch}"), None)?;
        let bag = Keybag::parse(id, &body)?;
        if bag.epoch() != epoch || bag.public_key().is_none() {
            return Err(invalid());
        }
        Ok(bag)
    }

    /// Confirm publication against a fresh read, including the previous
    /// stanzas on additive grants.
    pub fn publish(&self, write: &PreparedWrite) -> Result<Keybag> {
        let id = write.session_id();
        let epoch = write.epoch();
        let receipt = self.send(
            Method::PUT,
            &format!("/sessions/{id}/keybag/{epoch}"),
            Some(write.body()),
        )?;
        if receipt["stored"] != true || receipt["epoch"] != epoch {
            return Err(invalid());
        }
        let served = self.keybag(id).map_err(|_| invalid())?;
        write.confirm(&served)?;
        Ok(served)
    }
}
