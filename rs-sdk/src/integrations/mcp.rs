//! Authenticated Streamable HTTP for the integrations facade. One invocation
//! owns its negotiated headers; the stateless facade has no persistent stream.
use super::{IntegrationsApiError, IntegrationsClient, IntegrationsError};
use reqwest::{blocking::Response, header::HeaderValue};
use secrecy::ExposeSecret;
use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    io::{BufRead, BufReader},
    time::Duration,
};

const PROTOCOLS: [&str; 5] = [
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];

/// A negotiated integrations client. List and call use the same session.
pub struct IntegrationsMcp<'a> {
    api: IntegrationsClient<'a>,
    version: Option<String>,
    session: Option<HeaderValue>,
    id: u64,
}

fn invalid() -> IntegrationsApiError {
    IntegrationsError::new(502, "Invalid integrations MCP response").into()
}

impl<'a> IntegrationsClient<'a> {
    /// Initialize with the same bearer and base used for integrations REST.
    pub fn mcp(&self) -> Result<IntegrationsMcp<'a>, IntegrationsApiError> {
        let mut client = IntegrationsMcp {
            api: self.clone(),
            version: None,
            session: None,
            id: 0,
        };
        let hello = client.request(
            "initialize",
            json!({
                "protocolVersion":PROTOCOLS[0],"capabilities":{},
                "clientInfo":{"name":"hyper-cli","version":env!("CARGO_PKG_VERSION")}
            }),
        )?;
        let version = hello["protocolVersion"]
            .as_str()
            .filter(|v| PROTOCOLS.contains(v))
            .ok_or_else(invalid)?;
        if !hello["capabilities"]["tools"].is_object() {
            return Err(invalid());
        }
        client.version = Some(version.into());
        client.post(
            &json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            60,
        )?;
        Ok(client)
    }
}

impl IntegrationsMcp<'_> {
    fn post(&mut self, body: &Value, seconds: u64) -> Result<Response, IntegrationsApiError> {
        let mut request = self
            .api
            .client
            .http
            .post(self.api.url("mcp"))
            .bearer_auth(self.api.client.api_key.expose_secret())
            .header("Accept", "application/json, text/event-stream")
            .timeout(Duration::from_secs(seconds))
            .json(body);
        if let Some(version) = &self.version {
            request = request.header("MCP-Protocol-Version", version);
        }
        if let Some(session) = &self.session {
            request = request.header("Mcp-Session-Id", session.clone());
        }
        let response = request
            .send()
            .map_err(|_| IntegrationsError::new(502, "Integrations MCP transport failed"))?;
        if !response.status().is_success() {
            return Err(IntegrationsError::new(
                response.status().as_u16(),
                "Integrations MCP request failed",
            )
            .into());
        }
        if self.version.is_none() {
            self.session = response.headers().get("Mcp-Session-Id").cloned();
        }
        Ok(response)
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, IntegrationsApiError> {
        self.id += 1;
        let request = json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params});
        let response = self.post(&request, if method == "tools/call" { 90 } else { 60 })?;
        let mut reply: Value = if response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.starts_with("text/event-stream"))
        {
            event_response(response)?
        } else {
            response.json().map_err(|_| invalid())?
        };
        if reply["jsonrpc"] != "2.0"
            || reply["id"] != self.id
            || reply.get("error").is_some()
            || !reply["result"].is_object()
        {
            return Err(invalid());
        }
        Ok(reply["result"].take())
    }

    /// Fetch every advertised tool, retaining schemas and extension fields.
    pub fn list_tools(&mut self) -> Result<Vec<Value>, IntegrationsApiError> {
        let mut tools = Vec::new();
        let mut params = json!({});
        let mut cursors = HashSet::new();
        loop {
            let page = self.request("tools/list", params)?;
            for tool in page["tools"].as_array().ok_or_else(invalid)? {
                if tool["name"].as_str().is_none_or(str::is_empty)
                    || !tool["inputSchema"].is_object()
                {
                    return Err(invalid());
                }
                tools.push(tool.clone());
            }
            let Some(cursor) = page.get("nextCursor") else {
                break;
            };
            let cursor = cursor.as_str().ok_or_else(invalid)?;
            if !cursors.insert(cursor.to_owned()) {
                return Err(IntegrationsError::new(
                    502,
                    "integrations MCP returned a repeated pagination cursor",
                )
                .into());
            }
            params = json!({"cursor":cursor});
        }
        Ok(tools)
    }

    /// Invoke once; `isError` is part of the tool result, not a transport failure.
    pub fn call_tool(
        &mut self,
        name: &str,
        arguments: Map<String, Value>,
    ) -> Result<Value, IntegrationsApiError> {
        let mut result = self.request("tools/call", json!({"name":name,"arguments":arguments}))?;
        if !result["content"].is_array() || result.get("isError").is_some_and(|v| !v.is_boolean()) {
            return Err(invalid());
        }
        if result["isError"] == true {
            redact(&mut result, self.api.client.api_key.expose_secret());
        }
        Ok(result)
    }
}

fn redact(value: &mut Value, key: &str) {
    if key.is_empty() {
        return;
    }
    match value {
        Value::String(s) => *s = s.replace(key, "[REDACTED]"),
        Value::Array(values) => values.iter_mut().for_each(|v| redact(v, key)),
        Value::Object(map) => {
            for (name, mut v) in std::mem::take(map) {
                redact(&mut v, key);
                map.insert(name.replace(key, "[REDACTED]"), v);
            }
        }
        _ => {}
    }
}

// A POST can deliver notifications before its JSON-RPC response.
fn event_response(response: Response) -> Result<Value, IntegrationsApiError> {
    let mut data = String::new();
    for line in BufReader::new(response).lines() {
        let line = line.map_err(|_| invalid())?;
        if let Some(part) = line.strip_prefix("data:") {
            data.push_str(part.trim_start());
            data.push('\n');
        } else if line.is_empty() && !data.is_empty() {
            let event: Value = serde_json::from_str(&data).map_err(|_| invalid())?;
            if event.get("id").is_some() {
                return Ok(event);
            }
            data.clear();
        }
    }
    Err(invalid())
}
