---
name: hypercli-auth
version: 1
firstrun: false
related_skills:
  - hypercli-agents
description: >
  Diagnose and configure HyperCLI credentials, API bases, and inactive keys,
  and authenticate hosted Buzz coding-runtime harnesses. Use when choosing
  between HYPER_API_KEY and HYPER_AGENTS_API_KEY, running hyper me safely,
  applying hyper configure, or signing OpenCode, Goose, Claude Code, Codex,
  or Kimi Code into a hosted runtime. This skill owns credential
  precedence, API-base selection, and harness sign-in rules.
commands:
  - hyper configure
  - hyper me
  - hyper me --json
  - hyper agents shell <agent>
---

# HyperCLI Authentication

Load the `hypercli` skill for the operation itself. Use this skill before
changing a credential, API base, or coding-harness login.

Passwords an account keeps stored on the platform are not this skill's
subject. Know one rule when you choose a key: an agent's runtime key can
read every credential its owner has stored.

Keep these authorities separate:

- **HyperCLI product auth** covers identity, jobs, uploads, flows, and
  voice — everything resolves through the product key chain below.
- **HyperCLI agent/runtime auth** covers the managed-agent APIs and is
  normally narrower than product auth.
- **Harness/vendor sign-in** belongs to Claude Code, Codex, OpenCode,
  Goose, or Kimi Code. A HyperCLI key is not automatically an Anthropic,
  OpenAI, or Moonshot login.

Never invent a credential bridge between these authorities.

## Resolve Credentials Exactly

The shared SDK/CLI credential resolves in this order:

1. Explicit canonical credential, where supported.
2. Environment `HYPER_API_KEY`.
3. The canonical `HYPER_API_KEY` saved by `hyper configure` in
   `$HYPER_HOME/config`, or `~/.hypercli/config` when `HYPER_HOME` is unset.
4. Environment `HYPER_AGENTS_API_KEY`, only when no canonical source
   provides a key.

A saved canonical key beats the managed runtime environment fallback.
This fallback applies to the shared client, including product requests;
the key's scopes still determine which operations are allowed. Writing a
lower-priority source does not change the active credential. Unset or
replace the actual winning source.

`hyper configure` is the preferred way to set the local product key; it
writes the active config file with owner-only read/write permissions. Do not pass key
literals on other command lines — they leak through shell history and
process lists.

## API Base and Environment Selection

`HYPER_API_BASE` selects product/inference; `HYPER_AGENTS_API_BASE` independently
selects direct Agent control and never inference. Both are customer
environment/config settings. Without an Agents base, Agent endpoints derive
from the product base. Namespace-specific base overrides remain unsupported.
Select dev product/inference with `HYPER_API_BASE=https://api.dev.hypercli.com`
in environment/config. If an Agents base is already configured, also set
`HYPER_AGENTS_API_BASE=https://api.agents.dev.hypercli.com` when the intent is
to move Agent control to dev. Public TS/Python/ACP CLIs do not support `--dev` or
`--prod`; those flags are reserved for admin tooling. Do not select another API base unless
the user explicitly intends that environment. Read the
[configuration reference](https://docs.hypercli.com/cli/configuration)
before changing a base URL setting.

## Diagnose Without Revealing Secrets

Print source names, never values:

```bash
test -n "${HYPER_API_KEY:-}" && echo HYPER_API_KEY present || echo HYPER_API_KEY missing
test -n "${HYPER_AGENTS_API_KEY:-}" && echo HYPER_AGENTS_API_KEY present || echo HYPER_AGENTS_API_KEY missing
test -s ~/.hypercli/config && echo config present || echo config missing
```

Then test identity once:

```bash
hyper me
```

`hyper me` prints identity, capability, and entitlement fields for the
active key. Its output can include account and key identifiers; keep it
private and use `hyper me --json` only for private automation. A `401`
there means the resolved credential is rejected, not that one group is
misconfigured.

## Handle Inactive Or Under-Scoped Keys

A `401` detail such as `API key is inactive` means the selected key was
recognized but deactivated. Stop; retrying cannot reactivate it.

1. Record only the winning source name, resolved environment (prod/dev),
   status, and server detail.
2. Replace or activate the key at the highest-priority source.
3. Run `hyper me` once more before retrying the original operation.

A `403` usually means a valid identity lacks the requested capability.
Inspect the capabilities shown by `hyper me`; do not substitute another
credential without the user's authorization.

Hosted runtime keys are injected by the control plane and revoked during
runtime cleanup. Do not copy an injected runtime key into persistent config
or vendor sign-in files.

## Keep Secrets Out Of State And Output

- Prefer `hyper configure` for a normal local product key; it writes
  the active config file with restrictive permissions. Environment
  `HYPER_API_KEY` still wins; environment `HYPER_AGENTS_API_KEY` does not.
- Treat `~/.hypercli/config`, `~/.hypercli/agents.json`, and harness
  sign-in files as secrets.
- Do not dump `env`, `printenv`, config files, or `hyper agents ls --json`
  while debugging. Agent inventory can include launch environment values.
- Never send a credential through source control, an issue, or a shell
  command recorded in history.

Hosted Buzz images are not a general secret vault: launch environment can
be exposed through management APIs and egress is not restricted. Do not
inject a valuable long-lived vendor key when creating or starting Buzz
runtimes.

## Authenticate Hosted Buzz Runtimes

Identify the runtime from the deployment's runtime label, then use that runtime's
native authentication interface below. The Buzz plugin exposes no auth-method or
model probe commands. SDK auth helpers offer native OpenCode, Codex and Claude
login methods. Other runtimes return no SDK login methods, and unsupported status
returns an explicit error rather than launching a probe child.

Runner and Lagoon inject consistent defaults for `HYPER_API_BASE`,
`HYPER_AGENTS_API_BASE`, the appropriate ACP URL, and scoped `HYPER_AGENTS_API_KEY`.
Customers may override either base through launch `env` or `secrets`. A customer
`HYPER_API_KEY` in either map is preserved and overrides the default runtime key;
on ordinary deployments any broader grants belong to that supplied key. The
launch owner's auth key is never automatically forwarded. An ordinary issued
runtime key can use supported operations on its own deployment, never manage
siblings. Agents issues reserved Atlas one non-expiring, owner-wide
`HYPER_API_KEY` at creation and rotates it on Reset. Use that product key
for account operations, including GPU jobs and skills. Check `hyper me`
for current grants. Do not copy the owner's key to a worker.

Explicit `HYPER_ACP_WS_URL` wins; otherwise derive it from the Agents base,
falling back to the product base only if no Agents base is supplied. Images
must not bake in a production Agents base that selects the wrong plane.
External inference URLs/keys must not implicitly redirect platform callbacks
or reconnects. ACP transport uses the separate platform runtime key.

| Runtime | What works in the hosted image | What does not happen |
| --- | --- | --- |
| OpenCode | A seeded HyperCLI provider reads the runtime key and API base. Zero entries from `opencode auth list` does not invalidate this env-backed provider. | The runtime key is not converted into an OpenCode vendor login. |
| Goose | A seeded `hypercli` custom provider reads the runtime key and agents base; no vendor login is required for that provider. | The runtime's provider method does not grant new HyperCLI scopes. |
| Claude Code | The image exposes `claude-ai-login` and `console-login`; inspect with `claude auth status --json`. | `HYPER_AGENTS_API_KEY` is not Anthropic Console, Claude subscription, or SSO auth. |
| Codex | The image exposes API-key and OpenAI account sign-in methods; inspect with `codex login status`. | The runtime key is not an OpenAI key or account login. Do not seed `.codex/auth.json` with it as an inferred bridge. |
| Kimi Code | The image exposes upstream `login`; inspect with `kimi login --help`. | The runtime key is not a Moonshot/Kimi login. |

OpenCode and Goose should normally start with the injected HyperCLI
provider. If native ACP session setup fails, check presence only with the
`test -n` form above; do not print the values or copy the runtime key into
another file.

Claude Code, Codex, and Kimi Code require upstream human-owned sign-in
state. An operator may enter the runtime through an approved interactive
session:

```bash
hyper agents shell <agent>
```

Inside that private terminal, use the vendor's installed help and human
flow, for example `claude auth status --json` and `claude auth login`,
`codex login status`, or `kimi login`. The human must complete browser,
device, subscription, SSO, or secret prompts. The remote agent must not ask
for a token in-band, select a different account, or claim success before
the vendor status command succeeds. A running harness process may need an
operator-approved restart to read newly written sign-in state; do not
restart it implicitly.

For Codex and Claude Code, `hyper agents login` runs the vendor's own flow
without a shell: a device URL and one-time code for Codex, a pasted
`code#state` for Claude Code. `hypercli-agents` owns the command, its flows,
and what each prints. The rules here still bind: the human completes every
browser and consent step, the codes are single-use secrets that never enter
a reply, and a sign-in is claimed only after the vendor's status command
reports it.

If installed versions disagree with this matrix, stop and inspect their
current `--help` output and discover current guides with MCP `hyper_skills`. Do not improvise a
login bridge.
