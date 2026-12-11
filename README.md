# HyperCLI

Official SDKs, CLI, and documentation for the HyperCLI platform: GPU
instances and jobs, managed agents, hosted inference, flow/media pipelines,
and shared workspaces.

## Public hosted-agent prompt

[`prompt.md`](prompt.md) is the public default hosted-agent base prompt.
[`prompt.json`](prompt.json) is its generated release/revision metadata; run
`python3 tools/sync_versions.py` after editing the source or `appVersion`.
The SDKs resolve effective default or per-Agent override text from Backend at
call time and do not bundle an offline Markdown fallback.

## SDKs

Write code against these. Each package README covers installation, auth, and
the full method surface.

| Directory | Package | Language | Highlights |
|---|---|---|---|
| [`ts-sdk/`](ts-sdk) | `@hypercli.com/sdk` | TypeScript (Node.js >= 18) | Jobs, files, deployments, keys, workspaces, host access |
| [`py-sdk/`](py-sdk) | `hypercli-sdk` | Python | Jobs, instances, renders/ComfyUI, deployments, workspaces |
| [`rs-sdk/`](rs-sdk) | `hypercli-sdk` | Rust | Core product API |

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
