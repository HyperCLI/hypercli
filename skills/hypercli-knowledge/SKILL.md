---
name: hypercli-knowledge
version: 1
firstrun: false
related_skills:
  - hypercli-auth
  - hypercli-flows
description: >
  Upload, inspect, download, and delete arbitrary account files in private
  30-day storage (hyper files), stat, list, download, publish, convert,
  summarize, share, and sync the durable published files of a platform
  session (hyper files with --session-id), and search session memory,
  inspect history, and request summary rebuilds. Use for hyper files and
  hyper memory commands. For media flow discovery, submission, and render
  tracking, use hypercli-flows.
commands:
  - hyper files upload ./reference.png
  - hyper files get <file-id>
  - hyper files download-url <file-id>
  - hyper files ls research/ --session-id <session-id> --json
  - hyper files stat research/report.pdf --session-id <session-id> --json
  - hyper files upload ./report.pdf --dest research/report.pdf --session-id <session-id> --json
  - hyper files sync --session-id <session-id> --dest files --json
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
- https://docs.hypercli.com/cli/commands/memory

## Complete command map

| Area | Command | Effect |
| --- | --- | --- |
| Upload a file | `hyper files upload <path> [--json]` | Remote, private 30-day storage (any file type, 100 MB request budget); returns once ready |
| Inspect a file | `hyper files get <id> [--json]` | Remote read; metadata, state, and retention expiry |
| Resolve a download link | `hyper files download-url <id> [--json]` | Remote read; prints a time-limited signed URL |
| Delete a file | `hyper files delete <id> [--yes] [--json]` | Remote, permanent deletion |
| List session files | `hyper files ls [prefix] [--session-id ID] [--json]` | Remote read of the selected session's published files |
| Inspect a session file | `hyper files stat <path-or-file-id> [--session-id ID] [--revision ID] [--json]` | Remote read; committed revision metadata |
| Download a session file | `hyper files get <path-or-file-id> [--session-id ID] [--markdown] [--part N] [--out PATH] [--json]` | Local write; original or one Markdown part |
| Publish into a session | `hyper files upload <path> --dest REL [--session-id ID] [--json]` | Remote, publication-committed |
| Sync a session | `hyper files sync [--dest DIR] [--prefix P] [--session-id ID] [--overwrite] [--rm] [--json]` | Local write; one explicit pull |
| Convert to Markdown | `hyper files tomd <path-or-file-id> [--session-id ID] [--json]` | Remote; queues conversion once |
| Summarize a session file | `hyper files summarize <path-or-file-id> [--session-id ID] [--json]` | Remote; queues one full summarization |
| Share a session file | `hyper files share <path-or-file-id> [--session-id ID] [--ttl-seconds N] [--json]` | Remote; mints one expiring public link |
| Withdraw a session file share | `hyper files withdraw <share-id> [--id SESSION_ID] [--json]` | Remote; revokes the public link |
| Search session memory | `hyper memory search <query...> [--session-id ID] [--agent-id ID] [--cursor CURSOR] [--limit N] [--json]` | Remote read |
| Read a session summary | `hyper memory summary <ID> [--json]` | Remote read |
| Read indexed chunks | `hyper memory chunks <ID> [--cursor CURSOR] [--limit N] [--json]` | Remote read |
| Read recent messages | `hyper memory tail <ID> [--n N] [--json]` | Remote read |
| Rebuild a summary | `hyper memory rebuild <ID> [--json]` | Remote; limited by the server to once per 24 hours |

## Choose the storage surface

| Need | Surface |
| --- | --- |
| Arbitrary private account files (30-day retention, 100 MB request budget, signed downloads, or flow/tool inputs) | `hyper files` |
| Durable published conversation files, shared with every session member | `hyper files` with `--session-id` |
| Indexed session memory, summaries, and recent conversation history | `hyper memory` |

Platform file IDs and session IDs are distinct. Memory commands use the remote session-memory API.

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

## Session files

With a platform session selected (`--session-id`, or the `HYPER_SESSION_ID`
worker binding), `hyper files` operates on that session's durable published
files: every current member sees every published file.

```bash
hyper files ls research/ --session-id <session-id>
hyper files stat research/report.pdf --session-id <session-id> --json
hyper files get research/report.pdf --session-id <session-id>
hyper files upload ./report.pdf --dest research/report.pdf --session-id <session-id>
hyper files sync --session-id <session-id> --dest files --prefix research/reports
```

- Session selection is flags-only: `--id`/`--session-id` wins over
  `HYPER_SESSION_ID`, conflicting selectors are rejected, and the positional
  is a session-relative path or file UUID, never a session ID. `--account`
  stays on account files inside a bound environment.
- `ls` lists the session's published files (`--summarized`, `--modified-since`,
  `--sort modified --desc`, `--limit`); `stat` reads one file's committed
  metadata. Human output shows relative ages; `--json` keeps exact UTC.
- `get` downloads the original, or one committed Markdown part with
  `--markdown --part N`. `upload --dest` publishes a local file and returns
  only after the backend commits the publication.
- `tomd` and `summarize` are the only operations that queue conversion or
  summarization; read their status back with `stat`.
- `sync` runs once: it writes missing files, skips unchanged ones, reports
  conflicts unless `--overwrite`, and with `--rm` prunes only unchanged
  previously synced paths absent from the complete listing. A repeat run
  with no changes is a no-op.
- `share` mints one expiring public link (default seven days). The link
  prints only from the explicit share command; never paste it into a reply or
  a log.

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

- Keep file IDs, signed URLs, keys, and search results private.
- For session memory, report the session scope, pagination completeness, and
  summary state; search hits and recent history do not prove summary coverage.
