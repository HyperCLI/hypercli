//! Host-side computer-use lane: the cua-driver clamp and the endpoint-owned
//! observe carriage. The paired stream speaks the browser-lane grammar
//! (four-byte big-endian length-prefixed UTF-8 JSON, ≤1,048,576 bytes per
//! document, ≤65,536 chunks, buffered across arbitrary splits). No ACP
//! method, credential or relay ticket crosses this boundary; the driver sees
//! only the generated bounded-mode capability manifest and a sanitized env.
use super::{failed, Ws, HANDSHAKE};
use crate::host_access::{validate_computer, ComputerScope, ComputerVerb, HostError, Resource};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    io,
    num::{NonZeroU16, NonZeroU32},
    path::PathBuf,
    process::Stdio,
    sync::Arc,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Mutex,
    time::timeout,
};
use tokio_tungstenite::tungstenite::{protocol::Role, Message};
use uuid::Uuid;

type Result<T> = std::result::Result<T, HostError>;

/// One carriage document is at most 1 MiB of UTF-8 JSON, prefix excluded.
const MAX_MESSAGE_BYTES: usize = 1_048_576;
/// Relay chunks are at most 65,536 bytes; larger documents are split.
const MAX_CHUNK_BYTES: usize = 65_536;
/// Defensive cap on the chunks assembled into one document.
const MAX_CHUNKS: usize = 65_536;

/// Explicit driver override; PATH resolution is the fallback.
const DRIVER_ENV: &str = "HYPER_CUA_DRIVER";
#[cfg(windows)]
const DRIVER_NAME: &str = "cua-driver.exe";
#[cfg(not(windows))]
const DRIVER_NAME: &str = "cua-driver";

/// Encode one carriage document as relay-sized binary chunks.
fn encode_message(value: &Value) -> Result<Vec<Vec<u8>>> {
    let body = serde_json::to_vec(value)?;
    if body.len() > MAX_MESSAGE_BYTES {
        return Err(failed("carriage document exceeds 1048576 bytes"));
    }
    let mut frame = (body.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(&body);
    Ok(frame.chunks(MAX_CHUNK_BYTES).map(<Vec<u8>>::from).collect())
}

/// Reassembles length-prefixed JSON documents from arbitrary relay chunks.
#[derive(Default)]
pub(super) struct CarriageDecoder {
    buffer: Vec<u8>,
    chunks: usize,
}

impl CarriageDecoder {
    fn push(&mut self, chunk: &[u8]) -> Result<Vec<Value>> {
        if chunk.is_empty() {
            return Ok(Vec::new());
        }
        self.chunks += 1;
        if self.chunks > MAX_CHUNKS {
            return Err(failed("carriage chunk budget exceeded"));
        }
        self.buffer.extend_from_slice(chunk);
        if self.buffer.len() > 4 + MAX_MESSAGE_BYTES {
            return Err(failed("carriage document exceeds 1048576 bytes"));
        }
        let mut messages = Vec::new();
        while self.buffer.len() >= 4 {
            let length = u32::from_be_bytes([
                self.buffer[0],
                self.buffer[1],
                self.buffer[2],
                self.buffer[3],
            ]) as usize;
            if length > MAX_MESSAGE_BYTES {
                return Err(failed("carriage document exceeds 1048576 bytes"));
            }
            if self.buffer.len() < 4 + length {
                break;
            }
            let rest = self.buffer.split_off(4 + length);
            let document = serde_json::from_slice(&self.buffer[4..])?;
            self.buffer = rest;
            self.chunks = 0;
            messages.push(document);
        }
        Ok(messages)
    }
}

/// Resolve the pinned driver: the explicit env override first, then PATH.
/// The returned binary is verified through its own `manifest` output.
fn resolve_driver(read_env: &(dyn Fn(&str) -> Option<String> + Sync)) -> Result<PathBuf> {
    if let Some(raw) = read_env(DRIVER_ENV) {
        let raw = raw.trim().to_owned();
        if raw.is_empty() {
            return Err(failed("HYPER_CUA_DRIVER is empty"));
        }
        let path = PathBuf::from(raw);
        if !path.is_file() {
            return Err(failed("HYPER_CUA_DRIVER does not name the driver binary"));
        }
        return Ok(path);
    }
    let path = read_env("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(DRIVER_NAME);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err(failed(
        "cua-driver was not found; set HYPER_CUA_DRIVER to the pinned driver binary",
    ))
}

/// Contract floor check: the resolved binary must report the machine-readable
/// CLI manifest shape before it can be trusted as the observe driver.
async fn verify_driver_contract(driver: &std::path::Path) -> Result<()> {
    let output = timeout(HANDSHAKE, async {
        Command::new(driver)
            .arg("manifest")
            .stdin(Stdio::null())
            .output()
            .await
    })
    .await
    .map_err(failed)?
    .map_err(failed)?;
    if !output.status.success() {
        return Err(failed("cua-driver manifest exited with a failure status"));
    }
    let manifest: Value = serde_json::from_slice(&output.stdout)?;
    let invocation = manifest
        .get("mcp_invocation")
        .and_then(Value::as_object)
        .ok_or_else(|| failed("cua-driver manifest has no mcp_invocation"))?;
    if manifest.get("schema_version").and_then(Value::as_str) != Some("1")
        || manifest
            .get("binary_version")
            .is_none_or(|value| !value.is_string())
        || invocation
            .get("command")
            .is_none_or(|value| !value.is_string())
        || invocation
            .get("args")
            .is_none_or(|args| args.as_array().is_none_or(|items| items.is_empty()))
    {
        return Err(failed(
            "cua-driver manifest does not satisfy the contract floor",
        ));
    }
    Ok(())
}

/// Generate the launch-fixed, deny-by-default bounded-mode capability
/// manifest from the granted Resource. `allow.tools` names exactly the
/// granted observe verbs; `resources.desktop.display` admits display-class
/// observation only for a desktop scope. The driver's manifest model has no
/// "any window" or "any app" wildcard, so exact-target observation is refused
/// by the driver and surfaced verbatim.
fn capability_manifest(
    verbs: &[ComputerVerb],
    scope: ComputerScope,
    duration_seconds: NonZeroU16,
) -> String {
    let mut manifest = format!(
        "version: 3\nexpires_after: {}s\nidle_timeout: {}s\nresources:\n  desktop:\n    display: {}\nallow:\n  tools:\n",
        duration_seconds.get(),
        duration_seconds.get(),
        matches!(scope, ComputerScope::Desktop)
    );
    for verb in verbs {
        manifest.push_str("    - ");
        manifest.push_str(verb.as_str());
        manifest.push('\n');
    }
    manifest
}

/// One driver child and its clamp. The action budget and the screenshot gate
/// are counted here: the driver has no budget of its own.
pub(super) struct ComputerSession {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    manifest_path: PathBuf,
    budget: u32,
    verbs: Vec<ComputerVerb>,
    screenshots: bool,
    next_id: u64,
    /// Inline publishers sweep the driver's own process group; a share
    /// worker leaves the child in the worker's group so the publisher's
    /// retirement SIGKILL reaches the whole tree.
    #[cfg(unix)]
    inline_group: Option<i32>,
}

impl Drop for ComputerSession {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.manifest_path);
        #[cfg(unix)]
        unsafe {
            if let Some(group) = self.inline_group {
                libc::kill(-group, libc::SIGKILL);
            }
        }
        let _ = self.child.start_kill();
    }
}

fn refusal(id: Value, code: &str, message: &str) -> Value {
    json!({"id": id, "ok": false, "error": {"code": code, "message": message}})
}

impl ComputerSession {
    /// Resolve and verify the driver, write the manifest, spawn the child and
    /// complete its MCP handshake. Failing any step is an honest error: the
    /// exposure is never served by a half-clamped driver.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn start(
        verbs: &[ComputerVerb],
        scope: ComputerScope,
        duration_seconds: NonZeroU16,
        max_actions: u32,
        screenshots: bool,
        in_worker: bool,
        read_env: &(dyn Fn(&str) -> Option<String> + Sync),
    ) -> Result<Self> {
        validate_computer(
            verbs,
            duration_seconds,
            NonZeroU32::new(max_actions.max(1)).unwrap(),
        )
        .map_err(failed)?;
        let driver = resolve_driver(read_env)?;
        verify_driver_contract(&driver).await?;
        let manifest = capability_manifest(verbs, scope, duration_seconds);
        let manifest_path =
            std::env::temp_dir().join(format!("hypercli-computer-{}", Uuid::new_v4().simple()));
        std::fs::write(&manifest_path, manifest.as_bytes()).map_err(failed)?;
        #[cfg(unix)]
        std::fs::set_permissions(&manifest_path, {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::Permissions::from_mode(0o600)
        })
        .map_err(failed)?;

        let mut cmd = Command::new(&driver);
        cmd.args(["mcp", "--legacy-mcp", "--direct"]);
        if !screenshots {
            // The driver's own clamp: request tools without screenshots and
            // replace any image block with a text note.
            cmd.arg("--text-only");
        }
        cmd.env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        #[cfg(unix)]
        if !in_worker {
            cmd.process_group(0);
        }
        #[cfg(windows)]
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        for key in ["PATH", "SystemRoot", "HOME", "TMPDIR", "TEMP"] {
            if let Some(value) = read_env(key) {
                cmd.env(key, value);
            }
        }
        cmd.env("CUA_DRIVER_PERMISSION_MODE", "bounded");
        cmd.env("CUA_DRIVER_CAPABILITY_MANIFEST_FILE", &manifest_path);
        cmd.env("CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED", "1");
        cmd.env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "0");
        let mut child = cmd.spawn().map_err(failed)?;
        #[cfg(unix)]
        let inline_group = if in_worker {
            None
        } else {
            Some(child.id().unwrap() as i32)
        };
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let mut session = Self {
            child,
            stdin,
            stdout,
            manifest_path,
            budget: max_actions,
            verbs: verbs.to_vec(),
            screenshots,
            next_id: 1,
            #[cfg(unix)]
            inline_group,
        };
        session.handshake().await?;
        Ok(session)
    }

    /// The legacy MCP initialize flow over the driver's stdio.
    async fn handshake(&mut self) -> Result<()> {
        let request = json!({
            "jsonrpc": "2.0", "id": self.next_id, "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18", "capabilities": {},
                "clientInfo": {"name": "hyper-proxy", "version": env!("CARGO_PKG_VERSION")}
            }
        });
        self.next_id += 1;
        let reply = self.rpc(&request).await?;
        if reply.get("result").is_none() {
            return Err(failed("cua-driver initialize was refused"));
        }
        let initialized = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        self.write_line(&initialized).await
    }

    async fn write_line(&mut self, value: &Value) -> Result<()> {
        let mut line = serde_json::to_string(value)?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(failed)?;
        self.stdin.flush().await.map_err(failed)
    }

    /// One JSON-RPC exchange on the driver stdio, skipping notifications.
    async fn rpc(&mut self, request: &Value) -> Result<Value> {
        let id = request["id"].clone();
        self.write_line(request).await?;
        let mut line = String::new();
        loop {
            line.clear();
            let read = self.stdout.read_line(&mut line).await.map_err(failed)?;
            if read == 0 {
                return Err(failed("cua-driver stdio closed"));
            }
            if line.trim().is_empty() {
                continue;
            }
            if line.len() > MAX_MESSAGE_BYTES + 1024 {
                return Err(failed("cua-driver reply exceeds the carriage limit"));
            }
            let reply: Value = serde_json::from_str(line.trim())?;
            if reply.get("id") == Some(&id) {
                return Ok(reply);
            }
            // Notifications and unrelated frames are not ours to interpret.
        }
    }

    /// Serve one decoded carriage request. The driver's own structured
    /// refusals are surfaced verbatim; worker-side refusals (verb, budget,
    /// screenshots) carry an explicit code.
    pub(super) async fn observe(&mut self, request: &Value) -> Value {
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let verb = request
            .get("verb")
            .and_then(Value::as_str)
            .and_then(|name| name.parse::<ComputerVerb>().ok());
        let Some(verb) = verb else {
            return refusal(
                id,
                "verb_not_granted",
                "the observe verb is not part of this grant",
            );
        };
        if !self.verbs.contains(&verb) {
            return refusal(
                id,
                "verb_not_granted",
                "the observe verb is not part of this grant",
            );
        }
        let arguments = request.get("arguments").cloned().unwrap_or(json!({}));
        let arguments = if arguments.is_null() {
            json!({})
        } else {
            arguments
        };
        if !arguments.is_object() {
            return refusal(
                id,
                "invalid_arguments",
                "observe arguments must be an object",
            );
        }
        if !self.screenshots
            && (arguments.get("include_screenshot").and_then(Value::as_bool) == Some(true)
                || arguments.get("screenshot_out_file").is_some())
        {
            return refusal(
                id,
                "screenshots_not_granted",
                "the grant does not allow screenshots",
            );
        }
        if self.budget == 0 {
            return refusal(
                id,
                "action_budget_exhausted",
                "the granted action budget is spent",
            );
        }
        self.budget -= 1;
        let call = json!({
            "jsonrpc": "2.0", "id": self.next_id, "method": "tools/call",
            "params": {"name": verb.as_str(), "arguments": arguments}
        });
        self.next_id += 1;
        match self.rpc(&call).await {
            Ok(reply) => match reply.get("result") {
                Some(result) => json!({
                    "id": id,
                    "ok": !result.get("isError").and_then(Value::as_bool).unwrap_or(false),
                    "result": result
                }),
                None => refusal(
                    id,
                    "driver_error",
                    reply
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("cua-driver returned a JSON-RPC error"),
                ),
            },
            Err(error) => refusal(id, "driver_transport", &error.to_string()),
        }
    }
}

/// Serve one paired relay leg: decode carriage requests, answer each through
/// the shared session. Sessions serialize through the driver's single stdio.
pub(super) async fn serve_computer(ws: Ws, session: Arc<Mutex<ComputerSession>>) -> Result<()> {
    let (mut sink, mut source) = ws.split();
    let mut decoder = CarriageDecoder::default();
    while let Some(frame) = source.next().await {
        match frame.map_err(failed)? {
            Message::Binary(bytes) => {
                for request in decoder.push(&bytes)? {
                    let reply = session.lock().await.observe(&request).await;
                    for chunk in encode_message(&reply)? {
                        sink.send(Message::binary(chunk)).await.map_err(failed)?;
                    }
                }
            }
            Message::Ping(_) | Message::Pong(_) => (),
            _ => break,
        }
    }
    Ok(())
}

/// Run one credential-free computer share worker until EOF on the parent
/// pipe. The handshake is the share-worker lane: one bounded Resource, a
/// ready byte, then fixed-size rendezvous records. The pinned driver child
/// starts before the ready byte so a missing or unusable driver fails the
/// worker launch honestly, and the publisher's retirement SIGKILL of the
/// worker's group sweeps the driver with it.
pub async fn run_computer_worker() -> Result<()> {
    let mut input = tokio::io::stdin();
    let length = input.read_u32().await.map_err(failed)? as usize;
    if length > super::proxy::MAX_RESOURCE {
        return Err(failed("share configuration too large"));
    }
    let mut bytes = vec![0; length];
    input.read_exact(&mut bytes).await.map_err(failed)?;
    let Resource::Computer {
        verbs,
        scope,
        duration_seconds,
        max_actions,
        screenshots,
    } = serde_json::from_slice::<Resource>(&bytes)?
    else {
        return Err(failed("computer worker requires a computer resource"));
    };
    let read_env = |name: &str| std::env::var(name).ok();
    let session = ComputerSession::start(
        &verbs,
        scope,
        duration_seconds,
        max_actions.get(),
        screenshots,
        true,
        &read_env,
    )
    .await?;
    let mut stdout = tokio::io::stdout();
    stdout.write_u8(1).await.map_err(failed)?;
    stdout.flush().await.map_err(failed)?;
    let session = Arc::new(Mutex::new(session));
    let mut legs = tokio::task::JoinSet::new();
    let mut record = [0u8; 42];
    loop {
        match input.read_exact(&mut record).await {
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(failed(e)),
        }
        while legs.try_join_next().is_some() {}
        if legs.len() >= 16 {
            continue;
        }
        let session = session.clone();
        legs.spawn(async move {
            let stream = match super::proxy::connect_rendezvous(&record).await {
                Ok(stream) => stream,
                Err(error) => {
                    tracing::warn!(target: "hyper_proxy", %error, "computer rendezvous failed");
                    return Err(failed(error));
                }
            };
            tracing::info!(target: "hyper_proxy", "computer stream paired");
            let result =
                serve_computer(super::proxy::local_socket(stream, Role::Client).await, session)
                    .await;
            tracing::info!(target: "hyper_proxy", success = result.is_ok(), "computer stream closed");
            result
        });
    }
    legs.shutdown().await;
    Ok(())
}

/// The runtime-side carriage client used by `HostRuntime::computer`.
pub(super) struct CarriageClient {
    sink: futures_util::stream::SplitSink<Ws, Message>,
    source: futures_util::stream::SplitStream<Ws>,
    decoder: CarriageDecoder,
    next_id: u64,
}

impl CarriageClient {
    pub(super) fn new(ws: Ws) -> Self {
        let (sink, source) = ws.split();
        Self {
            sink,
            source,
            decoder: CarriageDecoder::default(),
            next_id: 1,
        }
    }

    /// One observe request. The reply is the endpoint's verbatim carriage
    /// document, correlated by id; other documents are ignored.
    pub(super) async fn observe(&mut self, verb: ComputerVerb, arguments: &Value) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let request = json!({"id": id, "verb": verb.as_str(), "arguments": arguments});
        for chunk in encode_message(&request)? {
            self.sink
                .send(Message::binary(chunk))
                .await
                .map_err(failed)?;
        }
        loop {
            let frame = self
                .source
                .next()
                .await
                .ok_or_else(|| failed("computer carriage closed"))?
                .map_err(failed)?;
            let bytes = match frame {
                Message::Binary(bytes) => bytes,
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => return Err(failed("computer carriage closed")),
            };
            for document in self.decoder.push(&bytes)? {
                if document.get("id").and_then(Value::as_u64) == Some(id) {
                    return Ok(document);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn carriage_round_trips_and_enforces_the_grammar() {
        let document = json!({"id":1,"verb":"list_windows","arguments":{"pid":42}});
        let chunks = encode_message(&document).unwrap();
        assert_eq!(chunks.len(), 1);
        let mut decoder = CarriageDecoder::default();
        // Split and coalesce arbitrarily: one byte at a time, then all at once.
        let flat: Vec<u8> = chunks.concat();
        for byte in &flat[..flat.len() / 2] {
            assert!(decoder.push(&[*byte]).unwrap().is_empty());
        }
        let mut decoded = decoder.push(&flat[flat.len() / 2..]).unwrap();
        assert_eq!(decoded.pop().unwrap(), document);

        // Two documents coalesced into one chunk decode in order.
        let one = encode_message(&json!({"id":2})).unwrap().concat();
        let two = encode_message(&json!({"id":3})).unwrap().concat();
        let mut both = one.clone();
        both.extend_from_slice(&two);
        let decoded = decoder.push(&both).unwrap();
        assert_eq!(decoded.len(), 2);
        assert_eq!(decoded[0]["id"], 2);
        assert_eq!(decoded[1]["id"], 3);

        // A document above the size cap is refused.
        let big = json!({"pad": "x".repeat(1_048_577)});
        assert!(encode_message(&big).is_err());
        // A length prefix above the cap is refused while decoding.
        let mut evil = (MAX_MESSAGE_BYTES as u32 + 1).to_be_bytes().to_vec();
        evil.extend_from_slice(b"{}");
        assert!(CarriageDecoder::default().push(&evil).is_err());
    }

    #[test]
    fn manifest_grants_exactly_the_resource() {
        let manifest = capability_manifest(
            &[ComputerVerb::ListWindows, ComputerVerb::GetWindowState],
            ComputerScope::Desktop,
            NonZeroU16::new(120).unwrap(),
        );
        assert!(manifest.contains("version: 3"));
        assert!(manifest.contains("expires_after: 120s"));
        assert!(manifest.contains("idle_timeout: 120s"));
        assert!(manifest.contains("display: true"));
        assert!(manifest.contains("- list_windows"));
        assert!(manifest.contains("- get_window_state"));
        assert!(!manifest.contains("click"));
        let window = capability_manifest(
            &[ComputerVerb::ListWindows],
            ComputerScope::Window,
            NonZeroU16::new(1).unwrap(),
        );
        assert!(window.contains("display: false"));
    }
}
