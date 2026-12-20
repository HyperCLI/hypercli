---
name: hyper-proxy-host-exec
version: 1
firstrun: false
related_skills:
  - hypercli-agents
  - hyper-proxy-port-forward
  - hyper-proxy-browser-use
description: >
  Run one exact owner-approved command on the owner's machine from a hosted
  agent and report the observed exit code and output; request owner-approved
  access to an exact host port or one-shot command and publish or consume
  host resources with `hyper host`. This skill owns the host-access approval
  flow — device discovery, the `host_request` card contract, owner controls,
  and the CLI map — with the `host_exec`, `host_request`, and `host_list`
  MCP tools. Use for a host-side result such as the checked-out Git
  revision, rather than a persistent shell. Browser internet egress through
  the in-cluster WARP SOCKS alias `hyper-proxy:8080` is a separate operation,
  never host access. A persistent port forward belongs to
  `hyper-proxy-port-forward`; browser and Chrome debugging endpoints belong
  to `hyper-proxy-browser-use`.
tools:
  - host_exec
  - host_request
  - host_list
commands:
  - hyper host --help
  - hyper host ls
  - hyper host publish <host> <agent-id> connect <port>
  - hyper host publish <host> <agent-id> exec [--stdin] [--cwd DIR] [--timeout SECONDS] -- PROGRAM [ARG...]
  - hyper host connect <host> <port> [local-port]
  - hyper host exec <exposure-id> [--stdin]
  - hyper --json host exec <exposure-id>
---

# HyperCLI Host Access

Load `hypercli` for routing and `hypercli-agents` for the local MCP tools.
This skill owns the host-access family: the owner approval flow, device
discovery, the `host_request` card contract, owner controls, the complete
`hyper host` CLI map, and the one exact host command with its exit receipt.
For a persistent port forward and destination check, load
`hyper-proxy-port-forward`. For browser and Chrome debugging endpoints, load
`hyper-proxy-browser-use`. The in-cluster WARP SOCKS egress alias
`hyper-proxy:8080` serves browser internet egress; it is never host access.

Host access is disconnected by default. The agent decides whether an exact
connect or exec operation is needed and whether to request it. Loading this
skill does not require a request or a user-facing prompt, and no prompt text is
generated automatically.

## When the owner says “use this host”

If the owner already published the exact operation, use **Copy command** on its
publication for the exact `hyper host connect <handle> <port>` or
`hyper host exec <exposure>` line; consume that offer rather than requesting
approval again.
For a new request, use the device the owner explicitly selected for this DM or
the handle they just supplied. Otherwise:

1. Check the local `hypercli-agents` tool list for `host_list`. Use it **only if
   advertised**. The CLI equivalent is `hyper host ls` **only if** the installed
   `hyper host --help` lists it. Older versions provide neither.
2. Count only this owner's online devices **accepting new requests**. An
   owner-side `hyper-proxy` process serving an existing share declines new
   requests. Being online or having an exposure does not make it an approval
   target. If eligibility is unknown, do not claim the device accepts requests.
3. For one eligible device, name it on the exact-operation request card without
   another selection prompt. For several, ask which handle to use. For a
   successful empty list, say no devices are accepting requests. If discovery
   is unavailable or failed, say “I can’t list devices from here,” not “You
   have no hosts.”

When selection is still needed, point to **Settings → Proxy → Device sharing**.
Ask for **Handle on this device** and have the owner turn on **Allow agents to
access this machine** if it is off. Discovery and enabling the publisher approve
nothing; the owner still approves the exact operation.

`hyper me`
checks account identity, not sharing; its result is no reason to reconfigure
Atlas or to predict whether a host request will succeed. `hostname`, `uname`,
and loopback probes inside the agent describe only the agent container.

For an existing service, ask only for missing handle and port, then request
connect in the current product session. Connect takes **host and port**, not an
exposure ID. Ask for OS and executable details only if the owner wants a new
process launched. Exec takes the **approved exposure ID**; `$HOME` and `~` in
literal argv do not expand. Keep unrelated runner enrollment, integrations
and account setup out of this exchange.

Use the canonical [HyperCLI website](https://hypercli.com) for the product entry
point. Run `hyper host --help` and consult the host reference on the docs
site (https://docs.hypercli.com/cli/commands/host) rather than guessing
options. In the mono repository, see
[docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#access-to-a-published-host-port-or-command)
for component ownership. The Agents API serves host WebSockets through
`host_router`; there is no dedicated relay deployment.

## Agent-originated requests

Discover the local `hypercli-agents` MCP tools. Use the current invocation's exact
`HYPER_SESSION_ID` when supplied. Given an exact source reference, call
`get_chat({"source":"<exact-source>"})` to resolve the product session; if neither
is available, ask instead of selecting the latest chat. Call `host_request` with
that product `targetSessionId`, a fresh `requestId`, the host handle, and exact operation.
Hyper-ACP constructs and publishes the matching inert v1 request card itself through
that session's existing native binding, then sends the owner request. Never call
`materialize_artifact` for a host request, guess a session, or reuse a request ID
for a different operation.

The card's `data` has exactly this host-request meaning:

- `data.type` is `"hypercli.host-request"`.
- `data.requestId` is exactly the request's `requestId`; Hyper-ACP inserts it.
- `data.host.handle` is the requested host handle.
- `data.operation` is the SDK `Resource` wire shape: either
  `{kind:"connect",port}` or
  `{kind:"exec",argv,cwd,timeout,piped_stdin}`. Use the wire names `timeout` and
  `piped_stdin`, not the TypeScript publisher's `timeoutSeconds` and
  `pipedStdin` names.

Artifact publication only displays the request card. It is not owner approval,
a grant, a connection, a process launch, or evidence that the owner saw it.

### Connect example

Call `host_request` with the exact session, request ID, host, and operation:

```json
{
  "targetSessionId": "<session-id>",
  "requestId": "<request-id>",
  "host": "mbp",
  "operation": { "kind": "connect", "port": 5173 }
}
```

The runtime retains the grant privately; keep using the same runtime. Only after owner approval, consume the approved connect with `host_connect`:

```json
{ "host": "mbp", "port": 5173 }
```

A ready result returns a `127.0.0.1` address and port local to the agent
runtime's network namespace. It is not a public URL and must not be described
as one. Approval is not listener readiness, and a bound address is not proof
that the host destination answered.

### Exec example

Call `host_request` with the exact session, request ID, host, and operation. The
`argv` array below is literal; it is not a shell command line:

```json
{
  "targetSessionId": "<session-id>",
  "requestId": "<request-id>",
  "host": "mbp",
  "operation": {
    "kind": "exec",
    "argv": ["/usr/bin/git", "status", "--short"],
    "cwd": "/Users/owner/project",
    "timeout": 30,
    "piped_stdin": false
  }
}
```

Only after owner approval, call `host_exec` with the exposure returned for that
approved request:

```json
{ "exposure": "<exposure-id>" }
```

Consume that exposure once. A second execution needs a fresh owner-approved
publication and exposure; never substitute the request ID or artifact ID for
the exposure. Supply stdin only when the approved operation allows piped stdin.
Approval is not proof that the process spawned. No shell or execution retry is
inserted implicitly. Preserve the real stdout, stderr, and observed exit status;
`host_exec` represents output bytes as base64 and can return an explicit failure
instead of an exit result. A nonzero exit is a real result, not success and not
an automatic reason to run the command again.

## Run one published host command

For “which revision is my local checkout on?”, the command must run in the
owner's checkout, not the agent's workspace.

1. **Identify the operation.** Use the device discovery above for selection.
   Agree on literal argv, the owner's working
   directory, timeout and whether stdin is needed. If no matching offer exists,
   use the request card and `host_request` flow above with those
   exact values. Alternatively the owner can publish from their machine:

    ```bash
    hyper host publish workstation <agent-id> exec --cwd /path/to/checkout -- git rev-parse HEAD
    ```

    Keep the publisher running. No shell is inserted between `--` and the program.
2. **Consume once inside the selected agent.** Call local `hypercli-agents`
   MCP `host_exec` with `{"exposure":"<approved-exposure-id>"}`, or run
   `hyper --json host exec <exposure-id>`. Use the exposure from approval or
   publication; a card ID or request ID does not identify a runnable command.
   Supply `stdin_base64` to MCP (or `--stdin` to the CLI) only for an offer
   published with piped stdin.
3. **Read the receipt.** Decode stdout and stderr separately. For the Git
   example, report the revision only if the process exited with zero and
   returned a revision. Report a nonzero exit as observed. If the connection
   drops without an exit receipt, say the outcome is unknown: running it again
   could repeat work. A new execution needs a new approved exposure.

A one-shot exec is bounded by its timeout; it is not a service supervisor.
If a browser needs to remain open, prefer the owner starting a dedicated
profile. If the owner requests a launch via exec, first confirm the OS,
executable, and dedicated profile path. A launch receipt neither approves a
port forward nor proves that the browser is listening. Request connect
separately and check the service through the returned address.

## Owner controls and state limits

**Allow once**, **Decline**, and **Revoke** are app-owned owner controls, never
agent tools or agent-authored artifact fields. The agent must not synthesize,
select, or claim those decisions. Opening, reloading, or copying a request card
or receipt performs no host work and does not repeat an execution.

Publisher and withdrawal state is current-process state. A visible card does
not establish a durable host-request revision or live owner authority. After
the publisher state is gone, history or reload cannot restore its owner
controls; do not claim that they were restored. Unavailable, declined, revoked,
and disconnected states are not approval. Selected-tab access is unavailable;
this request surface covers only exact connect and exec operations.

## Existing CLI alternatives

The existing CLI can publish from the owner's machine and consume from an
authorized hosted runtime without using the agent-originated card flow:

```bash
hyper host publish <host> <agent-id> connect <port>
hyper host publish <host> <agent-id> exec [--stdin] [--cwd DIR] [--timeout SECONDS] -- PROGRAM [ARG...]
hyper host connect <host> <port> [local-port]
hyper host exec <exposure-id> [--stdin]
```

`publish` targets one agent with one exact operation. Connect consumption keeps
its runtime-local forward open while the foreground command remains active.
Exec consumption uses the returned exposure once. Arguments after `--` are
literal argv: there is no implicit shell, reformulation, or retry. Preserve the
command's actual stdout, stderr, and exit status rather than flattening them
into a success message. Check the installed `hyper host --help` for the exact
accepted options.

## Failures

- Transport ambiguity: if the connection drops without an exit receipt, say
  the outcome is unknown — running it again could repeat work. One exposure is
  one command; a new execution needs a new owner-approved exposure, never a
  blind retry with the request ID or artifact ID.
- State confusion: approval is not listener readiness and not proof that the
  process spawned; a nonzero exit is a real result, not success and not an
  automatic reason to run the command again. Unavailable, declined, revoked,
  and disconnected states are not approval.
- Scope violation: publication is not approval — a displayed card is not a
  grant, a connection, or a process launch. When the owner declines or the
  operation is refused, stop; do not synthesize an owner decision, open a
  public port, or substitute a different host or service.
- Version drift: when the installed `hyper host --help` contradicts this
  skill, follow the help, act, and report the drift.
