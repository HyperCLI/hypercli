# HyperCLI Rust SDK

`hypercli-sdk` is the reusable typed Rust client for HyperCLI managed-agent
deployments. Executable integrations belong in their own top-level packages;
the Buzz provider lives in `acp/buzz-backend-provider/` in the private monorepo.

Backend selects the [managed runtime image](../docs/agents/images.mdx),
including for Buzz launches. Set `CreateDeploymentRequest.image` for an
explicit override or a generic container.

The repository root is the Cargo workspace. Run Rust gates from there:

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo test --workspace --all-features --locked
cargo doc --workspace --all-features --no-deps --locked
cargo package -p hypercli-sdk --allow-dirty --locked
```

The client reads credentials and endpoint configuration from environment
variables and `~/.hypercli/config`. Set `HYPER_HTTP_TRACE_FILE` to append
mode-`0600` JSONL request traces. Trace payloads recursively redact
secret-looking fields, omit authorization headers, and never record response
bodies.

## Encrypted sessions

Enable the optional `private-sessions` feature for
[`hypercli_sdk::private`](src/private/mod.rs). The default client is keyless.
Keep custody files private and epoch secrets in memory. Enabling the feature
does not register a device or grant access to any session.

`registry::Registry` uses the Agents API base and a secret bearer credential.
Run its blocking methods outside an async runtime. `Audit::resolve` verifies
direct, consumed pairing approvals against local custody. Use the resulting
view for signer checks only. Pass explicit recipients to `Keybag::prepare`;
`Registry::publish` checks the stored epoch and stanzas. `history::Reader`
authenticates durable messages within one epoch.

Run the v2 interoperability tests from the repository root:

```bash
cargo test --locked -p hypercli-sdk --features private-sessions --test private_golden
```

The SDK uses MIT terms except for the Apache-2.0 files identified by SPDX
headers in `src/private/` and `tests/`. The Apache license is included in
`LICENSE-APACHE`.

## File downloads and render waits

`client.files().download_url(file_id)?` returns a `secrecy::SecretString`.
The SDK authenticates the product GET and returns the signed `Location`
without following it. Use `secrecy::ExposeSecret` only when handing the URL
to a downloader. Keep it out of logs and omit account headers on storage requests.

`client.renders().wait(render_id, RenderWaitOptions::default())?` polls full
render records every five seconds. Inspect `render.state` case-insensitively:
`completed`, `failed` and `cancelled` all return the record, including available
`result_url`, `result_file_id` and `error` fields. Only `completed` means success.
`Render` debug output omits URLs and error text. Serialized records still
contain them, so keep those records out of logs.

Match `HyperCliError::RenderWaitTimeout { last_state }` to report the last
observed state (`"unknown"` if unavailable). Other read failures propagate,
including an earlier HTTP timeout. Waiting never submits or cancels a render.
Each wait read uses a single HTTP attempt
with the smaller of the remaining budget and the configured request timeout
(30 seconds by default). When injecting builders, set `ClientConfig.timeout`
for these reads because the per-request deadline overrides the builder timeout.

The default one-hour timeout allows one extra 30-minute queue window and
up to five minutes from `started_at` for an active render. After a successful
poll, a fresh read can cross the deadline to determine which extension applies.
It is bounded by the request timeout and the largest unused grace window,
and counts against the extension. Terminal records return immediately.

The account `/api/flow/renders/{id}` projection omits `started_at`. Agents
reads may supply it. As in Python and TypeScript, a missing start time
qualifies for queue grace only, even when the state says `running`.
For a strict limit:

```rust,ignore
use hypercli_sdk::RenderWaitOptions;
use std::time::Duration;

let render = client.renders().wait(render_id, RenderWaitOptions {
    timeout: Duration::from_secs(90),
    queue_grace: Duration::ZERO,
    active_grace: Duration::ZERO,
    ..Default::default()
})?;
```

## Room access

Use `client.rooms()` for the authenticated Room product WebSocket. Its `me`,
`get_session`, `session_document`, `get_messages`, `history_document`,
`rename_session`, `delete_session` and goal operations explicitly select Room
scope. Keep using `client.sessions()` for DMs. Existing Room-only participant,
permission and reaction methods on `sessions()` use the same Room socket.
Binary attachment uploads still use HTTP. A command failure never falls back
to HTTP. Calls share one serialized connection with the client timeout.

On `client.rooms()`, use `get_room_session_budgets`,
`update_room_session_budgets` and `GrantResource::RoomSessions` for a known
Room child. `get_session_budgets`, `update_session_budgets` and
`GrantResource::Sessions` retain standalone HTTP routing. A session UUID alone
does not identify the scope. Parent grants use `GrantResource::Rooms`.

For retryable sends, supply and keep a UUID in `RoomMessageOptions.message_id`.
Otherwise the SDK generates one for this call. A lost result leaves the outcome
unknown. Retry only on explicit action with the same UUID and content. A send
receipt confirms commit; runtime delivery is separate. A permission change may
persist on 503: read the Room session again before taking another action.

Use `rooms().subscribe_session` with `RoomObserverOptions` for a caller-owned
Room stream. Send `()` through the refresh channel on focus or manual reload.
Merge messages and `RoomEvents` by child and sequence. On `RoomRevoked`, clear
that child's data and discard queued activity. On `RoomSessionChanged`, refresh
the affected projection: `get_session` for title, metadata or permissions,
`get_room_session` for settings, and applicable detail and authorized participants
for roster, access or creation changes. `DeploymentEvent::RoomCatalogChanged`
invalidates the visible Room catalog. The caller owns resubscription.

For exports, `rooms().subscribe_session_window(id, limit, options, handler)`
hydrates the latest 1–200 messages. The callback receives the typed event and
the original JSON row for each `Message`, including unknown fields and explicit
nulls. Use the typed event for merged delivery state and apply `RoomReaction`
by child, sequence and message ID. A delivery-only update can omit stale
reaction metadata; retain the newer projection. Gap recovery can read beyond
the initial window. `session_document` and `history_document` return the raw
documents for one-shot reads.

`client.rooms().get_room()` reports `viewer_role`. In `list_room_sessions`,
`has_access == Some(false)` marks an unjoined child summary without budget or
history access. Older servers omit both fields.

`client.rooms().list_native_room_sessions(room_id, agent_id, cursor, limit)`
returns a page of projected child sessions with the caller's authorized agent
bindings. Pass `None` for all matching agents. Each agent slot is `bound` with
an opaque runtime ID or `unbound` with no ID. Page by child with `next_cursor`.
The CLI equivalent is `hyper sessions ls --room-id ROOM_ID --native` with
optional `--agent-id AGENT_ID` and `--json`. Listing reads no native history.

**Compatibility:** `add_participant` and `add_participant_by_email` now return
`RoomParticipantReceipt`, as does `add_room_participant`. Match `Joined(room)`
for a boxed `RoomRecord` or `Unjoined(summary)` for a limited child summary.
The two `_with_prompt` methods now return `RoomWithPrompt<RoomParticipantReceipt>`;
match its `room` field before accessing the roster. Unjoined receipts carry no prompt.

Invite people with `invite_room_member`. After acceptance, `issue_room_admin`
and the owner-only `demote_room_admin` take a new grant ID, the user ID and
the current Room grant ID. Use the active `id` from `list_grants` for child
issuance too; `member_grant_id` may refer to the original admission. Use
`add_room_agent` for your agent to participate in chat. Only the owner can issue
generic agent grants for observation or add another admin to a child. Admins
can add themselves or ordinary members.

## Launch and lifecycle updates

### Session-bound Talk

`HyperCliClient::connect_talk(session_id, agent_id, role)` opens the authenticated
voice socket. Use `TalkRole::Publisher { offer_covered: true }` only when capture
can flush all queued samples. Check `covered_talk()` after connecting: an older
peer can confirm PCM without confirming covered boundaries. Write frames with
`start_turn`, `write_pcm`, and `commit_turn`. Poll `next_event()` for correlated
ASR and ordered Talk events. After `abort_turn`, poll for the correlated terminal
before starting another take. A crossing final never makes the aborted ID eligible.

For `TalkEvent::SealRequested`, finish local capture before calling `control`
with the sealed turn ID and the request's stream and basis sequence. Submission
status and assessments do not imply a commit. Match receipt and terminal IDs
against `SessionMessage::talk_receipt()` from the authorized history or product
`sessionMessage` row. Ordinary Room participant rows carry no recovery evidence.

### Host access

Use `hypercli_sdk::host_access::{HostPublisher, HostRuntime, Resource}`.
On the owner machine, `HostPublisher::register` opens the publishing connection;
`publish(agent_id, resource)` offers one port or literal command to one agent.
Keep the publisher and publication alive. Inside the selected hosted agent,
`HostRuntime::new` takes the Agents WebSocket base, runtime bearer and hosted
START proof. Use `connect(ConnectRequest)` for a loopback forward or
`exec(ExecRequest)` for a one-shot command result. See the
[public types](src/host_access.rs) and [host walkthrough](https://github.com/HyperCLI/hypercli/blob/main/docs/cli/commands/host.mdx).

**Embedding the interactive publisher in a desktop app.** Keep one
`HostPublisher` for the lifetime of the owner's sharing session. Register with
`HostPublisher::register_with_helper(base, bearer, handle, Some(events), helper_path)`;
`events` is an unbounded sender of `HostPublisherEvent`, and `helper_path` is
the installed `hyper-proxy` executable. Keep the bearer and publisher in the
native process. The webview needs request details and opaque request handles.

On `HostPublisherEvent::Request(notice)`, correlate the **original** operation,
agent, session, request ID and host with the DM card. For the owner review, call
`prepare_operation(notice.operation.clone())` and display the returned operation,
including every literal argument and the absolute working-directory path. Keep
that native value and pass it to `publisher.allow_reviewed(notice.handle, reviewed)`
only when the owner approves. Use `publisher.decline(notice.handle)` to refuse.
Review does not probe the requested paths. Allow authorizes the literal selection:
the publisher then resolves the working directory and, on Windows, the `.exe`.
It signs and retains that exact execution plan; claiming does not repeat those
lookups. On Unix a bare program name retains its usual executable-search semantics. A successful send is not a connection:
use `OwnerChoice` for the relay's decision, `Claimed` for consumption, and
`Ready` for the forward's bind. Only application traffic proves that the target
service answered. For an exec, report the observed output and exit status.
Use `publisher.stop(handle)` to revoke; drop the publisher when the user turns
sharing off, logs out, or changes accounts.

To let another process under the same OS user review these requests, call
`publisher.enable_owner_control(OwnerControl::default())` on the mutable
interactive publisher. This is the endpoint used by `hyper-proxy requests`
and `hyper-proxy approve --request ID` (short `-r ID`; `allow --request`
remains a hidden compat alias). An embedded Rust caller can use
`endpoint.requests().await` on the selected `OwnerControl` instance and pass the
returned `PendingApproval.id` to its `allow(id).await`. This review ID is
distinct from the DM request ID. For independent publishers, use
`OwnerControl::named(instance)` and set `HYPER_OWNER_CONTROL_INSTANCE` to
that UUID in the CLI. Dropping the publisher ends its local control service.
When restarting on the same endpoint, use
`publisher.enable_owner_control_after_shutdown(endpoint).await`: on Windows
this allows pending pipe I/O to finish closing, while a live owner still
prevents the replacement from binding. `enable_owner_control` remains fail-fast.

On the agent side, retain the same `HostRuntime` (or a clone) from
`request_access` through `connect` or `exec`. It receives the one-time grant
in the authenticated reply and presents it privately at claim time. A newly
constructed runtime does not inherit it. Do not copy tokens into a card or
save them in chat history.

### ACP working-directory conveniences

The explicit `AcpClient::new_session(cwd)` and `resume_session(cwd,
session_id, replay)` signatures remain supported.
Paths are sent verbatim; the runtime determines their validity.

For platform defaults, call `new_session_default(&platform, deployment_id)` on
an initialized ACP connection. It lazily reads the existing
`GET /deployments/{id}/runtime-paths` using `HyperCliClient`'s configured async
HTTP transport and credentials, then sends ordinary `session/new`. Connecting,
initializing and explicit-cwd calls do not perform this lookup. The REST reader
is also available as `HyperCliClient::deployment_runtime_cwd`.

`resume_session_stored(session_id, replay)` uses cwd retained by successful typed
new/resume calls, or finds that exact session in the paginated standard ACP
catalog. It never uses the current launch default for an existing session and
never creates a replacement if lookup or resume fails. Raw request users can
continue supplying setup explicitly; raw responses are not inspected for caching.

`new_session_default` returns `AcpSetupError`, preserving either the original
platform HTTP error or ACP error. Existing explicit helpers and
`resume_session_stored` return `AcpError`.

```rust,no_run
# use hypercli_sdk::{AcpClient, HyperCliClient};
# async fn setup(acp: &AcpClient, platform: &HyperCliClient) -> Result<(), Box<dyn std::error::Error>> {
let session_id = acp.new_session_default(platform, "deployment-id").await?;
acp.resume_session_stored(&session_id, false).await?;
# Ok(())
# }
```

### Deployment lifecycle

Create the authoritative REST resource, then wait for lifecycle events to wake
REST confirmation:

```rust,no_run
use std::time::Duration;
use hypercli_sdk::{AgentSize, CreateDeploymentRequest, HyperCliClient, ManagedRuntime, StartDeploymentRequest};

# async fn example(client: &HyperCliClient) -> Result<(), Box<dyn std::error::Error>> {
let mut request = CreateDeploymentRequest::new(ManagedRuntime::Openclaw);
request.name = Some("docs-demo".into());
request.size = Some(AgentSize::Small);
request.sync_exclude = Some(vec![]); // whole-root sync

let created = client.create_deployment(&request)?;
let created = client
    .wait_deployment_state(&created.id, &["stopped"], &["failed", "deleted"], Duration::from_secs(330))
    .await?;
let start = StartDeploymentRequest::new();
client.start_deployment(&created.id, &start)?;
let running = client
    .wait_deployment_running(&created.id, Duration::from_secs(300))
    .await?;
println!("{} {}", running.id, running.state);
# Ok(())
# }
```

Lifecycle mutations remain separate calls:
`start_deployment(id, request)`, `stop_deployment(id, options)`,
`archive_deployment(id, options)`, `restore_deployment(id, options)`, and
`delete_deployment(id, options)`. Archive and restore never launch the
runtime. All four lifecycle options accept `dry_run`; a dry run returns the
current agent state without mutating anything.

For a newly issued hostname, consumers can use
`wait_deployment_running_settled(&created.id, timeout, None)`.  It waits for
the API state and then applies the bounded
`DEFAULT_HOSTNAME_SETTLE_DELAY` (15 seconds) locally before the first health
request; it does not perform a DNS probe or keep a backend transaction open.

`subscribe_deployments()` provides flat, best-effort transition hints. Keep its
synchronous callback small—for example, send the event into an application
channel—and let the consumer call `get_deployment()` or
`list_deployments_with_capacity()`. The SDK connects and authenticates the user
socket and waits for `ready` before delivering transitions. The state waiters
open that socket before their authoritative REST snapshot. There is no client
ACK or durable client outbox.
Transition events carry `agent_id` for local filtering plus `state`, `reason`, `error`, and
`message` and `launch_epoch`, but remain invalidations rather than authoritative snapshots.

Metrics and exec use short-lived token-scoped one-shot WebSockets. File writes
mint `/files/token` access and PUT directly to the HTTPS Reef endpoint with
sync-root-relative paths; redirects are rejected. Per-file writes are limited
to 100 MiB (`AGENT_FILE_WRITE_MAX_BYTES`, the Cloudflare edge request-body cap
on the agent hostname); split larger data across files or sync it via the
agent's own tooling.

`Deployment.state` remains an open string so future server states continue to
parse. Placement, runtime, and optional finalize epochs are
opaque correlation hints; REST is the snapshot.

Canonical deployment lifecycle snapshots currently use `CREATING`, `STARTING`,
`RESTORING`, `RUNNING`, `STOPPING`, `STOPPED`, `ARCHIVING`, `ARCHIVED`,
`FAILED`, and `DELETED`. `CREATING` is fresh admission, `STARTING` resumes a
warm retained agent, and `RESTORING` hydrates a cold agent from its exact
archive checkpoint. `STOPPED` is warm and
`ARCHIVING` is transitional. `ARCHIVED` is the Backend-persisted,
cold-restorable terminal projection after Lagoon drops its agent task,
namespace, PVC, and local S3 copy. `DELETED` is Backend-only, terminal, and
normally hidden from user reads. Consumers should display and wait on these
values, not reproduce the server lifecycle machine. `reason` is an open string with a
stable transition cause such as `start`, `api_stop`,
`runtime_exit`, `timeout`, or `delete`; `error` is a failure code when present,
and `message` is human-readable context.

START uses the launch configuration already stored on the backend. Put launch
configuration on `CreateDeploymentRequest` or replace it while stopped with
`UpdateDeploymentRequest::launch_config`; `StartDeploymentRequest` only carries
start options such as `dry_run`. Omit both sync selectors on create/update or
use `sync_exclude: Some(vec![])` for whole-root sync.
`sync_include: Some(vec![])` is invalid; a present include must contain at least
one path. Root-wide excludes such as `sync_exclude: Some(vec!["*".into()])` are
invalid. CREATE rejects requests that set both selectors.

OpenClaw helpers expose constants and env builders rather than new public struct
fields for `OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN` and `OPENCLAW_TRUSTED_PROXIES`,
so existing public struct literals remain source-compatible. Both envs are
comma-separated full replacements for the corresponding OpenClaw gateway config
lists.

## ACP and platform sessions

`AcpClient` uses vanilla **ACP v1** end to end.
The Rust transport remains one-shot: callers explicitly connect and initialize,
and own reconnection policy. Requests preserve native responses and refusals;
prompt completion is the correlated terminal result, including its `stopReason`.

`new_session(cwd)` and `resume_session(cwd, id)` take the original
runtime-host path (including Windows paths when appropriate). Paths are never
resolved on the SDK host or replaced with a guessed default. Only the runner or
hosted runtime resolves configured paths, including paths relative to runtime
`~/.hypercli`; pass its concrete absolute result or an explicit valid absolute
override verbatim. For existing sessions, obtain the original cwd from standard
session discovery or stored native setup, not the current launch default.
`new_session_default` uses the platform runtime-path read; `resume_session_stored`
uses retained setup or standard catalog discovery. There is no client-side full
history load: history pages come from the REST messages API, and managed native
reconciliation belongs to Backend, which drives `session/load` on its own import
leg. `list_sessions` uses the standard ACP catalog.
`close_session` closes remote session resources; `close` releases the transport.
`cancel` only queues a notification, not an acknowledgment that execution stopped.

Platform metadata and retained history use the new **async** `client.sessions()`
API, sharing the parent's agents base URL, credentials and injected async HTTP
client:

```rust,no_run
use hypercli_sdk::{AcpClient, HyperCliClient, SessionMessagesOptions};
use serde_json::json;

# async fn example(client: &HyperCliClient, proxy_url: &str, key: &str, agent_id: &str, runtime_cwd: &str)
# -> Result<(), Box<dyn std::error::Error>> {
let acp = AcpClient::connect(proxy_url, key).await?;
acp.initialize().await?;
// Concrete absolute cwd supplied by the runtime authority or an explicit override.
let session_id = acp.new_session(runtime_cwd).await?;
let result = acp.submit_prompt(
    &session_id, vec![json!({"type": "text", "text": "Summarize the project"})],
).await?;
println!("{:?}", result.stop_reason);
let sessions = client.sessions();
let detail = sessions.get_session(&session_id).await?;
println!("{:?}: {:?}", detail.summary_text, detail.agent_state);
let history = sessions.get_messages(&session_id, &SessionMessagesOptions::default()).await?;
// history.page.next_cursor is opaque REST pagination, not an ACP replay cursor.
acp.close();
# Ok(())
# }
```

Construct/drop `HyperCliClient` outside a Tokio runtime as required by its existing
blocking transport; session methods themselves use async HTTP. Other session
methods are `list_sessions`, `get_discovery_status`, `request_discovery`,
`search_transcript` and `get_messages_around`.
Unsupported discovery remains an explicit status, not an empty-catalog success.

Detail includes source, summaries, participants, import evidence, `last_message_id`,
`message_count`, `head_seq`, receipts, and nullable `agent_state` (wire `agentState`).
Source and availability values are forward-open strings. Missing detail counters
remain `None`, so an old catalog response is not mistaken for an empty session.
Detail reads best-effort advance user read progress; history reads can also advance
read receipts. Search and around reads do not. All work from retained data even
when the runtime is offline. HTTP failures retain their status.

`take_updates()` is the independent native notification stream. REST receipts and
stable message identities describe retained history; they do not settle ACP
prompts. A disconnected attempted prompt remains uncertain and is never resent
automatically. No private platform fields or history windows are added to ACP.

## Plans and agent capacity

Plan IDs remain `String` values so future and historical plans keep parsing;
`HyperAgentPlan::canonical_id()` recognizes current `solo`, `team`, and `pro`
IDs. Hosted plan access is active when either the subscription count or the
direct-entitlement count is positive:

```rust
let summary = client.entitlements_summary()?;
if summary.has_active_plan() {
    println!("{} active slots", summary.agent_slots.len());
}
```

This summary is the agents source of truth, not Orchestra `/api/auth/me`.
A `401` or `403` is an unknown plan state for that scoped key; callers must not
turn the error into a false no-plan result.

Compatibility list methods still return `Vec<Deployment>`. Use
`list_deployments_with_capacity()` (or the handle-filtered variant) to preserve
the full deployment envelope: saved/running account limits, pooled TPD,
aggregate slot inventory, and entitlement-backed `AgentSlot` records.

## Dynamic routes

The Rust client uses the same typed `RouteConfig` map for launch-time and live
route configuration. Full-map updates are declarative; named updates are
atomic and preserve every other route:

```rust
use std::collections::BTreeMap;
use hypercli_sdk::{RouteConfig, SetDeploymentRoutesRequest};

let mut routes = BTreeMap::new();
routes.insert("web".into(), RouteConfig::new(3000));
let updated = client.set_deployment_routes(
    "self",
    &SetDeploymentRoutesRequest { routes, cors: None },
)?;
```

`routes` contains only reusable desired configuration. Resolved URLs and live
DNS state are returned separately in `route_statuses`. The reserved `self`
selector supports get/status and route operations through a verified runtime-key
binding. Start and stop are owner lifecycle operations. See [managed agent
credentials](../docs/authentication.mdx#managed-agent-credentials).

## Buzz coding-agent launch

`BuzzLaunchConfig` renders the private Buzz identity and behavior onto a typed
`CreateDeploymentRequest` while deriving the executable command, arguments,
and MCP bridge from the selected coding runtime:

```rust
use hypercli_sdk::{BuzzLaunchConfig, CreateDeploymentRequest, ManagedRuntime};

let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
let mut buzz = BuzzLaunchConfig::new(agent_nsec, relay_url);
buzz.auth_tag = Some(owner_signed_auth_tag);
buzz.apply_to(&mut request)?;
```

`BuzzLaunchConfig::apply_to` leaves size unset for live backend selection,
adds the stable `app=buzz` deployment tag, and enforces `/home/node`
persistence with UID/GID 1000, no public routes, `restart: false`, and canonical
runtime launch values. Native process exit follows ordinary deployment cleanup,
leaving the deployment stopped. Raw non-Buzz `CreateDeploymentRequest` sizing remains
caller-selected. The config does not implement `Debug` or `Serialize` because
it owns the agent nsec.

`Deployment::is_buzz_managed()` recognizes both the stable tag and legacy
deployments that only carry `buzz_agent=<public-key>`. The SDK exposes list,
start, stop, and delete lifecycle calls; callers must keep delete limited to
the backend's `stopped` state.

`/home/node` remains the persistence and Files API root.
Buzz-specialized images reconcile their nest after mount and run the harness
from `/home/node/.buzz`. OpenCode and Codex consume its `AGENTS.md`; Claude
Code receives `CLAUDE.md -> AGENTS.md`. The Buzz plugin supplies no compiled
prompt or context-injection asset.

For a generic `CreateDeploymentRequest`, whole-root sync is represented by
omitting both selectors or by `sync_exclude: Some(vec![])`. An explicit empty
`sync_include` is invalid, while a nonempty include or exclude selects that
policy. Typed coding-agent requests inject the selected runtime's documented
include default when it has one. Reef continuously uploads new and changed allowed
files from the PVC to object storage, but it is not a two-way mirror and does
not propagate ordinary filesystem deletions. Files API deletes are targeted
remote deletes. Object storage is copied back to the PVC only during explicit
cold restore; ordinary start reuses the retained PVC.

The renderer writes timeout and response-policy values but does not perform the
Desktop provider's cross-field validation. It has no structured Buzz provider
field, so direct Goose callers must supply `GOOSE_PROVIDER` when needed.

Stock Buzz Desktop v0.5.2 invokes backend providers only for `info` and
`deploy`; there is no provider stop or undeploy request. Hosted Buzz implements
no chat shutdown command. Use authenticated HyperCLI lifecycle APIs to stop or
delete deployments.

Stock Buzz expects ACP NDJSON. It skips non-JSON child stdout and there is no
plaintext fallback; the hosted connector auto-publishes completed assistant
text to the channel. The six-runtime SDK matrix, including native
`buzz-agent`, validates representative
rendered request shapes only.

The rendered nsec and caller environment are raw launch environment values.
The agents backend currently persists them in `Agent.launch_config`, and
authenticated deployment read, environment, or exec surfaces may expose them.
Use this integration for sensitive credentials only with that limitation
understood. The default
`RUST_LOG=buzz_acp=info,pool::prompt=info,acp::stream=off` disables ACP stream
content logging; explicitly overriding it can expose generated text in
container logs.

## Native coding-runtime login

Claude Code, Codex, and Kimi Code images expose one normalized wrapper at
`/usr/local/bin/hypercli-runtime-auth`. The SDK fixes both the status and login
commands; Desktop does not have to expose arbitrary remote exec just to render
an authentication button:

`runtime_auth_methods` returns the supported native method list without launching
an ACP probe child. Runtime status/login remain owned by the installed native
runtime-auth wrapper; the retired plugin discovery commands are not used.

```rust,no_run
use std::time::Duration;
use hypercli_sdk::NativeRuntime;

# async fn example(client: &hypercli_sdk::HyperCliClient) -> Result<(), hypercli_sdk::RuntimeAuthError> {
let status = client.runtime_auth_status("deployment-id")?;
if !status.authenticated {
    let mut login = client
        .start_runtime_login(
            "deployment-id",
            NativeRuntime::Codex,
            Duration::from_secs(45),
        )
        .await?;
    let challenge = login.challenge();
    // Open challenge.verification_url and display challenge.user_code.
    login.wait(Duration::from_secs(600)).await?;
}
# Ok(())
# }
```

Claude can request pasted terminal input; call `send_input` and then `wait`.
Codex and Kimi normally return a verification URL plus device code. The shell
token JWT is an opaque, short-lived value: `RuntimeShellToken` is deliberately
non-`Debug` and non-serializable, the HTTP trace omits response bodies, and
WebSocket failures never include the authenticated URL. Only the sanitized
`RuntimeLoginChallenge` should cross a Tauri IPC boundary.
