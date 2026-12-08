---
name: hypercli-agents
description: >
  Create, run, inspect, and control managed HyperCLI agents. Use for
  `hyper agents` lifecycle and wait, logs, exec, shell, file copies,
  routines, grant activation with `hyper agents activate`, dynamic
  routes, archive and restore, the hidden read-only `hyper agents config`
  dump, and the OpenClaw-only `hyper agents models` catalog.
  Also use for publishing inspectable evidence in a local agent DM.
  Credential precedence and API-base selection are owned by
  `hypercli-auth`.
commands:
  - hyper agents --help
  - hyper agents ls
  - hyper agents status <agent>
  - hyper agents create <name> --runtime opencode --dry-run
  - hyper agents wait <agent> --state STOPPED
  - hyper agents exec <agent> -- uname -a
  - hyper agents cp <agent>:/workspace/result.txt ./result.txt
  - hyper agents token <agent>
  - hyper agents routines create --cron "0 9 * * *" --prompt <text> --agent <agent>
  - hyper agents activate <code>
  - hyper agents routes add <agent> <name> --port N
  - hyper agents archive <agent>
  - hyper agents restore <agent>
---

# HyperCLI Agents

Load the `hypercli` and `hypercli-auth` skills before remote work. The
managed image command reference is
`/opt/hypercli/docs/cli/commands/agents.mdx`. Run `hyper agents --help` and
`hyper agents <command> --help` against the installed CLI when exact
options matter; hidden power commands appear only in the reference docs.

## Complete command map

| Area | Commands |
| --- | --- |
| Discovery | `ls`, `status` |
| Lifecycle | `create`, `wait`, `start`, `stop`, `delete` |
| Container access | `logs`, `exec`, `shell`, `cp` |
| Routines | `routines list`, `routines create`, `routines delete` |
| Grants | `activate` |
| Hidden power | `token`, `routes`, `config get` (read-only), `models` (OpenClaw only), `archive`, `restore`, `routines update` |

API-base selection — `HYPER_API_BASE` for product/inference and
`HYPER_AGENTS_API_BASE` for direct Agent control — is owned by the
`hypercli-auth` skill; load it before changing either.

## Inspect before changing

For evidence worth inspecting in the current local DM, discover
`materialize_artifact` on the local `hypercli-agents` MCP server. If available,
pass only the exact product conversation's `targetSessionId`, a fresh `requestId`
for each new publication, and `artifact`. Never guess the session or include
secrets: tool arguments can appear in history. For evidence only, omit
`interaction`, for example
`artifact: {"v":1,"title":"Build result","data":{"Tests passed":12,"Warnings":[]}}`
(substitute the actual facts). For a simple answer, or if the tool is absent,
use text. A lost response is uncertain; retry only the identical request with
its original ID, never a fresh ID. A successful revision link means the
artifact was retained, not that anyone saw it. Don't repeat the card in prose.

Use the exact current DM's product session ID: `HYPER_SESSION_ID` from the
invocation when supplied, or another explicitly supplied exact ID. Given an exact
source reference, call `get_chat({"source":"<exact-source>"})` to resolve it; if
neither is available, ask. Never guess, select the latest chat, or substitute a
native session ID. `requestId` is fresh for a genuinely new publication and stable
only for an identical retry.

### Artifact authoring

For every evidence, visualization, rich-media, or interactive DM artifact, load
`generate-artifact` before authoring. It owns the complete 48-class SDK inventory,
exact data types, construction and publication procedure, and durable answer
contract. Do not hand-assemble an untyped dictionary, infer fields from prototype
controls, or use raw renderer internals in place of a real SDK model. If the
required typed artifact path is unavailable, use text and report the limitation.

Keep host access on the `hypercli-host` flow: call `host_request` with the exact
session, request ID, host, and operation. Hyper-ACP constructs and publishes the
matching `hypercli.host-request` card without `interaction`; agents never call
`materialize_artifact` for it. The owner's host choice comes from `host_request`,
not an authored reply. Approval, status updates, and history reloads need no card
publication call.

Resolve a user-supplied name with bounded reads:

```bash
hyper agents ls
hyper agents status <agent>
hyper agents logs <agent>
```

Table output is the safe default. `ls --json` can include launch
environment values; keep it private and never paste it wholesale. Logs and
config output can contain credentials or private user content, so query
narrowly and redact values when reporting.

## Create and lifecycle

Create on `opencode` unless the owner names another runtime; use a named
runtime exactly as the owner wrote it, and never pick one on your own
initiative. The accepted runtime names change with the installed CLI, so take
them from `hyper agents --help`, never from memory.
Create and start are mutations: show the owner the exact command for each and
get an explicit yes to that command immediately before running it. Dry-run the
create first:

```bash
hyper agents create docs-agent --runtime opencode --dry-run
hyper agents create docs-agent --runtime opencode
hyper agents wait <agent> --state STOPPED
```

A hosted create acknowledges `CREATING` while storage is provisioned and
settles to `STOPPED`; it does not start a runtime. `start`, below, is the
separate mutation that stands it up. Do not put secrets directly in command history;
environment values passed at create time are sensitive even in a dry run.
Where the catalog offers the `hypercli-atlas-launch-agent` workflow, it
carries the agree, preflight, create, start sequence for a worker on an
owner's behalf. It requires verified management access: an ordinary runtime
credential cannot create or manage a sibling, even if the workflow is listed.

Lifecycle commands are mutations — obtain approval and re-resolve the exact
target immediately before acting:

```bash
hyper agents start <agent>
hyper agents stop <agent>
hyper agents delete <agent>
```

`stop` preserves the record and synced state; `delete` removes the runtime
and record. A successful acknowledgement can be transitional:
`hyper agents wait <agent>` (optionally with `--state`) confirms the target
state before dependent steps.

## Container access

Use the least powerful operation that answers the question:

```bash
hyper agents logs <agent> -f
hyper agents exec <agent> -- uname -a
hyper agents cp <agent>:/workspace/result.txt ./result.txt
hyper agents shell <agent>
```

- `logs` prints recent output; `-f` follows. Log content can include
  application secrets.
- `exec` runs one remote command after `--` and is non-interactive. Avoid
  environment or config dumps, and preserve the remote exit status and
  stderr.
- `cp` moves files in either direction with the `<agent>:<path>` syntax.
  Confirm overwrites and obtain approval before writing remotely.
- `shell` is an interactive session with broad authority, intended for
  human operator work such as harness sign-in; keep transcripts private.

`hyper agents token <agent>` (hidden) mints a fresh scoped key and prints
it once: plain stdout carries only the key, `--json` carries the full
record. Nothing is stored on disk, so treat stdout as secret-bearing, save
the key immediately, and never paste it into logs or replies.

## Routines

Routines are the scheduled and recurring task surface for an agent:

```bash
hyper agents routines list --agent <agent>
hyper agents routines create --cron "0 9 * * *" --prompt "Summarize overnight progress" --agent <agent>
hyper agents routines create --run-at 2026-10-01T09:00:00Z --prompt "One-shot reminder"
hyper agents routines delete <routine-id>
```

`routines create` takes no positionals: exactly one of `--cron EXPR` or
`--run-at ISO`, plus `--prompt TEXT`, with optional `--agent ID`,
`--name N`, and `--disabled`. `routines delete` takes the routine id (not
the agent id). Check `hyper agents routines create --help` for the exact
payload shape before submitting, and treat routine mutations as
approval-gated remote changes. `hyper agents routines update` (hidden)
edits an existing routine in place.

## Activate a grant code

```bash
hyper agents activate <code>
```

`activate` redeems a grant code for the current account and updates the
entitlements visible in `hyper me`. Codes are secrets: do not place an
unredeemed code in logs, issues, or responses, and confirm the resolved
identity with `hyper me` before redeeming.

## Launch configuration and OpenClaw models

Two hidden commands expose an agent's configuration. Both are read-only: the
CLI refuses `hyper agents config set`.

```bash
hyper agents config get <agent>
hyper agents models <agent>
```

`config get` dumps the launch config applied at agent start, for any
runtime. `models` reads the per-agent model catalog and is OpenClaw-only; it
refuses agents on other runtimes. Treat both outputs as sensitive.

## Routes, archive, and restore

`hyper agents routes list <agent>` (hidden) shows the agent's dynamic HTTPS
routes; `hyper agents routes add <agent> <name> --port N` (optional
`--prefix P`, `--no-auth`) adds one, and `hyper agents routes remove <agent> <name>`
deletes one. Inspect current routes before mutating, and change one named
route at a time.

`hyper agents archive <agent>` and `hyper agents restore <agent>` (hidden)
move an agent out of and back into active use. Both are mutations: resolve
the exact target and get approval first.

## Failure handling

- Resolve ambiguous names through `hyper agents ls`; never choose a match
  by guesswork.
- On `401`/`403`, load the `hypercli-auth` skill; do not rotate tokens or
  keys as an automatic retry.
- A timeout or lost response after `create` or `routines create` is
  ambiguous: stop, verify with `hyper agents ls` or `hyper agents routines
  list` under the same auth context, and only then decide — submissions are
  once-only; a blind resubmit can create a duplicate.
- Preserve remote exec exit status and stderr. Do not describe partial
  output as command success.
- A stop acknowledgement means cleanup was accepted, not that the slot is
  released; confirm with `wait` when the next step depends on the state.
- Report agent ID/name, requested action, resulting state, and whether a
  wait reached its target state. Never report a token, key, or code value.
