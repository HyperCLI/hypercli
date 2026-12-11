# HyperCLI Coding Runtimes

This directory builds the coding-agent images used by HyperCLI hosted ACP
runtimes. The same images can also be launched by the Buzz provider when the
agent is intentionally a Buzz/Nostr agent.

This is the canonical human architecture document for these images. `AGENTS.md`
contains maintainer guardrails. Use `hyper skills` for current skill guidance.
The images seed no instruction file: hosted-agent instructions and mode guidance
are Backend documents that Hyper-ACP prepends to each ACP session prompt (see
"Runtime instruction roots").

Image integration tests take parent-owned inputs explicitly. From the private
mono root, set `HYPERCLI_TEST_LAUNCH_CONTRACT` to the absolute path of
`.github/fixtures/hypercli/buzz-launch-contract.json` and
`HYPERCLI_TEST_SMOKE_HELPERS` to the absolute path of
`agents/tests/smoke/helpers.py` before running a provider's `test.py`.
CI supplies these paths; no copies of those inputs belong in the public images.

## System Boundary

```text
HyperCLI Desktop / SDK
  -> HyperCLI deployments API
  -> HyperClaw/Lagoon
  -> hypercli-<runtime> image
  -> hyper-acp
  -> runtime ACP child

Buzz Desktop
  -> one-shot HyperCLI Buzz provider process
  -> hypercli-sdk
  -> HyperCLI deployments API
  -> HyperClaw/Lagoon
  -> hypercli-<runtime> image
  -> hyper-acp
  -> runtime ACP child
  -> Buzz relay
```

Buzz Desktop owns:

- persona and agent identity;
- relay URL, private key, authorization tag, and owner identity;
- effective prompt, model, provider, timeouts, and access policy;
- channel membership and the selected backend provider;
- the portable resolved `launch` block.

The HyperCLI provider owns:

- provider-schema validation;
- portable-launch validation and environment precedence;
- runtime and canonical image selection;
- translation into the HyperCLI deployment request;
- stable identity lookup, idempotent create/start, and readiness polling.

HyperClaw and Lagoon own:

- runtime-key issuance and scopes;
- image scheduling, storage projection, and pod lifecycle;
- deployment state and authenticated lifecycle operations.

The image owns only process setup, installed runtime binaries, filesystem prompt
initialization, compatibility links, and the runtime-specific ACP child command.

## Local And Hosted Installation

Buzz's Settings > Agents screen discovers and installs local harnesses. For
example, the Goose Install action runs Goose's local CLI installer through
Tauri. OpenCode can appear Ready because its binary is already available on
the Desktop machine.

Those actions do not install software in a hosted deployment. Hosted runtimes
are immutable images with the selected CLI and adapter already installed.
Desktop's local install and login machinery is therefore useful source
material, but it is not part of the remote provider protocol.

## Provider Protocol

Buzz starts a fresh provider process for every operation:

1. The process receives no normal command-line arguments.
2. Desktop writes one JSON object plus a newline to stdin and closes stdin.
3. The provider writes one JSON response to stdout.
4. Diagnostics go to stderr and must not contain secrets.

Protocol version 1 supports only:

- `info`, with a 10-second Desktop timeout;
- `deploy`, with a 600-second Desktop timeout.

There is no provider `start`, `stop`, `delete`, `update`, `exec`, `logs`,
`status`, `install`, or `login` operation. Do not infer those operations from
similarly named UI actions.

The resolved `agent.launch` block is authoritative when present:

- `launch.command` and `launch.args` identify the selected portable harness;
- `launch.policy_env` supplies descriptor policy defaults;
- `launch.env` supplies the fully resolved descriptor and user environment;
- `launch.owner_pubkey` supplies the resolved owner.

Environment precedence is `policy_env`, then `env`. Legacy top-level agent
fields are accepted only for saved clients without a resolved launch block.
The provider must reject invalid POSIX keys and remove provider-owned keys
before applying its canonical values.

The portable contract expects a command name. `launch.command` selects the
hosted runtime; legacy requests without `launch` fall back to
`agent.agent_command`. Runtime-named provider executables are discovery and
saved-provider compatibility aliases, not runtime selectors, because Desktop
stages the selected binary as `provider[.exe]`. The provider defensively
normalizes a `/`- or `\\`-qualified value and optional `.exe` to a known
basename, then chooses the canonical image and absolute child command while
preserving descriptor arguments. Missing or unknown commands are rejected;
display fields and saved provider config do not select a runtime.

## Why We Do Not Import The Kubernetes Provider

Upstream's `buzz-backend-kubernetes` is a direct Kubernetes reconciler. It owns
Kubernetes configuration, namespaces, pods, image policy, observation,
garbage collection, and reconciliation. HyperCLI deliberately delegates those
responsibilities to the deployments API and Lagoon, so importing or copying
the reconciler would create two orchestration layers and immediate drift.

The reusable upstream boundaries are:

- provider request, response, and portable launch wire types;
- environment validation, precedence, and provider-owned key rules;
- sanitized provider-wire golden fixtures;
- setup payload types parsed by `hyper-acp` with Buzz credentials;
- naming, error classification, and reconciliation invariants as references.

The preferred future extraction is small shared crates such as
`buzz-backend-wire` and `buzz-backend-env`, not a dependency on the whole
Kubernetes provider. Until those exist, upstream wire fixtures and source are
conformance references and our orchestration remains provider-specific.

## Deployment Contracts

Plain hosted ACP launches use:

| Property | Value |
| --- | --- |
| Default image CMD | `["/usr/local/bin/hyper-acp"]` (no deployment command/args override required) |
| ACP child | `HYPER_ACP_AGENT_COMMAND`, `HYPER_ACP_AGENT_ARGS` |
| System instructions | native runtime configuration and instruction files; hyper-acp does not inject private prompt fields |
| Permission mode | Native session configuration owns policy. Hyper-acp forwards permission callbacks and ignores retired `HYPER_ACP_PERMISSION*` launch overrides. |
| Restart | runtime-specific caller choice |
| Home and sync root | `/home/node` |
| Working directory | `/home/node` |
| Sync owner | UID/GID `1000` |

Slack/routine callers keep native runtime modes and sandbox settings unchanged.
For each standard permission request belonging to their active invocation they
select the offered `allow_once` option by kind and return its opaque option ID.
Missing `allow_once` is cancelled and reported as blocked; foreign, cancelled,
or stale invocations are never approved. This caller response policy does not
configure native permissions or require a runtime-specific mode advertisement.

**Breaking SDK change:** the custom `buildPermissionsJson` / `build_permissions_json`
serializers, preset tables and permission-preset types have been removed. Explicit
retired `permissionMode` / `permission_mode` launch arguments still fail clearly;
Runtime configuration uses advertised native options or native launch config;
automatic approval of individual requests belongs in the caller's ACP handler.

OpenCode startup seeds configuration only when absent; existing files, profiles,
symlinks and non-JSON configuration remain untouched. It does not provision an
unattended agent profile. Previously persisted user-workspace profiles are not
deleted or rewritten.

The OpenCode image installs the pinned V2 `@opencode/cli` npm package. Its ACP
initialize response advertises standard terminal authentication when the client
supports it. Existing supported V1 configuration remains compatible.

The image-owned native V2 OpenCode config seed exposes only `default` and
`coding`. Their `modelID` values select `default-anthropic` and
`coding-anthropic` through Anthropic Messages; no OpenAI provider is seeded.
`default` targets GLM Flash with a 1,048,576-token context, while `coding`
targets Kimi with a 262,144-token context. This follows the gateway's
`model_group_aliases` and serving `context_length`/`--max-model-len` in the
private mono's `pulumi/pulumi-agents-k8s/gpus.yaml`. The seed retains a
65,536-token output budget. Update the seed and image contract test together
when routing limits change. These defaults apply to newly seeded configuration;
persisted user-managed configuration is not migrated.

Buzz provider launches use:

| Property | Value |
| --- | --- |
| Size | largest currently available entitlement slot (`large` > `medium` > `small`) |
| Entrypoint command | `/usr/local/bin/hyper-acp` |
| ACP child | `BUZZ_ACP_AGENT_COMMAND`, `BUZZ_ACP_AGENT_ARGS` |
| Permission mode | The Buzz caller selects advertised native configuration; it does not rely on host permission interception. |
| Restart | `false` |
| Routes | none |
| Home and sync root | `/home/node` |
| Working directory | `/home/node` |
| Sync owner | UID/GID `1000` |
| Runtime scopes | `agents:none`, `files:*`, `flows:*`, `models:*`, `voice:*`, `web:*`, `workspaces:*` |

These are Buzz launch inputs. For runtime self access and the Atlas
product key, see [managed agent credentials](../../docs/authentication.mdx#managed-agent-credentials).

The Buzz provider's OpenCode lane is distinct from Slack/routine caller-side approval:
it supplies a restrictive `hypercli-buzz` primary profile through native
`OPENCODE_CONFIG_CONTENT`, plus matching `OPENCODE_PERMISSION` rules. Global
defaults and per-command catch-alls come first (native last-match-wins order).
The connector selects that exact advertised profile via `BUZZ_ACP_NATIVE_MODE`;
it never substitutes `hypercli-unattended` or automatically approves callbacks.
No image-side rewriting of user-owned config files is needed for this provider
profile. Native mode absence or refusal blocks submission.

The stable handle is derived from the Nostr public key. Provider `deploy` is
idempotent:

- a matching running deployment is reused;
- a booting deployment is polled;
- a stopped deployment is started in place with the current translated launch
  request;
- a create conflict is recovered by looking up the same stable deployment.
- a create-time slot race refreshes capacity and may fall back to an
  unattempted lower available tier.

Readiness succeeds only at `RUNNING`. `CREATING`, `STARTING`, and `RESTORING`
are polled. `FAILED` and the readiness timeout return a sanitized
error without upstream response bodies or secrets.

## Runtime Matrix

| Hosted runtime | Canonical image | Portable command | Injected ACP child | Child args | MCP command | Prompt transport | Runtime state |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Buzz Agent | `ghcr.io/hypercli/hypercli-buzz-agent:latest` | `buzz-agent` | `/usr/local/bin/buzz-agent` | none | none | none — hosted Buzz sessions send `mcpServers: []`; system instructions rejected | environment-only for hosted OpenAI-compatible chat auth |
| OpenCode | `ghcr.io/hypercli/hypercli-opencode:latest` | `opencode` | `/opt/hypercli/bin/opencode` | `acp` | none | native instruction configuration | `.config/opencode`, `.local/share/opencode`, `.local/state/opencode`, `.cache/opencode` |
| Codex | `ghcr.io/hypercli/hypercli-codex:latest` | `codex-acp` | `/opt/hypercli/bin/codex-acp` | none | none | none — passthrough | `.codex` |
| Claude Code | `ghcr.io/hypercli/hypercli-claude:latest` | `claude-agent-acp` | `/opt/hypercli/bin/claude-agent-acp` | none | none | none — passthrough | `.claude`, `.claude.json` |
| Goose | `ghcr.io/hypercli/hypercli-goose:latest` | `goose` | `/usr/local/bin/goose` | `acp` | none | none — passthrough | `.goose` |
| Kimi Code | `ghcr.io/hypercli/hypercli-kimi-code:latest` | `kimi` | `/opt/hypercli/bin/kimi` | `acp` | none | none — passthrough | `.kimi-code` |
| Pi | `hypercli-pi:local` (local gate) / `ghcr.io/hypercli/hypercli-pi:latest` (hosted) | `pi-acp` | `/opt/hypercli/bin/pi-acp` | none | none | none — passthrough | `.pi/agent` |

Hyper-acp forwards ordinary ACP turns without injecting system instructions.
Instructions belong in native runtime configuration and in the Backend base
documents Hyper-ACP prepends as ordinary prompt text (below). The Buzz plugin
supplies no compiled prompt asset; see
`acp/hyper-acp/plugins/buzz/README.md` for its execution/signing boundary.

Pi's minimal image installs the official `@earendil-works/pi-coding-agent` and
ordinary `pi-acp` releases, pinned by `PI_VERSION` and `PI_ACP_VERSION` build
arguments. Its small runtime entrypoint delegates to agent-base's shared entrypoint and defaults to plain
`hyper-acp`. `PI_ACP_PI_COMMAND=/opt/hypercli/bin/pi` selects native Pi, which
the adapter starts in RPC mode. `HYPER_RUNTIME_HOME=/home/node/.pi/agent`
maps to `PI_CODING_AGENT_DIR` at startup, keeping native state under the sync-backed
home, including when launched as root; explicit native overrides win.
User-owned native `AGENTS.md` discovery is retained; the image seeds no
instruction file. Pi has no
implicit
HyperCLI inference mapping. Pi IS a registered hosted runtime: the backend
launch contract maps `pi` to `ghcr.io/hypercli/hypercli-pi:latest`
(`agents/backend/agents/launch_contract.py`), the ts-sdk runtime registry and
the app picker both list it (`hypercli/ts-sdk/src/agents.ts`,
`app/src/components/NewAgentModal.tsx`), and the docker Pulumi stack builds
and publishes the image (`pulumi/pulumi-docker/Pulumi.prod.yaml`).

Build and run the offline image gate from the repository root, selecting an
existing agent base image (Node >=22.19):

```sh
docker build -f docker/coding/pi/Dockerfile \
  --build-arg HYPERCLI_AGENT_BASE_IMAGE=hypercli-agent-base:local \
  -t hypercli-pi:local docker/coding
python3 docker/coding/pi/test.py hypercli-pi:local
```

Resolve release versions before updating the build arguments; promote only a
tested immutable candidate. The Pi gate verifies the installed native CLI,
ordinary adapter initialize, root/non-root paths, user instruction preservation,
and shared entrypoint exit status with networking disabled. It does not perform
provider/model calls or claim end-to-end session prompt delivery coverage.

OpenClaw is a separate ACP desktop runtime. `buzz-agent` is upstream Buzz's native
ACP runtime. The upstream Sprig multicall binary is kept at
`/usr/local/lib/acp/buzz/sprig`; only the native Buzz image exposes
`buzz-agent` and `buzz-dev-mcp` on `PATH`. Plain hosted ACP uses
`/usr/local/bin/hyper-acp`; Buzz/Nostr launches use `/usr/local/bin/hyper-acp`.
A deprecated compat symlink at `/usr/local/bin/acp` points to the same binary
for launch configs not yet migrated.

Goose ships a HyperCLI custom provider and advertises both OpenAI-compatible
aliases (`default`, `coding`, `kimi-k3`) and the
matching Anthropic Messages aliases. It boots on `default-anthropic`, enables
Goose's built-in `developer` and `memory` extensions, and enables the native
platform `skills` extension. Buzz Agent remains native Sprig: it uses
upstream's OpenAI-compatible Chat Completions provider, receives a single bare
`BUZZ_AGENT_MODEL`, and does not use OpenCode's `BUZZ_MODEL_PREFIX`
qualification.

## Container Injection

### Files and directories

The image must provide:

- `/usr/local/bin/hyper-acp`, built from the selected HyperCLI ref or explicit SHA;
- the runtime CLI and any required ACP adapter from the matrix above;
- `/opt/hypercli/share/runtime`, containing `.buzz-commit` provenance, the
  concrete image's `runtime` marker, and runtime-specific config seeds;
- `/opt/hypercli/bin/entrypoint` and runtime-specific `*-entrypoint` scripts;
- `/home/node/shared` and `/home/node/.coding-agent`,
  owned by UID/GID 1000.

Runtime entrypoints create only the hidden state/config directories required by
their own tools and copy template config files only when the destination does
not exist. They must not overwrite a user-managed file, directory, or symlink.

Agent-base is the ACP carrier: it sets the shared entrypoint under `tini` and
defaults to `CMD ["/usr/local/bin/hyper-acp"]`. Concrete coding images repeat
that CMD because Docker resets inherited CMD when an entrypoint is declared.
The real binary remains `/opt/hypercli/bin/hyper-acp`, with
`/usr/local/bin/hyper-acp` as its symlink. Provider images supply their own `HYPER_ACP_AGENT_COMMAND` and
`HYPER_ACP_AGENT_ARGS`; the base requires the caller to select a child.

Runtime entrypoints perform compatibility setup and then `exec` the shared
entrypoint under `tini`; native Buzz uses the shared entrypoint directly.
The shared entrypoint `exec`s the default or caller-supplied command, and its
exit status becomes the container exit status. Intentional Nostr callers can
still supply `/usr/local/bin/hyper-acp` explicitly.

User and Buzz turns use ordinary ACP prompts. Platform identity, file and
environment instructions belong in native runtime configuration and in the
Backend `AGENT` base document, delivered as ordinary prompt text rather than
host-authored ACP extensions.
Hosted Buzz sessions send `mcpServers: []`; the connector publishes completed
replies locally. Retired context-injection assets are not part of this path.

Use `hyper skills` on the CLI for authenticated skill reads — the leg every
hosted runtime has; `hyper skills get <skill> <artifact>` fetches a skill's
artifact files from the same live catalog, sha256-verified into an
ephemeral `/tmp/hypercli-skills/<skill>/` copy. The `hyper_skills` and
`hyper_skill_artifacts` product tools ride an attached product MCP server,
which hyper-acp attaches to hosted OpenCode sessions only. The images
preserve native user skills and do not seed bundled bodies.

No image seeds an instruction file. Hosted-agent instructions are the Backend
base document `AGENT` (`hypercli-base/AGENT.md`), which Hyper-ACP fetches at
session setup and prepends ahead of the mode guidance on each ACP session
prompt. Turns that drive the runtime over a raw pipe (the chat adapters for
Slack, Telegram, Teams and Buzz) are not composed and receive none of these
documents. `AGENT` is runtime-neutral and directs the runtime to resolve context
through the `hypercli-agents` MCP server first (`hyper_persona_resolve`,
`hyper_user`, `hyper_soul`), reading Backend-owned metadata with
`hyper persona resolve` at session start only as the fallback when those MCP
tools are not exposed. The resolver returns current owner USER and effective
SOUL (selected catalog persona or canonical Agent SOUL). Resolver output is used
in memory, never persisted into native identity files. Runtime self keys cannot
mutate SOUL or persona selection. Empty context and resolver failures are
distinct. A user-owned native instruction file is still loaded by its runtime
and may carry older guidance; the platform neither writes nor refreshes it. This
is instruction delivery, not enforced native adoption. The image tests prove
that a fresh boot seeds no instruction file and that existing user files
survive; CLI smoke proves resolver access/freshness, not that a native session
performed the read or used its result. Merely configuring an MCP tool does not
require the model to call it. Mandatory native consumption and precedence over
retained identity instructions remain acceptance blockers.

Runner host-process launches (`acp/hyper-runner/src/executors.rs:launch_process`
in the private mono) execute the configured command/environment/cwd directly;
they bypass the image entrypoints and have no dynamic context consumer.
There is no ACP session prompt transport to reconcile against: the wire is
passthrough with reject semantics (see "Container Injection").
Native mode does not create
`.claude/settings.json`. Explicit HyperCLI compatibility mode may create a
three-key model catalog plus `.claude/.hypercli-settings.json` ownership
marker. Returning to native mode removes a still-unmodified marked catalog,
or the exact legacy three-key `kimi-k2.6-anthropic` catalog emitted by older
images. Any extra key or different value is preserved as user-owned config.

### Runtime instruction roots

The six coding images expose one platform build argument/environment variable,
`HYPER_RUNTIME_HOME`. The Docker build argument supplies the image ENV default;
`docker run -e HYPER_RUNTIME_HOME=...` changes it at startup. Each runtime's
entrypoint resolves its native variable before creating directories or copying
existing config templates:

| Runtime | Image default | Native variable | Native instruction file relative to resolved native root (user-owned) |
| --- | --- | --- | --- |
| OpenCode | `/home/node/.config/opencode` | `OPENCODE_CONFIG_DIR` | `AGENTS.md` |
| Claude | `/home/node/.claude` | `CLAUDE_CONFIG_DIR` | `CLAUDE.md` |
| Codex | `/home/node/.codex` | `CODEX_HOME` | `AGENTS.md` |
| Goose | `/home/node/.goose` | `GOOSE_PATH_ROOT` | `config/.goosehints` |
| Kimi Code | `/home/node/.kimi-code` | `KIMI_CODE_HOME` | `AGENTS.md` |
| Pi | `/home/node/.pi/agent` | `PI_CODING_AGENT_DIR` | `AGENTS.md` |

Precedence is an explicitly set native variable, then nonempty
`HYPER_RUNTIME_HOME`, then the established image default. An explicitly empty
native variable fails startup rather than redirecting writes. Native defaults
are not baked into these images, so even an explicit native override equal to
the old default wins over a different platform root. Use absolute directory paths.
This mapping applies to entrypoint descendants; Docker exec processes bypass
the entrypoint and must receive the matching native variable separately.

The relative filenames name each runtime's native instruction file at the
resolved native root. The platform writes none of them: a file there is
user-owned and left exactly as it is. Hosted-agent instructions and the context
contract (`hypercli-agents` MCP tools first; `hyper persona resolve`
as the CLI fallback) arrive from the Backend as prompt text. Existing config
templates follow the resolved native root and retain their existing
ownership/protection rules. Coding cwd remains `/home/node`; selecting a root
does not update sync mounts, other state roots, or Pi adapter state at
`~/.pi/pi-acp`.

OpenClaw and Hermes are not yet covered by this platform variable. OpenClaw's
current template explicitly pins both default and per-agent workspace to
`~/.openclaw/workspace`; exporting `OPENCLAW_WORKSPACE_DIR` alone is insufficient
to establish the selected instruction root while preserving user config. Hermes
loads generic `AGENTS.md` from workspace cwd (default `/home/hermes`), not from
`HERMES_HOME` (`/home/hermes/.hermes`). Its CLI and ACP workspace controls
need separate verification against the pinned August image before mapping them.

Hermes seeds no instruction file either; the same Backend `AGENT` document
directs effective context reads through the `hypercli-agents` MCP server first,
with `hyper persona resolve` as the CLI fallback. OpenClaw's existing skill seed carries that
guidance in `hypercli-account`; existing skill directories are preserved too.
OpenClaw supports workspace `AGENTS.md` bootstrap instructions, but this image
does not seed a platform instruction file there. Skill availability is not proof
of automatic native loading. Both native runtimes can still load retained native
identity files independently of the platform guidance. No native loader hook,
identity-file deletion, ACP extension, or refresh cadence is implemented here.

Run the root gate in addition to each runtime's existing image contract test:

```sh
python3 docker/coding/test_runtime_home.py opencode IMAGE
```

The gate accepts `opencode`, `claude`, `codex`, `goose`, `kimi-code`, or `pi` and
checks default/platform/native precedence, empty-native rejection, unchanged cwd,
and personal file/directory/symlink preservation as root and node. All probes run
in disposable containers with networking disabled and no personal-home mounts.

Two offline contracts need no image, and CI runs them before any coding image
is built. From this directory:

```sh
python3 -m unittest -q test_auth_contract test_probe_contract
```

`test_auth_contract.py` covers auth discovery. `test_probe_contract.py` checks
the generated probes: no undefined names, and no call into `testlib` passing a
keyword its definition does not accept. Such a call would otherwise fail only
inside the built image.

### Runtime inference environment

`HYPER_API_BASE` selects the product API and no longer carries inference:
`HYPER_INFERENCE_BASE` selects the inference endpoint and defaults to
`HYPER_API_BASE` for compatibility. `HYPER_AGENTS_API_BASE` independently
selects direct Agent control and never inference. `HYPER_API_KEY` is the canonical
credential; `HYPER_AGENTS_API_KEY` is only a final credential fallback.
Runner and Lagoon inject consistent platform defaults for the bases, the
appropriate ACP URL, and platform runtime key. Customer `HYPER_API_BASE`,
`HYPER_INFERENCE_BASE`, `HYPER_AGENTS_API_BASE`, and `HYPER_API_KEY` in launch
`env` or `secrets` are preserved; on ordinary deployments the canonical key
overrides the runtime fallback and uses its own grants. Clients prefer an
explicit canonical credential, then environment `HYPER_API_KEY`, then the
configured canonical key, before the platform fallback. The launch owner's
authentication key is never automatically forwarded.
Buzz Agent, OpenCode, and Goose are the
zero-login HyperCLI runtimes. The shared entrypoint maps native Buzz's values to
upstream's OpenAI-compatible Chat Completions env (`OPENAI_COMPAT_*`) without
persisting the credential, preserving explicit overrides including empty values.
Its image supplies `BUZZ_AGENT_PROVIDER=openai`,
`BUZZ_AGENT_MODEL=default-anthropic`, and `OPENAI_COMPAT_API=chat`.
Claude Code, Codex, and Kimi Code are native-first:
missing `HYPERCLI_RUNTIME_INFERENCE` means the child receives no implicit
HyperCLI model, URL, or credential overlay.

Only the exact explicit value `HYPERCLI_RUNTIME_INFERENCE=hypercli` asks the
launcher to perform runtime-specific compatibility translation immediately
before each native-runtime child launch:

- Claude Code: `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_MODEL`;
- Codex: not implemented yet; Codex keeps its native inference;
- Kimi Code: not implemented yet; Kimi Code keeps its native inference.

The mapping is all-or-nothing and does not overwrite an explicit vendor
runtime environment, preventing a HyperCLI key/vendor URL mix. Explicit
`HYPERCLI_RUNTIME_INFERENCE=native` is accepted but not required. Codex
compatibility configuration is reproducible, but inference remains blocked
until the HyperCLI gateway exposes an OpenAI Responses surface.

### Runtime-native authentication

Claude Code, Codex, and Kimi Code images expose a stable
`/usr/local/bin/hypercli-runtime-auth` command for authenticated remote exec or
PTY sessions. It resolves to the runtime-specific wrapper installed in the
same image:

- Claude Code: `hypercli-claude-auth status|login|setup-token|logout`;
- Codex: `hypercli-codex-auth status|login|logout`;
- Kimi Code: `hypercli-kimi-auth status|login`.

Login runs inside the hosted runtime so native credentials persist beneath the
sync-backed home directory. These commands are an image/exec contract; the
one-shot deployment provider does not proxy interactive authentication and
credentials must not be copied into its launch request.

Every wrapper's `status` action prints exactly one JSON object with `runtime`
and boolean `authenticated`, then exits successfully. Kimi mirrors its native
OAuth `hasToken` check by safely validating the mode-0600
`.kimi-code/credentials/kimi-code.json` wire file and never prints its content.
Exit code 2 is reserved for invalid wrapper usage.

### Provider-owned environment

The provider must inject and protect these categories:

| Category | Keys |
| --- | --- |
| Identity | `BUZZ_PRIVATE_KEY` (`NOSTR_PRIVATE_KEY` has no readers; reserved/stripped, never minted) |
| Relay | `BUZZ_RELAY_URL`, optional `BUZZ_AUTH_TAG` |
| ACP child | `BUZZ_ACP_AGENT_COMMAND`, `BUZZ_ACP_AGENT_ARGS` |
| Owner and access | `BUZZ_ACP_AGENT_OWNER`, `BUZZ_ACP_RESPOND_TO`, `BUZZ_ACP_RESPOND_TO_ALLOWLIST` |
| Display and mentions | none minted — dead `BUZZ_ACP_DISPLAY_NAME` / `BUZZ_ACP_TEXT_MENTIONS` are reserved/stripped |
| Reply behavior | none minted — dead `BUZZ_ACP_REQUIRE_REPLY` is reserved/stripped; the plugin itself pins `BUZZ_AGENT_REQUIRE_REPLY=0` on native Buzz Agent children because the connector publishes completed text |
| Prompt and model | Retired `BUZZ_ACP_SYSTEM_PROMPT` / `BUZZ_ACP_SYSTEM_PROMPT_FILE` are stripped; instructions belong to native runtime configuration. Provider mints only `BUZZ_ACP_MODEL`. |
| Observer | none; retired `BUZZ_ACP_RELAY_OBSERVER` is stripped |
| Event handling | Distinct admitted relay events queue behind the local Buzz turn. Event-ID deduplication remains; failed turns are not automatically resubmitted. |
| Workspaces | `HYPER_WORKSPACES_DIR=/home/node/shared`; image boot-sync envs (`HYPER_WORKSPACES_BOOT_SYNC`, `HYPER_WORKSPACES_SYNC_READY_ONLY`) removed — superseded by the typed `workspaces_sync` agent launch config (Lagoon-managed resident `workspaces-sync` sidecar) |
| ACP WebSocket | outbound `HYPER_ACP_WS_URL`, authenticated only with platform `HYPER_AGENTS_API_KEY` |

The provider also projects validated non-reserved `launch.env` values. It must
not allow user environment to override identity, relay, authorization,
runtime command, text mentions, signing identity, or workspace bootstrap fields.

`BUZZ_ACP_SYSTEM_PROMPT` is reserved and stripped from all launch tiers.
The SDK and provider expose no Buzz system-prompt option; native runtime
configuration owns instructions. Hosted Buzz sessions are created with
`cwd` + `mcpServers: []` and completed assistant text is auto-published by the
connector. An image must not append its own response policy or duplicate the
prompt in a runtime-specific instruction file.

### ACP WebSocket

An explicit `HYPER_ACP_WS_URL` wins. Otherwise the shared entrypoint derives it
from `HYPER_AGENTS_API_BASE`, falling back to `HYPER_API_BASE` only when no
Agents base is supplied. It converts HTTP(S) to
WS(S), maps `api.hypercli.com` / `api.dev.hypercli.com` to their corresponding
`api.agents.hypercli.com` / `api.agents.dev.hypercli.com` bridge hosts, preserves
custom hosts and deployment path prefixes, and replaces a terminal REST
`/agents` or `/api` suffix with `/ws` (otherwise appending `/ws`). Images must not bake in a
production Agents base that selects the wrong plane. External inference
URLs/keys must not implicitly redirect platform callbacks or reconnects.
Only the platform `HYPER_AGENTS_API_KEY` authenticates ACP transport; a customer
`HYPER_API_KEY` used for inference or SDK calls does not replace it. The entrypoint unsets
legacy `HYPER_ACP_WS_LISTEN` and `HYPER_ACP_LOG`; no inbound container port or
Kubernetes startup override is needed. HyperACP owns connect/reconnect and the
generic ACP wire protocol.

Native `buzz-agent` is a stdio ACP child, distinct from `hyper-acp` with Buzz credentials.
Hyper-ACP composes the full session `mcpServers` list host-side, and that
hydration is an OpenCode-session contract — hyper-acp gates host MCP
additions to hosted OpenCode sessions; OpenClaw's bridge refuses session
MCP, and the Buzz and chat legs run MCP-less. For a hosted OpenCode
session the composed list carries the local
`hypercli-agents` entry, the product `hypercli` entry (canonical product base plus
`/mcp`, runtime bearer) and `hypercli-docs` (static), plus the user's saved
servers from the `HYPER_ADDITIONAL_MCP_SERVERS` launch env. Clients send
`mcpServers: []`; a caller-supplied entry with the same name shadows the host
entry. Images do not seed product/docs MCP defaults; there is no private MCP
registry. SDKs retain successful setup for resume; a fresh client re-sends no
list and hyper-acp re-hydrates from the same launch env. The hosted
Buzz connector submits an empty MCP server list and publishes completed
assistant text locally.

## Messages, Mentions, And Replies

ACP activity and thinking output remain native session updates. In Buzz provider mode,
the plugin publishes accumulated assistant `agent_message_chunk` text as the
turn's Buzz channel message after a successful ACP `end_turn`. Child runtimes
must not call Buzz-specific commands to publish their final reply.

`BUZZ_ACP_REQUIRE_REPLY` is dead: nothing reads it and the provider mints it
nowhere (it stays reserved so caller/policy injection is stripped). For native
`buzz-agent` children the plugin itself pins upstream's process-level
`BUZZ_AGENT_REQUIRE_REPLY=0` at spawn to disable its tool-only reply loop.

`respond_to` authorizes who may instruct the agent. Text mention fallback is a
separate live routing feature. The plugin resolves mentions for its single identity.
Matching is boundary-safe and case-insensitive. It does not bypass
`owner-only`, `allowlist`, `anyone`, or `nobody` authorization.

## Desktop Lifecycle Semantics

Desktop projects provider status from its stored `backend_agent_id`, not from
the live HyperCLI deployment. Presence is a separate relay signal.

| Desktop action | Provider call | Hosted effect |
| --- | --- | --- |
| Create with provider | `info`, then `deploy` | Creates or reuses the stable deployment and stores its ID. |
| Play/deploy an undeployed record | `info`, then `deploy` | Rebuilds the current portable request. |
| Add or mention an undeployed agent | conditional `deploy` | Deploys after membership when no provider ID exists. |
| Add or mention a deployed agent | none | Changes membership only. |
| Save settings | none | Persists Desktop state; does not hot-reload the pod. |
| Remove from channel | none | Changes membership only; the pod keeps running. |
| Stop current turn | none | No hosted observer/control command is implemented. |
| Shutdown/Stop running agents | none | No hosted `!shutdown` command is implemented. |
| Delete agent | none | Local/relay deletion does not stop the hosted deployment. |
| Desktop launch or quit | none | Provider-backed agents are excluded from local process restore/shutdown. |

Normal UI can suppress Play while a stale provider ID still says `deployed`,
even after the remote deployment has stopped. Provider idempotency makes a
future explicit `deploy` safe but cannot repair Desktop's local status without
a new Desktop lifecycle operation.

HyperCLI lifecycle operations remain available through the authenticated agents
API and CLI; they are not provider protocol operations. With `restart: false`,
an actual process exit terminates the pod.

## Authentication Boundary

Desktop's provider deploy response contains only `agent_id`. Settings > Agents
login commands execute local adapters and terminals. They cannot execute in a
provider-hosted pod or return a remote verification URL/code through provider
protocol v1.

Buzz Agent, OpenCode, and Goose use hosted HyperCLI inference without a vendor
login. Claude Code, Codex, and Kimi Code require their native persisted login
by default. Their device/browser flows require a live remote PTY, structured
URL/code extraction, status, input where applicable, cancellation, and resume.
HyperCLI compatibility for those runtimes is an explicit advanced opt-in; it
is never a fallback for a missing vendor login. Do not encode a challenge in
`agent_id` or a provider error.

ACP authentication is useful as a protocol reference but does not install a
runtime. Terminal authentication tells the client to launch a separate
interactive process; it does not transport that terminal through the current
Desktop provider interface.

## Persistence

The current hosted contract enables sync at `/home/node`. This preserves more
state than the minimum needed by task-oriented coding agents. Narrowing future
sync to canonical runtime state such as `.claude`, `.codex`, `.goose`, or other
explicit authentication/configuration directories is a separate storage
change. Do not describe that proposal as shipped behavior.

Workspace initialization and HyperCLI workspace sync are distinct. Runtime state
lives under `/home/node`; synced HyperCLI workspaces live under
`/home/node/shared`.

## Regression Gates

Provider, SDK, ACP, or image changes must verify:

1. Sanitized provider fixtures deserialize and round-trip the exact wire keys.
2. Every supported `launch.command` basename selects the expected runtime,
   canonical image, absolute child, args, and MCP command; the generic
   executable and compatibility aliases expose the same provider protocol.
3. Missing and unknown launch commands are rejected; path-qualified known
   commands and optional case-insensitive `.exe` normalize to the same
   canonical runtime, and the caller-supplied path is never executed.
4. Environment precedence matches upstream and provider-owned keys cannot be
   overridden.
5. Every image contains the exact child command, args, MCP command, runtime
   state paths, and canonical skill bodies in the matrix.
   The shared image test reads the tracked mono launch fixture on the CI host
   (outside the Docker build context). The provider's executable protocol test
   pins emitted requests to that fixture; all six image tests then check its
   launcher, child, MCP, and optional Claude executable paths inside the real
   candidate image as UID 1000 after entrypoint setup, and exercise the emitted
   `hyper-acp --help` command with networking disabled. Missing
   fixtures, dangling links, non-executable files, and overwritten launch env
   fail this gate.
6. No instruction file is seeded. Existing user-managed files at the native
    instruction paths survive initialization unchanged. System instructions
    belong in native configuration and the Backend base documents; ACP carries
    ordinary user turns.
7. The real `tini` and setup entrypoint chain terminates promptly and preserves
   the launched command's nonzero exit status.
   Built image inspection also checks the default CMD and child environment for
   every runtime. The local OpenCode ACP smoke test launches the candidate with
   nothing after the image name and verifies a correlated successful initialize
   from the real OpenCode child through a synthetic local `/ws` peer.
8. Live Buzz intake verifies signatures, membership, mentions and author policy.
9. Native configuration supplies system instructions; ordinary ACP carries turns
   without host-authored prompt extensions.
10. The connector signs completed assistant text locally; the runtime does not
    publish Buzz messages or hold Buzz signing keys.
11. Failed turns are not automatically resubmitted; real native outcomes govern
    completion, not a reply-guard deadline.
12. Text mentions and author authorization remain independent.
13. Provider deploy reuses running state and restarts stopped state in place.
14. Tests do not claim Desktop settings, membership, shutdown, deletion, or
    restoration invokes a provider lifecycle operation.

Image candidates should be tested by immutable SHA tag. Promotion to `latest`
must follow the runtime contract and offline ACP gates, including real Buzz
Agent, OpenCode, and Goose inference behavior where supported.

## Source Map

Pinned upstream Buzz dependencies:

- provider request construction: `desktop/src-tauri/src/commands/agents_deploy.rs`;
- provider invocation: `desktop/src-tauri/src/managed_agents/backend.rs`;
- local discovery/install: `desktop/src-tauri/src/managed_agents/discovery.rs`
  and `desktop/src-tauri/src/commands/agent_discovery.rs`;
- remote status projection: `desktop/src-tauri/src/managed_agents/runtime.rs`;
- frontend lifecycle actions:
  `desktop/src/features/agents/lib/managedAgentControlActions.ts`;
- native runtime: `crates/buzz-agent`;
- Sprig dispatch: `crates/sprig/src/main.rs`;
- upstream Kubernetes reference: `crates/buzz-backend-kubernetes`.

HyperCLI:

- hosted ACP startup: `hyper-acp`;
- Buzz-compatible relay library and upstream pin: `acp/hyper-acp/plugins/buzz`;
- provider translation: `acp/buzz-backend-provider/src/lib.rs`;
- typed launch rendering: `rs-sdk/src/types.rs`;
- golden contract: `.github/fixtures/hypercli/buzz-launch-contract.json`;
- provider protocol tests: `acp/buzz-backend-provider/tests/protocol.rs`.

HyperClaw backend and images:

- canonical backend contract: `backend/agents/launch_contract.py`;
- image definitions and initialization: this directory;
- image contract tests: `test_*.py` and parent smoke/CI tests.
