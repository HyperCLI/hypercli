# HyperCLI agent images

## Coding Agents

`hypercli/docker/coding/` contains the public images used by hosted coding agents. Each
provider has its own Dockerfile and test:

```text
coding/
├── buzz-agent/
├── opencode/
├── codex/
├── claude/
├── goose/
├── kimi-code/
└── pi/
```

`agent-base/` builds the shared `hypercli-agent-base` image (runtime floor, the
shared ACP carrier — hyper-acp, the Buzz plugin toolchain, and the common
entrypoint — plus the X11 agent desktop stack); `hypercli/docker/openclaw/` (public submodule) and
`hypercli/docker/hermes-agent/` build the OpenClaw
and Hermes runtime images on top of it. The image table (names, Dockerfiles,
build contexts) and the local build commands live in [`README.md`](README.md);
this file is the runtime and desktop reference.

The canonical `hypercli-agent-base` installs Python, build tools, `jq`, `rg`
(ripgrep), `pdftotext` (poppler-utils), `pandoc`, passwordless sudo for
`node`, and HyperCLI skills. It does not
inherit from or contain OpenClaw.
`HYPERCLI_REF` defaults to `main`; `HYPERCLI_SHA` is an opt-in exact override.

The base image also carries the shared X11 agent-desktop stack: Xvfb, xfwm4,
x11vnc, the Debian `novnc` package with websockify, plank, Thunar,
xfce4-terminal, feh, and Google Chrome (via the `hypercli-chrome` wrapper).

The `hypercli-chrome` wrapper turns `HYPER_PROXY_HOST` into Chrome's
`--proxy-server`: a boolean-ish true value (`1`, `true`, `yes`, `on`,
`enabled`, case-insensitive) selects the canonical in-cluster endpoint
`socks5://hyper-proxy:8080`; a boolean-ish false value (`0`, `false`, `no`,
`off`, `disabled`) disables proxying; any other non-empty value passes
through unchanged as an explicit proxy URL.

The wrapper always launches Chrome with `--no-sandbox`: agent pods are not
guaranteed the kernel primitives (setuid helper or unprivileged user
namespaces) Chrome's sandbox needs, and Chrome hard-refuses to launch when
sandbox setup fails; the per-agent pod/namespace is the security boundary.
The "You are using an unsupported command-line flag" infobar that flag
triggers is suppressed image-wide by the managed Chrome policy at
`/etc/opt/chrome/policies/managed/hypercli.json`
(`CommandLineFlagSecurityWarningsEnabled: false`, installed from
`agent-base/chrome-policies-managed.json`), the documented enterprise policy for
exactly this warning.

`agent-base/desktop.sh` is sourced by the OpenClaw and Hermes entrypoints and does
nothing unless `HYPER_DESKTOP_ENABLED` is truthy. When enabled,
`hyper_start_desktop` exports `HYPER_PROXY_HOST=true` when the variable is
unset, so every Chrome in the desktop session egresses through the cluster
proxy by default (an explicit URL or boolean-ish false value overrides), and
then:

1. starts Xvfb on `${DISPLAY:-:99}` with `${HYPER_DESKTOP_GEOMETRY:-1280x800x24}`;
2. paints the background: feh `--bg-fill` with
   `${HYPER_DESKTOP_BACKGROUND_IMAGE:-/opt/hypercli/share/hypercli-bg.png}`,
   falling back to an `xsetroot` solid color;
3. starts xfwm4, then plank with a bottom dock pinned to Chrome, Thunar, and
   xfce4-terminal;
4. opens a welcome Chrome window via `hypercli-chrome`;
5. starts x11vnc on localhost `${HYPER_VNC_PORT:-5900}` and websockify serving
   `/usr/share/novnc/` on `${HYPER_DESKTOP_PORT:-${OPENCLAW_DESKTOP_PORT:-3000}}`.

Missing desktop runtime packages fail fast with an error; a missing plank or
welcome-Chrome binary only skips that piece.

The base image installs its custom viewer as
`/usr/share/novnc/hyper-desktop.html`, next to the stock `vnc.html` and
`vnc_lite.html` pages, which remain available. At build time
`agent-base/patch-novnc.mjs` applies two patches (the older per-patch Python
scripts are EOL'd): it patches the stock full UI (`app/ui.js`, used by
`vnc.html` and `vnc_auto.html`) so the URL query/hash and persisted settings
can no longer override `host`, `port`, `path`, or `password` — the RFB
websocket stays pinned to the page origin defaults — and it reworks the vendored
`core/display.js` so noVNC's viewport scaling fills the container on each
axis instead of aspect-preserving fit: the fixed-geometry Xvfb desktop then
fills whatever page size the embedder gives the viewer without
pillar/letterbox bars, and pointer input is mapped per axis so clicks stay
aligned with the stretched canvas. `hyper-desktop.html` connects
immediately on load, syncs the clipboard both ways, and turns dropped files
into Reef uploads on the agent's `~/Desktop`. Its query-string contract (read
from the query or the hash, like `vnc_lite.html`):

| Param | Meaning |
| --- | --- |
| `path` | websockify path (default `websockify`); may itself carry `?token=...` |
| `scale` | `false` fits the remote viewport inside the page (aspect preserved); anything else fills the page exactly — the default in our embed |
| `ft` | Reef files token |
| `fte` | files-token expiry, epoch seconds |
| `rh` | Reef base URL; defaults to this host without the leading `desktop-` |

Uploads go cross-origin to Reef as `PUT {rh}/files/Desktop/{name}` with the
`ft` bearer token. When embedded, the viewer treats only the allowlisted parent
origins (`tauri://localhost`, `http://tauri.localhost`, `http://localhost:1420`,
`https://agents.hypercli.com`, `https://agents.dev.hypercli.com`) as a trusted
source of fresh tokens: it posts `{type: "hyper-desktop:ft-refresh"}` to the
parent ahead of expiry and accepts `{type: "hyper-desktop:ft", token,
expiresAt}` replies.

The base image carries the bundled HyperCLI toolchain:

| Command | Implementation | Location |
| --- | --- | --- |
| `hyper` | TypeScript `@hypercli.com/cli`, built from `ts-sdk` + `ts-cli` and bundled into one executable | `/opt/hypercli/bin/hyper` |

The toolchain image builds from the checked-out public source and packages
CLI JSON for explicit skill export/install in `/opt/hypercli/lib/cli-skills`.
It also ships the importable TypeScript SDK and its production dependencies in
`/opt/hypercli/sdk`. Agent code running in `/home/node` resolves
`@hypercli.com/sdk` through `/node_modules/@hypercli.com/sdk`, a symlink to that
immutable package. Node's native ancestor lookup works even when persistent
storage masks the entire home directory or a custom image entrypoint bypasses
the shared entrypoint. The link and payload stay outside Reef-synced home
storage; no global Node loader or environment override is needed. Toolchain and
base builds run offline bare-import and artifact `htmlPreview()` construction
probes. The base test mounts a fresh `/home/node`, imports with and without the
default entrypoint, and verifies that a nearer user-owned package keeps normal
precedence. The single-file CLI bundle alone is not the agent authoring package.
The source checkout is not retained in the runtime image.
The TypeScript CLI owns the `hyper` name on `PATH`; every
agent image layered on the base (OpenClaw, Hermes, ACP/coding providers)
inherits it. The base build fails unless `hyper --version` and
`hyper --help` succeed.

The base image is also the ACP carrier: it bakes `hyper-acp`, the Buzz plugin,
the pinned Buzz Sprig multicall binary, the `compute_auth_tag` helper, and
`/opt/hypercli/bin/entrypoint`. Provider images add only
their selected runtime CLI and provider-specific configuration. Config seeds,
the runtime marker, and Buzz provenance live in `/opt/hypercli/share/runtime`.

The persistent sync root remains `/home/node`. The main process initializes the
workspace directly under `/home/node`. It seeds only missing files, so restored
user content is preserved. The retired workspaces mirror no longer creates or
advertises a `shared/` directory; a caller-supplied `HYPER_WORKSPACES_DIR`
override still points Workspace projections wherever the caller chooses.

Coding images discover current HyperCLI skills live: through the CLI —
`hyper skills` list and inspect, plus artifact fetch with
`hyper skills get <skill> <artifact>`, a leg that works in every hosted
runtime — or through the product MCP, which is attached to hosted
OpenCode sessions only today. No skill bodies or indexes are seeded
into the workspace.

Coding images boot generic ACP by default. Intentional Buzz/Nostr launches
inject the agent identity, relay URL, and owner-signed authorization tag and
select `hyper-acp` with Buzz credentials explicitly. See [coding/README.md](coding/README.md)
for the image startup and child-environment contract; shell launches retain
the same image and persistent home.

CI publishes `hypercli-agent-base`, resolves it to an immutable digest, then
builds and tests each provider from that digest. The OpenCode job also runs
the synthetic offline ACP regression before promotion.

## OpenClaw

The independently maintained `hypercli/docker/openclaw/` image (public submodule checkout) remains the OpenClaw runtime.
It is not a base for the Buzz coding-agent images.

The OpenClaw and Hermes images share a general coding-tool floor: Python and
native build tools, Node/npm/npx, pinned Corepack/pnpm/Yarn, media/PDF tools,
editors, archives, HyperCLI with all extras, and passwordless sudo for their
actual runtime users. Runtime-specific applications and plugins remain separate.

OpenClaw and Hermes preserve native user skills; neither seeds platform skill
bodies on startup. Read platform skills through the CLI; the product MCP
surface is attached to hosted OpenCode sessions only, so for these runtimes
the CLI is the surface.

Coding images keep their retained runtime root mounted as the runtime user's
home directory. The resident workspaces-sync mirror is retired: images no
longer create or advertise a `shared/` directory, and SDK launch defaults no
longer exclude `shared/**` from Reef/S3 backup. A caller-supplied
`HYPER_WORKSPACES_DIR` override still directs Workspace projections where the
caller wants them; projections can change during a session, so backing such a
directory up as normal home state can restore stale copies and increase
backup size.

OpenClaw and Hermes seed the bare HyperCLI chat aliases into their runtime
config and boot with `default` over OpenAI Chat Completions. That default is
a stable container contract: the backend can retarget it without breaking
existing containers. Today the image aliases resolve as:

| Alias | Current target | Notes |
| --- | --- | --- |
| `default` | `glm53-flash` | Image default, OpenAI Chat Completions route |
| `coding` | `glm53-flash` | Stable coding alias, OpenAI Chat Completions route |

Model defaults are image-owned, not SDK-owned. The OpenClaw and Hermes
Dockerfiles declare `ARG HYPER_MODELS` / `ARG HYPER_EMBEDDING_MODELS` and wire
them to `ENV` with no hardcoded model values; CI
(`.github/workflows/agents-ci.yml`, global `AGENT_HYPER_MODELS` /
`AGENT_HYPER_EMBEDDING_MODELS` with committed fallbacks) and
`pulumi/pulumi-docker/Pulumi.prod.yaml` (per-image `build_args`) pass the
values — `HYPER_MODELS=default` (first and only entry) and
`HYPER_EMBEDDING_MODELS=qwen3-embedding-4b` — so every build of either image
advertises the same defaults, and a rebuild with different args retargets both
the advertised env and the seeded runtime config at boot. The TS, Python, and
Rust SDKs do not inject these env vars at create time; an explicit caller
launch env remains the per-launch override. The parity between CI fallbacks
and Pulumi build args is guarded by
`agents/tests/unit/test_agent_image_model_defaults.py`, and both sanity
suites assert the image advertises the defaults.

The authoritative alias map lives in
`pulumi/pulumi-agents-k8s/gpus.yaml`, in the parent deployment repository.
Image configs duplicate the public names so runtime UIs can list and select
them before the first model request.

The container default wire is OpenAI Chat Completions with the bare aliases.
The `-anthropic` aliases remain the platform's native Anthropic Messages
surface — served by the hosted `-anthropic` rows — and are the required wire
for Messages-only clients; no chat-wire client references an `-anthropic`
name.

OpenCode boots with `hypercli/default`. Its native V2 seed exposes only
`default` and `coding`; their `modelID` values select the bare `default` and
`coding` aliases, so both use OpenAI Chat Completions. The gateway retains its
explicit protocol and compatibility aliases for other clients, but OpenCode
does not seed an Anthropic provider or duplicate those rows in its selector.

The OpenCode, OpenClaw, and Hermes seeds additionally register the loopback
`hyper-acp` provider surface: real provider entries pointing explicitly at
the in-pod hyper-acp loopback inference listener (`http://127.0.0.1:18522`,
`HYPER_ACP_INFERENCE_PORT` default) with the three hardcoded model names
`hyper-acp/coding`, `hyper-acp/default`, and `hyper-acp/decision`. The
listener proxies `/v1/chat/completions`, `/v1/messages`, and `/v1/systemone`
to `HYPER_INFERENCE_BASE` (defaulting to `HYPER_API_BASE`), rewriting each
slot to its platform alias for that wire (`coding-anthropic` /
`default-anthropic` on `/v1/messages`, the bare name on
`/v1/chat/completions`; `decision`, or `d3-mini` on the dev gateways), and
streams responses through without any proxy-side timeout. The listener asks
for no inbound credential — it is reachable only inside the pod — and puts
the lane's configured key, else the runtime key, on the upstream request.
A per-slot retarget comes from the Backend inference-target CRUD via
`HYPER_INFERENCE_*_URL`, `HYPER_INFERENCE_*_MODEL`, and `HYPER_INFERENCE_*_KEY`.
Because the seeded provider points at the loopback listener and nothing else,
"localhost provider unavailable" is the only failure mode: an unreachable
upstream answers an explicit machine-readable 503 model-unavailable error
instead of hanging or falling back to another gateway. Boot defaults stay on
the `hypercli/*` contract; the additive provider is selectable, never a
default, and existing user-managed configuration is preserved.

Hyper-ACP composes the full session `mcpServers` list host-side from launch
environment: the local `hypercli-agents` server with host-managed credentials,
the product `hypercli` entry (canonical product base plus `/mcp`),
`hypercli-docs`, and the user's saved servers from
`HYPER_ADDITIONAL_MCP_SERVERS`. Clients send `mcpServers: []`; same-named
caller entries shadow host additions. Images do not seed these entries.
Model inference retains its independent canonical credential
resolution. Existing user-managed OpenCode configuration is preserved.

OpenClaw `memory.search` defaults to native file search, including Markdown in
`~/shared` when that directory exists (the memory-search extra path remains
configured for retained homes), using `qwen3-embedding-4b` at
`${HYPER_INFERENCE_BASE}/v1`. On fresh
and retained homes the image defaults `rememberAcrossConversations` to `false`
and preserves explicit global and per-agent settings. Backend indexes conversation
history separately.

Hermes uses its native external memory provider
slot and boots with `memory.provider: mem0`. mem0 is no longer part of the
Hermes core tree at v1.0.x: upstream ships it as the vendor-maintained
`mem0` plugin-catalog entry, and the image bakes exactly that catalog pin —
repo `mem0ai/mem0`, the entry's reviewed full commit SHA, subdir
`integrations/hermes-plugin-mem0` — into Hermes' bundled providers
directory, where memory-provider discovery resolves `memory.provider`
without a runtime catalog install or GitHub egress. The plugin's own
pyproject pins its Python dependencies (`mem0ai>=2.0.10,<3`,
`httpx>=0.27,<1`, `qdrant-client>=1.9,<2` for the local store), which the
image bakes into the sealed upstream venv; the standalone plugin shares one
process-wide local Qdrant backend across concurrent OSS sessions (refcounted
close), so nothing patches it. The image ships a checked-in Mem0 config at
`/home/hermes/.hermes/mem0.json`: Mem0 OSS mode, an OpenAI-style LLM provider
set to `default`, an OpenAI-style embedder set to
`qwen3-embedding-4b` with 2560-dimensional vectors, and local Qdrant storage
under `/home/hermes/.hermes/mem0_qdrant`, rewritten at boot from
`HYPER_INFERENCE_BASE` (mem0 prefers the config's `openai_base_url` over the
environment). mem0 forwards the embedder's
`embedding_dims` as the `dimensions` request parameter on every embeddings
call; Qwen3-Embedding supports MRL dims (1024-2560), and the deployed
LiteLLM deployments allowlist `dimensions` via `allowed_openai_params`
(`pulumi/pulumi-agents-k8s/litellm_models.yaml` for the order-2 OpenRouter
fallback, `agents/gpu-operator` registration for the order-1 vLLM rows) —
without the allowlist LiteLLM's openai provider 400s dim-pinned requests for
any model not named `text-embedding-3*`. Launch credentials are projected
through the managed runtime environment, not written into the durable Mem0
config. The image's one source patch is the ACP adapter's failed-turn
error delivery (the upstream block only delivers a failure summary when
nothing was streamed yet); it is applied at build time and not persisted in
the image.

## Security boundary

Coding images intentionally grant passwordless sudo to the `node` user. Hosted
ACP permission behavior is controlled by native runtime configuration and
advertised session choices. Hyper-acp forwards permission callbacks unchanged;
it does not auto-approve. The effective boundary is
therefore the per-agent namespace, filesystem/persistence scope, resource
limits, and scoped runtime credentials. The current per-agent NetworkPolicy
restricts ingress but does not restrict egress.

Lagoon materializes caller-supplied runtime `env` and `secrets` as per-launch
`agent-env` ConfigMap and `agent-secrets` Secret inputs that exist only for the
lifetime of the runtime launch, but Backend also persists those raw
values in ordinary launch JSON and exposes env/secrets/exec APIs. Do not treat
these images or the unsigned provider test release as a production-safe secret
boundary until Backend moves launch secrets to encrypted/external references and
narrows those read/exec capabilities.
