# HyperCLI SDK

Python SDK for [HyperCLI](https://hypercli.com) - GPU orchestration API.

## Installation

```bash
pip install hypercli-sdk
```

## Setup

Set your API key:

```bash
export HYPER_API_KEY=your_api_key
```

Or create `~/.hypercli/config`:
```
HYPER_API_KEY=your_api_key
```

Or pass directly:
```python
client = HyperCLI(api_key="your_api_key")
```

## Usage

```python
from hypercli import HyperCLI

client = HyperCLI()

# Check balance
balance = client.billing.balance()
print(f"Balance: ${balance.total}")
print(f"Rewards: ${balance.rewards}")

# List transactions
for tx in client.billing.transactions(limit=10):
    print(f"{tx.transaction_type}: ${tx.amount_usd:.4f}")

# Create a job
job = client.jobs.create(
    image="nvidia/cuda:12.0",
    command="python train.py",
    gpu_type="l40s",
    gpu_count=1,
)
print(f"Job ID: {job.job_id}")
print(f"State: {job.state}")

# List jobs
for job in client.jobs.list():
    print(f"{job.job_id}: {job.state}")

# Get job details
job = client.jobs.get("job_id")

# Get job logs
logs = client.jobs.logs("job_id")

# Cancel a job
client.jobs.cancel("job_id")

# Extend runtime
client.jobs.extend("job_id", runtime=7200)

# Get user info
user = client.user.get()
print(f"User: {user.email}")
```

## Hosted Agents & Inference

Once the Backend serves `POST /agents/deployments/atlas`, call
`client.deployments.create_atlas()` without arguments. The result contains
`created` and the bound `deployment`. Retrieving an existing Atlas does not
start it. An older Backend's HTTP error is returned without a generic-create fallback.

With Backend support for `GET /agents/deployments/atlas/slot`,
`client.deployments.is_atlas_slot_used()` returns `False` before the owner has
a designated deployment and `True` once bound, even while stopped. This read
never provisions Atlas. An unsupported endpoint, failed request, or malformed
response raises an error rather than reporting a free slot.
The regular deployment DELETE keeps the slot bound while cleanup is unconfirmed.
After terminal deletion the getter returns `False`; a subsequent enabled
`create_atlas()` creates a fresh deployment with a new ID and product key.
See [managed agent credentials](../docs/authentication.mdx#managed-agent-credentials)
for the owner-wide product key that CREATE and Reset mint and DELETE and Reset deactivate.

Use `client.agent` for discovery and plan metadata, and point the OpenAI SDK at
the hosted inference base URL for chat completions:

```python
from hypercli import HyperCLI
from openai import OpenAI

sdk = HyperCLI(api_key="hyper_api_key", agent_api_key="hyper_api_agent_key")
plans = sdk.agent.plans()
trial = sdk.agent.create_stripe_trial_checkout()
activation = sdk.agent.redeem_grant_code("PROMO123")
renewal = sdk.agent.redeem_grant_code("PROMO123", extend_existing=True)

client = OpenAI(
    api_key="your_hyperagent_api_key",
    base_url="https://api.agents.hypercli.com/v1"
)

response = client.chat.completions.create(
    model="kimi-k3",
    messages=[{"role": "user", "content": "Hello!"}]
)
```

`create_stripe_trial_checkout()` creates the account's one-time Team trial checkout session. `agent.redeem_grant_code()` applies a promo/activation code to the current agents account and returns a typed result with `grant`, `entitlement`, and optional `payment`. Codes create new entitlements by default; pass `extend_existing=True` only for renewal/extension behavior.

**Migrating from raw billing responses:** Replace `sdk.deployments.redeem_grant_code(code)`
with `sdk.agent.redeem_grant_code(str(code))` and read `result.entitlement.plan_id`
instead of `result["entitlement"]["plan_id"]`. Replace `sdk.billing.create_stripe_top_up(amount)`
with `sdk.billing.create_top_up_checkout(amount)` and read `checkout.checkout_url`,
`checkout.session_id`, and `checkout.message` as attributes.

Plan IDs are open strings on the wire so future and historical plans continue
to parse. `plan.canonical_id` recognizes the current `solo`, `team`, and `pro`
IDs. Plan access comes from the agents summary, including direct grants:

```python
summary = sdk.agent.subscription_summary()
if summary.has_active_plan:  # active subscription OR direct entitlement
    print(summary.agent_slots)
```

Do not substitute the Orchestra `/api/auth/me` subscription flag. If the
summary request returns `401` or `403`, the selected key cannot establish plan
state; treat it as unknown rather than as no plan.

## OpenClaw Agents

OpenClaw uses the generic deployment launch surface. `registry_url`,
`registry_auth`, and `sync_root` are generic deployment options. A nonblank
`sync_root` enables Reef persistence; no separate `sync_enabled` field is
serialized. On generic create, no include/exclude policy means the complete
root; `sync_exclude=[]` also excludes nothing. `sync_include=[]` and
root-wide excludes such as `sync_exclude=["*"]` are invalid.
Steady Reef synchronization
is PVC-to-object-storage upload/overwrite, not a two-way mirror: ordinary
filesystem deletes are not propagated, and remote-to-PVC copying occurs only
during explicit cold restore. Each SDK file operation obtains a fresh
files-scoped credential from Backend, then lists, reads, writes, or deletes
directly against the retained Reef server; Backend never carries file bytes.
Per-file writes are limited to 100 MiB (`AGENT_FILE_WRITE_MAX_BYTES`, the
Cloudflare edge request-body cap on the agent hostname); split larger data
across files or sync it via the agent's own tooling.
File paths are relative to `sync_root`, and
`files_list("")` lists the complete root, including dot-directories.
`build_openclaw_desktop_route()` builds the protected `desktop` route for pro
launches; there is no public `openclaw` gateway route (the pod gateway binds
loopback with auth mode `none` as an ACP hop only). Backend selects the managed container image for
regular and desktop-enabled OpenClaw. Supply `image` only for an explicit
override. See [runtime images](../docs/agents/images.mdx).
`create_agent` injects the runtime-specific include defaults documented in
[`coding-runtimes.mdx`](../docs/agents/coding-runtimes.mdx); pass an explicit
nullable policy at create time to select the whole root.
`build_openclaw_trusted_proxies_env([...])` builds the comma-separated
`OPENCLAW_TRUSTED_PROXIES` env, a full replacement for OpenClaw
`gateway.trustedProxies`.

```python
launch_config = build_agent_config(
    image="ghcr.io/example/agent:latest",
    registry_url="registry.example.com",
    registry_auth={"username": "ci", "password": "token"},
)
agent = client.deployments.create(
    name="docs-demo",
    image=launch_config["image"],
    registry_url=launch_config["registry_url"],
    registry_auth=launch_config["registry_auth"],
)
agent = client.deployments.wait_for_state(agent.id, {"stopped"}, timeout=330)
client.deployments.update(agent.id, launch_config=launch_config)
agent = client.deployments.start(agent.id)
agent = client.deployments.wait_running(agent.id, timeout=300)

capacity = client.deployments.list_with_capacity()
print(capacity.max_agents_per_account, capacity.running_agents)
for slot in capacity.agent_slots:
    print(slot.size, slot.plan_id, slot.agent_id)
```

`start()` starts the Backend-stored launch config and does not accept launch
mutation options. Change launch settings through
`update(..., launch_config=...)` before starting.

`archive()` returns the accepted `ARCHIVING` Agent projection. `delete()` uses
HTTP 200 to accept a durable soft delete; cluster-local cleanup continues in
the background, so that response is not cleanup completion.

`list()` remains the compatibility list of agents. `list_with_capacity()`
preserves the full deployment envelope: saved/running account limits, pooled
TPD, aggregate slot inventory, and individual entitlement-backed agent slots.

For a long-lived UI, subscribe to thin invalidations and refresh REST in the
handler:

```python
import asyncio

async def changed(_event):
    agents = await asyncio.to_thread(client.deployments.list)
    render(agents)

async def snapshot():
    agents = await asyncio.to_thread(client.deployments.list)
    render(agents)

stop = asyncio.Event()
await client.deployments.subscribe(changed, stop_event=stop, on_ready=snapshot)
```

The `on_ready` callback runs after user-stream authentication and before event
frames are read; it repeats after reconnect so no transition can slip
between snapshot and subscription. Transition events carry `agent_id` for
local filtering plus `state`, `reason`, `error`, and `message`, but are not
resource snapshots and may be duplicated or coalesced; refresh REST for
authority.

Managed-agent lifecycle snapshots currently use `CREATING`, `STARTING`,
`RESTORING`, `RUNNING`, `STOPPING`, `STOPPED`, `ARCHIVING`, `ARCHIVED`,
`FAILED`, and `DELETED`. `CREATING` is fresh admission, `STARTING` resumes a
warm retained agent, and `RESTORING` hydrates a cold agent from its exact
archive checkpoint. `STOPPED` retains warm local storage. `ARCHIVING` is the
public transition to verified cold storage.
`ARCHIVED` is the Backend-persisted cold-restorable terminal projection after
Lagoon drops its agent task, namespace, PVC, and local S3 copy. `DELETED` is a
Backend-only terminal state and normally hidden from user lists. State values
remain open strings; use REST as authority instead of
recreating the server lifecycle machine in the client. Each snapshot may also
carry open-string diagnostics: `reason` is the stable cause such as `start`,
`api_stop`, `runtime_exit`, `timeout`, or `delete`, `error` is a failure code
when the transition failed, and `message` is human-readable context.

Persist desktop/browser configuration through `create(...)` or `update(..., launch_config=...)` (build the payload with `build_agent_config`). Use the standard OpenClaw image, a protected `desktop` route (the `desktop-<agent>.hypercli.app` host, port 3000, `auth=True`), and `HYPER_DESKTOP_ENABLED=1`.

Automatic memory indexing is off by default. Opt in by merging `build_openclaw_memory_index_env({"on_session_start": True, "on_search": True, "watch": True, "watch_debounce_ms": 30000, "interval_minutes": 0})` into the launch `env`.

## Hosted Coding Agents

Native Buzz Agent, OpenCode, Codex, Claude Code, Goose, and Kimi Code use
canonical managed-runtime images.
They have no public runtime port: lifecycle, exec, shell, workspace sync, and
authentication all use the existing authenticated deployment APIs. OpenCode
and Goose default to HyperCLI's bare `coding` alias over OpenAI Chat
Completions.
Kimi Code keeps Moonshot's upstream device login and service.
Claude Code, Codex, and Kimi Code are native-login-first. For Buzz-managed
launches, `HYPERCLI_RUNTIME_INFERENCE=hypercli` is an explicit compatibility
switch for Claude and Kimi. The gateway now exposes `/v1/responses`, and Buzz
compatibility mode renders Codex with `wire_api="responses"`; a successful
HyperCLI-model Codex Responses E2E remains unvalidated, so that path is not yet
advertised as supported. See the
[runtime and persistence matrix](../docs/agents/coding-runtimes.mdx).

All coding runtimes use `create_agent(runtime, ...)`. The SDK sets sync
includes and harness environment for that runtime. Backend selects the
managed image unless you supply `image`. Permission policy is native session
configuration. The SDK injects no allow-all preset. A
caller's standard `session/request_permission` handler may present the offered
choices or select `allow_once` per request without changing runtime modes.
The accepted runtimes are `buzz-agent`, `opencode`,
`codex`, `claude-code`, `goose`, `kimi-code`, and `pi`.

**Breaking API change:** `build_permissions_json` and the custom permission
preset catalog have been removed. Explicit legacy `permission_mode` launch
arguments fail with a retirement error; use advertised ACP session config options
or explicit native runtime launch configuration instead.

```python
buzz_agent = client.deployments.create_agent("buzz-agent", name="buzz-agent")
agent = client.deployments.create_agent("opencode", name="opencode")
codex = client.deployments.create_agent("codex", name="codex")
claude = client.deployments.create_agent("claude-code", name="claude")
goose = client.deployments.create_agent("goose", name="goose")
kimi = client.deployments.create_agent("kimi-code", name="kimi")

methods = codex.auth.methods()
status = codex.auth.status()

async with await codex.auth.login("device") as login:
    print(login.verification_url, login.user_code)
    await login.wait()
```

The login helper opens a short-lived, agent-bound shell WebSocket and runs the
runtime's native login command inside the managed runtime. It never puts an API key on
the command line. Runtime credentials and state live under the persistent
`/home/node` sync root.

Authentication is runtime-specific rather than one universal login protocol.
Native Buzz Agent has no separate login step and uses its injected model and
provider configuration. `methods()` returns supported native commands: OpenCode
provider login, Codex device login, and Claude Code's Claude.ai, Console and SSO
login. Status uses the native OpenCode, Codex or Claude command. Buzz, Goose,
Kimi and Pi status discovery is unsupported through this SDK surface and raises
an error; use their native runtime authentication interface. No plugin probe or
fallback `authenticate` command is launched. Goose and Kimi expose no
noninteractive logout through this surface.

The images default to a long-lived direct shell/exec container. The managed
platform (runner/Lagoon) injects consistent defaults for `HYPER_API_BASE`
(product/inference), `HYPER_AGENTS_API_BASE` (direct Agent control), the
appropriate ACP URL, and agent-scoped `HYPER_AGENTS_API_KEY`.
Customers may override either base and supply canonical `HYPER_API_KEY`
through launch `env` or `secrets` on ordinary deployments. Any broader rights
belong to the supplied key. Clients
prefer an explicit canonical credential, environment `HYPER_API_KEY`, then the
configured canonical key before the platform runtime fallback. The launch
owner's auth key is never automatically forwarded.
The Agents base never selects inference. External inference URLs/keys must not
implicitly redirect platform callbacks or reconnects. Explicit `HYPER_ACP_WS_URL`
wins; otherwise derive from the Agents base, using the product base only when
no Agents base is supplied. ACP authentication uses the separate runtime key.

The typed Buzz launch contract (`BuzzLaunchConfig`) is TS- and Rust-SDK-only:
`create_agent` accepts no `buzz=` option, and passing a `buzz` keyword raises
`TypeError`. Use the TS SDK's `createAgent(runtime, { buzz: ... })` or the
Rust SDK's typed launcher for a Buzz-managed identity launch, or render the raw
contract yourself over the generic launch surface: put `BUZZ_PRIVATE_KEY` (and
optionally `NOSTR_PRIVATE_KEY`) in `env` — `create_agent` promotes both to launch
secrets — and pass the remaining `BUZZ_*` keys as launch environment for the
managed image to parse at boot. The Python SDK intentionally stays
env/secrets-driven with no typed Buzz launch config.

Caller environment becomes raw deployment environment values.
The agents backend currently persists them in `Agent.launch_config`, and
authenticated deployment read, environment, or exec surfaces may expose them.
The default `RUST_LOG` filter disables `acp::stream` content logging; overriding
it can expose generated text in container logs.

Persisted launch environment values can be changed one key at a time while an
agent is stopped:

```python
agent.set_env("LOG_LEVEL", "debug")
agent.delete_env("LOG_LEVEL")
agent.set_secret("SERVICE_TOKEN", token)
agent.delete_secret("SERVICE_TOKEN")
```

These methods return `AgentLaunchValueMutation` metadata. Secret writes never
echo the secret value in their response.

## Personas

`HyperCLI().personas` exposes the public `PersonasAPI`: `list()`,
`get(persona_id)`, and `resolve(agent_id=None)` read the live Backend catalog,
exact service-assembled artifact, and effective USER + SOUL respectively.
No persona artifacts are cached locally. See the [persona commands](../docs/cli/commands/persona.mdx).

The public `canonical_soul(meta)` helper reads stored canonical SOUL, not the
selected persona's effective SOUL. An explicit `meta.soul` (including an empty
or null value) takes precedence over legacy `meta.ui.soul`.

## Rooms

`client.deployments` uses authenticated product WebSocket commands for Room
JSON operations. `client.agent.agents_me()` shares that connection. Sync calls
are serialized; use `await asyncio.to_thread(api.list_rooms)` in async code.
`api.close_room_commands()` releases the connection when finished. An older
server without `roomCommands:1` fails negotiation. Binary transfers, Files,
event-ticket bootstrap, protected prompt context and retained per-agent setup
keep their separate HTTP authorization. Native ACP stays on `/ws/acp`.

Select the child-specific API explicitly. Use `get_room_session` for the Room
record, `get_room_session_detail` for session metadata, `get_room_messages`
for history, `rename_room_session`, `delete_room_session`, and the
`get_room_session_goal` / `set_room_session_goal` and
`get_room_session_budgets` / `update_room_session_budgets` pairs. Grant
methods take `"rooms"` for parents, `"room_sessions"` for children, and
`"sessions"` for standalone sessions. After `set_room_permission` returns
503, read back `get_room_session_detail` before acting again.

```python
from uuid import uuid4

api = client.deployments
message_id = str(uuid4())
receipt = api.create_room_message(child_id, text, message_id=message_id)
```

Save the UUID and original inputs before sending. A missing receipt leaves the
outcome unknown. Retry only by explicit action with identical inputs and UUID.
Success confirms commit; runtime delivery is separate.

Use `await api.subscribe(handler, room_changes=True, on_ready=reload_catalog)`
to negotiate `roomChanges:1` on the event-only account feed. Reload visible
catalogs and pending invitations on ready and their corresponding invalidations.
`RoomTitleChangedEvent` identifies a parent to refresh with `get_room`.
`RoomMessageCommittedEvent` contains only parent, child, message ID and sequence.
Match it against the same child's receipt or speech; it never opens or reads a
child. Neither account notice requires reloading a healthy selected stream.

`await api.subscribe_room_session(child_id, receive, refresh_event=refresh)`
requires exact `roomSync:1` and `roomChanges:1` on the child registration and
delivers ordered `RoomSnapshot` values. Replace the displayed state on each
snapshot and clear it on `None` (access lost). Pass an `asyncio.Event` and
call `refresh.set()` on focus or manual refresh to recover missed publications.
The observer reconciles child history and evidence on registration and gaps;
history and detail reads have normal read-receipt effects. Reconciliation is
bounded to ten pages per pass, stopping at prior coverage once missing links
are resolved. `RoomSnapshot.incomplete` marks partial coverage or missing links.
`change` names the affected projection: title, metadata and permission updates
refresh `detail`; settings refresh `room`; roster and access changes refresh
`detail` and `participants`. Retired Rooms can keep authorized history with
no live participant context. Reactions merge into `messages`. Decisions,
compactions and verified turns arrive through `on_room_recent_activity`;
`on_goal`, `on_room_permission`, `on_room_activity` and `on_typing_channel`
enable their respective optional channels. Use `subscribe_session` for DM observation.

## Platform session metadata

```python
from hypercli import HyperCLI, SessionRecord

client = HyperCLI()
# Platform ID from /ws/acp session/new or deployments.list_sessions(), not a leg ID.
session: SessionRecord = client.deployments.get_session(platform_session_id)
print(session.source, session.summary_text, session.participants)
```

`get_session()` calls `GET /agents/sessions/{id}` using the existing caller
credentials and the same `SessionRecord` decoder as `list_sessions()`, extended
with `import_outcome` and platform history state (`last_message_id`,
`message_count`, `head_seq`, per-message `receipts`). Nullable
source values are forward-compatible strings; the title is `summary_text`.
Timestamps and participant dictionaries retain the existing catalog shape.
Reads work offline without runtime connections. The backend advances the caller's
user read receipt to the session head on a best-effort basis. Platform history
and pagination remain separate from ACP attachment and live turns. HTTP
errors propagate as `APIError`: 404 unknown session, 403 outside participation
scope, 422 invalid UUID. No service impersonation or runtime-ID resolution occurs.

## ACP v1 conversation client

`hypercli.acp.ACPClient` connects to the backend `/ws/acp` authority using the
pinned upstream `agent-client-protocol==1.1.0` from PyPI.
Pass `client_capabilities={"subagents": {}}` to receive announced child updates.
Use the outer `sessionId` to distinguish each session on the same connection.
Product ACP traffic targets vanilla v1 throughout.

```python
from hypercli.acp import ACPClient, AmbiguousDeliveryError, RetryableACPError

async with await ACPClient.connect(proxy_url, token=api_key, on_update=handle_update) as acp:
    session_id = await acp.new_session(cwd="/home/node")
    result = await acp.prompt(session_id, "Summarize overnight mail")
    print(result.stop_reason)  # correlated native terminal response
```

Use `resume_session(id, cwd=...)` for supported native attachment. It never
falls back to full load or resubmits a turn. There is no client-side full
history load: managed native reconciliation belongs to Backend, which drives
`session/load` on its own import leg.
`cancel(id)` sends the standard notification, never a replacement prompt.
There are no replay/window cursor arguments. Both `prompt` and `submit_prompt`
wait for the native terminal response. `submit_prompt` returns the upstream typed
`PromptResponse`; `prompt` returns `ACPPromptResult`. Neither requires a receipt
reader or infers completion from notifications. Inspect stored evidence separately
through the sessions REST API.

Known pre-write failures raise `RetryableACPError`; uncertain post-write/foreground
outcomes raise `AmbiguousDeliveryError`. Neither is automatically retried. Protocol
errors preserve code, message and data through `ACPRequestError`. Metadata and read
receipts stay on the existing platform REST APIs, not ACP fields or `_meta`.

Python is one-shot: it does not reconnect or replay submissions automatically.

## Error Handling

```python
from hypercli import HyperCLI, APIError

client = HyperCLI()

try:
    job = client.jobs.get("invalid_id")
except APIError as e:
    print(f"Error {e.status_code}: {e.detail}")
```

## License

MIT
