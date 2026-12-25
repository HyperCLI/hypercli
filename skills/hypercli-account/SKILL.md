---
name: hypercli-account
version: 1
firstrun: false
related_skills:
  - hypercli-agents
  - hypercli-auth
description: >
  Inspect the active HyperCLI identity, capabilities, and entitlements with
  hyper me, read session persona guidance with hyper persona, discover live
  personas with hyper persona list and get, manage account profile and Agent
  SOUL overrides with hyper user and hyper soul, and write the local product
  API key with hyper configure. Use for who-am-I, capability, entitlement,
  persona, and profile questions; hypercli-auth owns credential precedence
  and auth failure diagnosis, grant-code redemption belongs to
  hypercli-agents, and billing, API-key, and wallet reads are not CLI
  commands in this release.
commands:
  - hyper me
  - hyper me --json
  - hyper persona
  - hyper persona list
  - hyper persona get <id>
  - hyper persona resolve
  - hyper user
  - hyper agent <id> soul
  - hyper configure
---

# HyperCLI Account

Load the `hypercli` and `hypercli-auth` skills before account work. This
skill covers identity, profile and Agent metadata, and local credential
commands; `hypercli-auth` owns credential
precedence, environment selection, and failure diagnosis. Reference: the
configuration page on the docs site
(https://docs.hypercli.com/cli/configuration). Confirm exact flags against the
installed `--help` when exactness matters.

## Complete command map

| Area | Command |
| --- | --- |
| Identity, capabilities, entitlements | `hyper me` |
| Session persona guidance | `hyper persona [--id SESSION_ID] [--json]` |
| Live persona catalog and content | `hyper persona list`, `hyper persona ls`, `hyper persona get <id>` |
| Combined USER and effective SOUL view | `hyper persona resolve [--agent <id>]` |
| Read, set, or clear Agent persona selection | `hyper agent <id> persona [<persona-id>] [--clear]` |
| Account profile | `hyper user [--json] [-f <file>|-]` |
| Agent SOUL override | `hyper soul [--agent <id>] [-f <file>|-]` |
| Agent SOUL override by ID | `hyper agent <id> soul` |
| Write the local product API key | `hyper configure` |

Passwords an account keeps stored for tools are not the API keys that sign
requests.

## Identity and entitlements

```bash
hyper me
hyper me --json
```

`hyper me` resolves the active credential and reports the account identity,
the capabilities that key holds, and entitlement state. Read the capability
list before assuming a key may run jobs, flows, agents, or voice: a working
identity does not prove every scope is present. Use `--json` only in
private automation — the payload contains account and key identifiers.

Grant-code redemption changes entitlements; it is owned by
`hypercli-agents`.

## Profile and Agent metadata

Discover current personas with `hyper persona list` (alias `ls`), then inspect
one with `hyper persona get <id>`. Both fetch live content; no generated persona catalog is installed with the CLI.
These commands accept `--json` and `--source live`; there is no offline persona
fallback. Catalog failures are errors, not an empty catalog.

Product MCP `hyper_whoami(session_id: "<uuid>")` reads authorized public
session context as Markdown, including the current brief for a Room child.
Use the platform session UUID. Tool names describe context reads when
attached; check live discovery before relying on any integration.

For session guidance use `hyper persona` or product MCP
`hyper_persona(session_id: "<uuid>")`. The CLI reads `HYPER_SESSION_ID`
unless you supply `--id SESSION_ID`. Read the owner's profile with `hyper user`
or `hyper_user()` and the optional user override with `hyper soul` or
`hyper_soul()`. Empty USER or SOUL is valid; a failed read is not empty.
`hyper persona resolve` returns a combined view: USER and the selected persona, or the stored SOUL
when no persona is selected. Only the CLI resolver applies opt-in debug files after authentication. Use `hyper whoami --id SESSION_ID` for public session context and `hyper me` for account identity.

`hyper user` and `hyper soul` print Backend-owned Markdown; use `-f <file>` or
`-f -` to replace it.
`hyper soul` reads the user's override, not the selected persona.
Runtime self keys cannot mutate SOUL or persona selection; those changes require
an authorized owner key.
After confirming the exact Agent and obtaining approval, select a catalog ID
with `hyper agent <id> persona <persona-id>`, or clear the selector with
`hyper agent <id> persona --clear` to use the stored override alone. Blank IDs are invalid.
Omitting the value reads the selector. Selection changes Backend metadata, not
persona service source.
API-key SOUL/selector writes require owner access and `agents:*`; even a wildcard
runtime-agent key cannot self-write those fields.
For `hyper soul`, user-scoped keys require `--agent <id>`. Confirm the exact
target and obtain approval before replacing Backend-owned content.

The product MCP offers `hyper_persona_list` and `hyper_persona_get` for catalog
discovery. Approved remote writes
(product MCP only) use `hyper_user_update(profile)`, `hyper_soul_update(soul,
agent_id)`, and `hyper_persona_set(persona_id, agent_id)`. Discover the actual
tool schema before calling. Each replacement/selector argument is required:
explicit null clears it; empty USER/SOUL strings store empty Markdown, while
blank persona IDs are invalid. Omit `agent_id` only with an exactly bound key;
target resolution grants no write permission. USER writes require the existing
user-family permission, not the Agent-bound profile-read exception. MCP forwards
the caller's credential and does not bypass Backend owner/scope checks.

## Local credential configuration

```bash
hyper configure
```

`hyper configure` writes the product API key to `$HYPER_HOME/config`, or
`~/.hypercli/config` when `HYPER_HOME` is unset, so it persists across
sessions. The saved key is not always the active credential;
`hypercli-auth` owns the exact chain. After configuring, verify once with
`hyper me` and report the resulting identity, never the key.

## Failure and completion rules

- A `401` means the resolved credential is rejected; follow `hypercli-auth`
  and do not retry with guessed alternates.
- A `403` means a valid identity lacks the capability; re-check the
  capabilities reported by `hyper me` instead of swapping keys.
- Never print the API key, saved config contents, or another account's
  identifiers in a response.
- Report the resolved environment (prod/dev), the identity, the
  capabilities relevant to the task, and the entitlement state — never the
  credential.
