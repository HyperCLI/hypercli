# HyperCLI CLI

Install `@hypercli.com/cli` on Node.js 22 or later:

```sh
npm install -g @hypercli.com/cli
hyper --help
```

See the [CLI reference](../docs/cli/index.mdx) for the user-facing command map.

## Top-level command design

Use one binary and a small, predictable grammar:

```text
hyper <resource-group> <verb> [arguments] [flags]
hyper <global-command> [arguments] [flags]
```

- Resource families use groups such as `agents`, `jobs`, `files`,
  `rooms`, `skills`, and `integrations`. Verbs inside them stay consistent: `list`,
  `get`, `create`, `logs`, `exec`, `extend`, and `cancel` where applicable.
- Reserve direct top-level commands for global actions or singular resources,
  such as `me`, `configure`, `role`, `soul`, and `user`. Do not add a
  second spelling or top-level shortcut for an existing group operation.
- `src/registry.ts` is the top-level inventory and help order. A command module
  exports `name`, `summary`, `usage`, and `run`; public usage, hidden commands,
  and `tests/ci-matrix.json` must agree. `tests/ci-matrix.test.ts` enforces that
  contract and checks that every help path works offline.
- Universal flags are `--json`, `--output table|json`, and `--help`. Use
  `--dry-run` for local mutation previews, `--yes` to record non-interactive
  approval, and `--` before a command whose flags belong to the remote program.
- A usage error exits 2 before a request. Request/action failures exit 1,
  interruption exits 130, and remote `exec` preserves the remote exit status.

## Output design

The CLI is line-oriented, not a full-screen TUI. Do not add spinners, alternate
screens, colors that carry meaning, or interactive dashboards to ordinary
subcommands.

- stdout carries the result. stderr carries errors and concise diagnostics.
- Print one primary result, never the same success message on both streams.
- Use a table for collections, aligned key/value rows for one resource, raw text
  for logs and command output, and a pipe-safe scalar for an explicitly requested
  credential. Omit absent detail fields rather than printing empty rows.
- A successful command with no output prints nothing. Errors use
  `error: <message>` on stderr and do not manufacture stdout.
- JSON mode emits exactly one `JSON.stringify` value plus a newline on stdout.
  It changes the envelope, not the underlying facts; do not add human prose.

### `hyper jobs` output contract

Mock every subcommand when changing this surface. `tests/jobs.test.ts` renders
all of them through a fake SDK and snapshots stdout, stderr, and exit status in
`tests/__snapshots__/jobs.test.ts.snap`.

| Command | Human stdout | JSON value |
| --- | --- | --- |
| `gpus` | GPU table; catalog count goes to stderr | Array of GPU records |
| `create` | One job detail block | Job object |
| `create --dry-run` | Pretty request object | Same request object |
| `list` / `ls` | Job table; state counts go to stderr | Array of jobs |
| `get` | One job detail block | Job object |
| `token` | Token only, suitable for `$(...)` | `{"token":"..."}` |
| `logs` | Log text only | Log string |
| `cancel` | Exactly one `Canceled <id>` line | `{"id":"...","canceled":true}` |
| `extend` | Updated job detail block only | Job object |
| `exec` | Remote stdout; remote stderr goes to stderr | `{jobId,stdout,stderr,exitCode}` |

Job detail and dry-run output can contain credentials or environment secrets.
Use only explicit fake values in snapshots; never put real secrets in snapshots,
logs, or artifacts.

## Private device pairing

Start `hyper private pair` on the new CLI or `hyper-runner pair` on the new
Runner. On the approving device, `hyper private requests` lists pending CLI
and Runner requests without creating local keys. Run `hyper private approve`
when exactly one such request is pending, or `hyper private approve PAIRING_ID`
to select one by ID. On an empty account, approval registers this CLI as
the first holder before prompting. Type the code displayed on the new device
in the approving terminal. Pairing alone grants no session access.

## Agent chat setup

```sh
hyper agents chat <agent> 'Use the MCP tools' --cwd /workspace/project --mcp-servers servers.json --permissions auto
hyper agents chat <agent> 'Continue' --session <session-id> --cwd /workspace/project --mcp-servers servers.json --permissions auto
cat servers.json | hyper agents chat <agent> 'Use the MCP tools' --mcp-servers - --permissions auto
```

Pass `--permissions auto` to let the agent act without a prompt, or `none` to
deny every request. A one-shot chat cannot answer an interactive permission
request, so a task that needs tools fails without one of them. `--cwd` is the
working directory on the agent, passed unchanged to ACP session setup.
`--mcp-servers` reads a local UTF-8 JSON file or `-` for stdin. Supply the
options again when resuming with `--session`; omitted options use SDK defaults.

The file is a vanilla ACP v1 MCP server array:

```json
[
  {"name":"local-tools","command":"/opt/tools/mcp-server","args":[],"env":[]},
  {"type":"http","name":"http-tools","url":"https://tools.example/mcp","headers":[]},
  {"type":"sse","name":"sse-tools","url":"https://tools.example/sse","headers":[]}
]
```

Stdio entries have no `type` field. Environment entries and headers use
`{"name":"KEY","value":"VALUE"}` pairs. The CLI validates the JSON shape; the
peer decides which transports and setup it supports.
