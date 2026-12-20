---
name: hypercli
version: 1
firstrun: false
related_skills:
  - hypercli-auth
description: >
  Operate HyperCLI product APIs, GPU jobs, media flows, voice, managed
  agents, and host access with the `hyper` CLI. Use as the router for identity,
  credentials, agents, compute, flows, files, voice, and host operations.
commands:
  - hyper --help
  - hyper me
  - hyper configure
  - hyper skills
  - hyper skills get <skill> <artifact>
---

# HyperCLI

Use the bundled `hyper` command. Run `hyper --help` and
`hyper <group> --help` before guessing flags. Detailed references live
on the docs site (https://docs.hypercli.com).

For credential resolution or coding-harness login, load the `hypercli-auth`
skill. For identity and entitlements load `hypercli-account`. For media
generation load `hypercli-flows`. For files, workspaces, or session memory
load `hypercli-knowledge`. For GPU jobs load `hypercli-compute`. For managed
runtimes load `hypercli-agents`. For every evidence, visualization, rich-media,
or interactive DM artifact, load `generate-artifact` and use its complete SDK
model inventory and construction path. For owner-approved host access load
the `hyper-proxy-host-exec` owner skill: device discovery, the request card,
owner controls, and one exact host command. For a persistent port forward
load `hyper-proxy-port-forward`; for browser and Chrome debugging endpoints
load `hyper-proxy-browser-use`. The `hypercli-host`, `hypercli-host-connect`,
and `hypercli-host-exec` guides remain published alongside them for one
catalog cycle. For voice synthesis and
transcription load `hypercli-voice`.

## Root surface

The v1 command tree is deliberately small:

- `hyper me`: identity, capabilities, and entitlements for the active key.
- `hyper configure`: write the local product API key to
  `~/.hypercli/config`.
- `hyper skills`: the catalog reader, in six forms. Confirm the current
  one with `hyper skills --help`.

| Need | Command | Reads |
| --- | --- | --- |
| List the catalog the key may see | `hyper skills [--json]`, `hyper skills ls` (alias `hyper skills list`) | Live served catalog |
| Read one skill | `hyper skills <name-or-prefix> [--json]` | Live served catalog |
| Read several skills in one command | `hyper skills <name-or-prefix> [<name-or-prefix>…] [--json]` | Live served catalog |
| Fetch a skill's artifact file | `hyper skills get <name-or-prefix> <artifact-path> [--dest PATH] [--json]` | Live served catalog; a sha256-verified file, by default under `/tmp/hypercli-skills/` |
| Write every bundled skill to a directory | `hyper skills export <dir> [--json]` | Offline: the CLI's bundled snapshot |
| Copy the bundled skills into an agent | `hyper skills install <agent-id> [--dir PATH] [--json]` | Offline snapshot, pushed into the agent |

The list, the read, and `get` answer at call time and show only what the
active key may see. `export` and `install` never consult the catalog: they
carry the snapshot bundled with the installed CLI, which can be older than
the catalog. `install` writes into an agent and overwrites a same-named
`SKILL.md`, so obtain approval for the agent and the directory first;
`hypercli-agents` owns the agent side.

The other groups, in the order `hyper --help` prints them: `hyper acp`,
`hyper soul`, `hyper user`, `hyper persona`, `hyper memory`,
`hyper agents`, `hyper host`, `hyper agent`, `hyper routines`,
`hyper webhooks`, `hyper rooms`, `hyper jobs`, `hyper flow`, `hyper files`,
`hyper integrations`, `hyper credentials`, `hyper voice`, and
`hyper websearch`. A group with a skill in this catalog is owned by the
skill named in the paragraph above; run `hyper skills list` (or `hyper_skills()`)
to discover additional skills visible to the active key. For any other group,
`hyper <group> --help` is the reference, with a docs-site page below where
one exists. `hyper --help` is the authority for the full list the installed
CLI actually has.

Every command accepts `--json`; create-style submissions use `--dry-run` for
preflight validation where current command help lists it. API-base selection —
`HYPER_API_BASE`, `HYPER_AGENTS_API_BASE` — is owned by the `hypercli-auth`
skill; change a base only when the user intends it.

## Authentication

Credential resolution — `HYPER_API_KEY` and `HYPER_AGENTS_API_KEY`, plus
keys saved by `hyper configure` — is owned by the `hypercli-auth` skill;
load it before changing any credential source.

Never print, paste, or send a credential. Before a costly or mutating
operation, validate the intended identity:

```bash
hyper me --json
```

If this returns `401` or says the key is inactive, stop. Do not retry or
select another saved key. Report the API base, credential source name, and
server detail, then follow the `hypercli-auth` skill. See the
[configuration reference][401].

[401]: https://docs.hypercli.com/cli/configuration#diagnosing-401-errors

## Remote Agents

`hyper agents` is owned by the `hypercli-agents` skill. Load it for
observation, lifecycle, logs, container access, routines, and runtime
configuration; its secret-output and approval rules apply there. Read
[the agents reference](https://docs.hypercli.com/cli/commands/agents).

## Reference Map

- `configure`, `me`, `skills`: https://docs.hypercli.com/cli/configuration
- `agents`: https://docs.hypercli.com/cli/commands/agents
- `acp`: https://docs.hypercli.com/cli/commands/acp
- `host`: https://docs.hypercli.com/cli/commands/host
- `routines`: https://docs.hypercli.com/cli/commands/routines
- `webhooks`: https://docs.hypercli.com/cli/commands/webhooks
- `rooms`: https://docs.hypercli.com/cli/commands/rooms
- `jobs`: https://docs.hypercli.com/cli/commands/jobs
- `flow`: https://docs.hypercli.com/cli/commands/flow
- `files`: https://docs.hypercli.com/cli/commands/files
- `voice`: https://docs.hypercli.com/cli/commands/voice
- `credentials`: https://docs.hypercli.com/cli/commands/credentials
- `integrations`: https://docs.hypercli.com/cli/commands/integrations
- `agent`: https://docs.hypercli.com/cli/commands/agent
- `soul`: https://docs.hypercli.com/cli/commands/soul
- `user`: https://docs.hypercli.com/cli/commands/user
- `persona`: https://docs.hypercli.com/cli/commands/persona
- `memory`: https://docs.hypercli.com/cli/commands/memory

If the docs site is unreachable, rely on command help rather than
inventing a contract.
