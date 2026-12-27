# HyperCLI

Official SDKs, CLI, and documentation for the HyperCLI platform: GPU
instances and jobs, managed agents, hosted inference, and flow/media pipelines.

## Session context

Use [persona commands](docs/cli/commands/persona.mdx) for session persona
guidance, USER, and optional SOUL overrides. Send user messages unchanged.

## SDKs

Write code against these. Each package README covers installation, auth, and
the full method surface.

| Directory | Package | Language | Highlights |
|---|---|---|---|
| [`ts-sdk/`](ts-sdk) | `@hypercli.com/sdk` | TypeScript (Node.js >= 18) | Jobs, files, deployments, keys, host access |
| [`py-sdk/`](py-sdk) | `hypercli-sdk` | Python | Jobs, instances, renders/ComfyUI, deployments |
| [`rs-sdk/`](rs-sdk) | `hypercli-sdk` | Rust | Core product API, optional [encrypted sessions](rs-sdk/README.md#encrypted-sessions) |

### Native session import

The agent owner can set [native session import](docs/cli/commands/agents.mdx#native-session-import)
on create or update. Choose `all` (default), `none`, or `hypercli` for verified
HyperCLI-created sessions only. Non-private sessions remain discoverable in
every mode. Tightening the policy removes disallowed imported history and its
search data. Native sessions and live HyperCLI messages remain intact.
Omitting the field on update keeps the current setting.

| SDK | Create or update option | Returned agent field |
|---|---|---|
| TypeScript | `{ sessionImport: 'hypercli' }` | `agent.sessionImport` |
| Python | `session_import="hypercli"` | `agent.session_import` |
| Rust | `session_import: Some(SessionImportPolicy::Hypercli)` | `deployment.session_import` |

The SDKs read older responses without the field as `all`. An explicit write
requires the Backend to confirm the requested policy in its response.

### GPU workload credentials

The SDKs use the account credential for platform requests, including job
token issuance. Generic health probes, direct HTTP connections and public
load balancers receive no automatic `Authorization` header. Enable both
HTTPS load balancing and authentication to use a job bearer with ComfyUI
or Gradio. A cached job token stays off direct connections.

Rust callers: `GradioJob::auth_header()` now returns
`Result<Option<String>, HyperCliError>`. Set `Authorization` only for
`Some(value)` and omit the header for `None`.

## CLI

The TypeScript CLI ships the `hyper` binary and reads `~/.hypercli` credentials.

| Directory | Package | Status |
|---|---|---|
| [`ts-cli/`](ts-cli) | `@hypercli.com/cli` | Current CLI (`npm install -g @hypercli.com/cli`) |

To let one hosted agent reach a local service or run one command on your
machine, see [Host ports and commands](docs/cli/commands/host.mdx).
The [Node SDK](ts-sdk/README.md#host-access-node-only) and
[Rust SDK](rs-sdk/README.md#host-access) expose the same operations, except
the `hyper-proxy` helper binary and its local owner-control CLI surface,
which are Rust-only.

## Documentation

The public docs site is built from [`docs/`](docs) (Mintlify). Start with:

- [Quickstart](docs/quickstart.mdx)
- [Authentication](docs/authentication.mdx)
- [CLI reference](docs/cli/index.mdx)
- [Agents](docs/agents/index.mdx)
- [Inference](docs/inference/index.mdx)

## Examples

Runnable recipes live in [docs/examples](docs/examples/index.mdx): vLLM
serving, embeddings, speech, and TTS on HyperCLI GPU instances.
