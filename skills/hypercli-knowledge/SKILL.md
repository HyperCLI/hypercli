---
name: hypercli-knowledge
version: 1
firstrun: false
related_skills:
  - hypercli-auth
  - hypercli-flows
description: >
  Upload, inspect, download, and delete arbitrary account files in private
  30-day storage (hyper files), manage durable HyperCLI shared knowledge
  workspaces through hyper workspaces commands (upload, list, search, Markdown
  projections, grants, sync), and search session memory, inspect history, and
  request summary rebuilds. Use for hyper files, hyper workspaces, and hyper
  memory commands. For media flow discovery, submission, and render tracking,
  use hypercli-flows.
commands:
  - hyper files upload ./reference.png
  - hyper files get <file-id>
  - hyper files download-url <file-id>
  - hyper workspaces list --json
  - hyper workspaces files upload <workspace-ref> ./report.pdf --ws-path <path> --json
  - hyper workspaces files search <workspace-ref> "visual language" --json
  - hyper workspaces files markdown <workspace-ref> <path> --json
  - hyper workspaces grants <workspace-ref> --json
  - hyper memory search "launch notes" --session-id <session-id> --json
  - hyper memory summary <session-id> --json
  - hyper memory chunks <session-id> --limit 50 --json
  - hyper memory tail <session-id> --n 20 --json
  - hyper memory rebuild <session-id> --json
---

# HyperCLI Knowledge

Load the `hypercli` and `hypercli-auth` skills before remote operations. Load
the `hypercli-flows` skill to submit or track media renders using an uploaded
file ID.
Confirm exact flags with each command's `--help` when exactness matters; when
help and this skill disagree, follow help and report the drift. Docs-site
references are:

- https://docs.hypercli.com/cli/commands/files
- https://docs.hypercli.com/cli/commands/workspaces
- https://docs.hypercli.com/cli/commands/memory

## Complete command map

| Area | Command | Effect |
| --- | --- | --- |
| Upload a file | `hyper files upload <path> [--json]` | Remote, private 30-day storage (any file type, 100 MB request budget); returns once ready |
| Inspect a file | `hyper files get <id> [--json]` | Remote read; metadata, state, and retention expiry |
| Resolve a download link | `hyper files download-url <id> [--json]` | Remote read; prints a time-limited signed URL |
| Delete a file | `hyper files delete <id> [--yes] [--json]` | Remote, permanent deletion |
| List workspaces | `hyper workspaces list [--json]` | Remote read |
| Inspect one workspace | `hyper workspaces get <workspace-ref> [--json]` | Remote read |
| Create or reuse a workspace | `hyper workspaces ensure <name> [--slug S] [--json]` | Remote, idempotent |
| Upload a document | `hyper workspaces files upload <ref> <path> [--ws-path P] [--json]` | Remote; waits for processing by default |
| Wait for processing | `hyper workspaces wait <ref> <file-ref> [--timeout 300] [--json]` | Remote read |
| List workspace files | `hyper workspaces files list <ref> [--json]` | Remote read |
| Search workspace files | `hyper workspaces files search <ref> <query...> [--json]` | Remote read; keyword-ranked, up to 50 results |
| Read a Markdown projection | `hyper workspaces files markdown <ref> <path> [--json]` | Remote read |
| Read a manifest | `hyper workspaces manifest <ref> [--json]` | Remote read |
| Download or resolve a link | `hyper workspaces download <ref> <path> [--raw] [--dest P] [--json]`, `hyper workspaces download-url <ref> <path> [--json]` | Remote read; signed URL is a capability |
| Sync projections to disk | `hyper workspaces sync [<ref>] --output-dir DIR [--all] [--ready-only] [--json]` | Local write |
| Search workspaces | `hyper workspaces search <query...> [--json]` | Remote read; keyword-ranked workspace listing |
| Create a workspace | `hyper workspaces create <name> [--slug SLUG] [--description TEXT] [--json]` | Remote, durable |
| Update a workspace | `hyper workspaces update <ref> [--name TEXT] [--slug SLUG] [--description TEXT] [--json]` | Remote, durable |
| Delete a workspace | `hyper workspaces delete <ref> [--yes] [--json]` | Remote, durable |
| Grant access | `hyper workspaces grant <ref> <user\|agent> <subject> [--role ROLE] [--email] [--json]` | Remote, durable |
| Inspect grants | `hyper workspaces grants <ref> [--json]` | Remote read |
| Update a grant | `hyper workspaces update-grant <ref> <grant-id> [--role ROLE] [--expires-at ISO\|none] [--json]` | Remote, durable |
| Revoke access | `hyper workspaces revoke <ref> <grant-id> [--yes] [--json]` | Remote, durable |
| Accept an invite | `hyper workspaces accept-invite <grant-id> [--json]` | Remote, durable |
| Read the access snapshot | `hyper workspaces access <ref> [--json]` | Remote read |
| List workspace agents | `hyper workspaces agents <ref> [--json]` | Remote read |
| Display or rename in place | `hyper workspaces display <ref> [--name TEXT] [--slug TEXT] [--json]` | Remote read or durable rename |
| Inspect one file | `hyper workspaces files get <ref> <path> [--json]` | Remote read |
| Update file metadata | `hyper workspaces files update <ref> <path> [--display-name TEXT] [--keywords KW...] [--summary TEXT] [--json]` | Remote, durable |
| Regenerate projections | `hyper workspaces files regenerate <ref> <path> [--wait] [--json]` | Remote, durable |
| Read file metadata | `hyper workspaces files meta <ref> <path> [--json]` | Remote read |
| Delete a workspace file | `hyper workspaces files delete <ref> <path> [--yes] [--json]` | Remote, durable |
| Search session memory | `hyper memory search <query...> [--session-id ID] [--agent-id ID] [--cursor CURSOR] [--limit N] [--json]` | Remote read |
| Read a session summary | `hyper memory summary <ID> [--json]` | Remote read |
| Read indexed chunks | `hyper memory chunks <ID> [--cursor CURSOR] [--limit N] [--json]` | Remote read |
| Read recent messages | `hyper memory tail <ID> [--n N] [--json]` | Remote read |
| Rebuild a summary | `hyper memory rebuild <ID> [--json]` | Remote; limited by the server to once per 24 hours |

Workspace commands accept a `<ref>` of workspace ID, your display slug, or
owner-scoped slug; ambiguous slugs are rejected server-side with a 409 that
names the workspace ID to use. File paths are workspace-relative. No workspace
command is hidden from `hyper workspaces --help`.

## Choose the storage surface

| Need | Surface |
| --- | --- |
| Arbitrary private account files (30-day retention, 100 MB request budget, signed downloads, or flow/tool inputs) | `hyper files` |
| Durable originals, Markdown projections, search, grants, sync | `hyper workspaces` (or the Workspace SDKs) |
| Indexed session memory, summaries, and recent conversation history | `hyper memory` |

These are not interchangeable. A platform file ID is not a Workspace path or
session ID. Memory commands use the remote session-memory API.

## Platform files

Complete commands: `upload`, `get`, `download-url`, and `delete`.

```bash
hyper files upload ./report.pdf
hyper files get <file-id>
hyper files download-url <file-id>
hyper files delete <file-id> --yes
```

`hyper files` stores arbitrary account-owned files in private storage with
30-day retention and a 100 MB HTTP request-body budget. Uploaded files work on
their own (for storage and signed downloads) as well as inputs to flows and
tools. `upload` requires a readable non-empty local file and returns once the
file is ready. All four accept the CLI-wide `--json` machine output flag;
under `--json`, `delete` skips the confirmation prompt like `--yes`. Capture
the returned ID carefully. `get` shows state, size, content type, expiry,
error, and internal reference URL. `download-url` resolves a fresh download
link for one file and prints only that link. A returned URL may be scoped or
time-limited and anyone holding it can fetch the file, so pipe it into the
downloading tool and never paste it into a reply or a log.

`delete` asks for confirmation unless `--yes` (or `--json`); deletion is
permanent and breaks any pending flow or caller still referencing that file
ID. Resolve the exact ID and check its use before approval.

## Shared knowledge workspaces

`hyper workspaces` manages durable document collections with Markdown
projections, keyword search, and explicit grants.

```bash
hyper workspaces ensure "Team Knowledge" --slug team-knowledge
hyper workspaces files upload team-knowledge ./report.pdf --ws-path projects/example/report.pdf
hyper workspaces files search team-knowledge "visual language"
hyper workspaces files markdown team-knowledge projects/example/report.pdf
hyper workspaces sync team-knowledge --output-dir ~/shared --ready-only
```

- `files upload` waits for processing by default; `--no-wait` returns
  immediately, and `hyper workspaces wait <ref> <file-ref>` polls with
  `--timeout`/`--poll-interval` in seconds.
- File and workspace search are keyword-ranked today (match reasons and scores
  are hints); `files search` answers up to 50 results. Retrieve the projection
  with `files markdown` before citing it.
- `download` writes the Markdown projection by default (`--raw` fetches the
  original); `download-url` prints a time-limited signed link — treat it as a
  credential and never paste it into a reply or log.
- `sync` writes to `<dir>/<workspace-slug>/<path>.md` and overwrites existing
  files; check the destination first and report partial results if a sync
  fails.
- Grants: `grant <ref> <user|agent> <subject> [--role viewer|contributor|admin]`
  (agent subjects accept `hyper agents` refs), `grants <ref>` lists (admin),
  `revoke <ref> <grant-id>` removes. User invites by email:
  `grant <ref> user <email> --email --role <role>` creates a pending grant and
  mails an accept link; `accept-invite <grant-id>` accepts it. Grant management
  needs an admin grant, enforced server-side.
- Delete a file with `files delete <ref> <path> --yes` and a workspace with
  `delete <ref> --yes`; both ask for confirmation without `--yes` (or `--json`).

The same capabilities are available for embedding through the
[TypeScript](https://docs.hypercli.com/ts-sdk/workspaces) and
[Python](https://docs.hypercli.com/sdk/workspaces) Workspace SDKs; prefer the
CLI commands when driving `hyper` directly.

## Session memory

`hyper memory` supports `search`, `summary`, `chunks`, `tail`, and `rebuild`.
All accept `--json`. There is no local file-import command.

```bash
hyper memory search "launch notes" --session-id <session-id> --limit 50 --json
hyper memory search "launch notes" --agent-id <agent-uuid> --json
hyper memory summary <session-id> --json
hyper memory chunks <session-id> --limit 50 --json
hyper memory tail <session-id> --n 20 --json
hyper memory rebuild <session-id> --json
```

- `search` searches indexed session chunks. Optional `--session-id` (`-s`)
  and `--agent-id` (`-a`) scope the query; the agent ID must be a full UUID.
- `summary`, `chunks`, `tail`, and `rebuild` each require one session ID.
  `summary --json` exposes summary text, coverage cursor, timestamps, pending
  state, and failure information.
- `search` and `chunks` accept `--limit` and `--cursor`. Follow `nextCursor`
  while `hasMore` is true; one page is not the complete result. `chunks`
  returns indexed text in ascending sequence order.
- `tail` returns recent logical text messages in chronological order, not raw
  event frames. `--n` defaults to 20. Both `--n` and `--limit` accept integers
  from 1 to 100.
- `rebuild` requests a summary rebuild, limited by the server to once per
  24 hours. A pending response is not a completed summary. Inspect `summary`
  afterward and report pending or failure state honestly. Honor retry-after
  information on errors; do not blindly repeat an uncertain rebuild request.

## Completion and safety

- Distinguish uploaded, processing, ready, failed, and synced workspace states
  from session-memory summary pending/completed/failed states.
- Treat originals, generated Markdown, search results, grants, signed URLs, and
  file IDs as potentially private.
- For session memory, report the session scope, pagination completeness, and
  summary state; search hits and recent history do not prove summary coverage.
- Report workspace/file address, processing state, local destination, and
  whether raw or Markdown content was used. Never expose a signed URL or key.
