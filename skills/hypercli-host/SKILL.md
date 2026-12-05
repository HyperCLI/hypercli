---
name: hypercli-host
description: >
  Request owner-approved access to an exact host port or one-shot command from
  an agent, and publish or consume host resources with `hyper host`. Use for
  `materialize_artifact` plus `host_request`, runtime `host_connect` and
  `host_exec`, and the existing CLI host workflows. Host access starts
  disconnected; requesting it is optional.
commands:
  - hyper host --help
  - hyper host publish <host> <agent-id> connect <port>
  - hyper host publish <host> <agent-id> exec [--stdin] [--cwd DIR] [--timeout SECONDS] -- PROGRAM [ARG...]
  - hyper host connect <host> <port> [local-port]
  - hyper host exec <exposure-id> [--stdin]
---

# HyperCLI Host Access

For a port forward and destination check, load `hypercli-host-connect`.
For one host command and its exit receipt, load `hypercli-host-exec`.

Host access is disconnected by default. The agent decides whether an exact
connect or exec operation is needed and whether to request it. Loading this
skill does not require a request or a user-facing prompt, and no prompt text is
generated automatically.

## When the owner says “use this host”

If the owner already published the exact operation, use **Copy agent instruction**
on its publication; consume that offer rather than requesting approval again.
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
point. In a managed image, run `hyper host --help` and consult
`/opt/hypercli/docs` when available rather than guessing options. In the mono
repository, see
[docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#access-to-a-published-host-port-or-command)
for component ownership. The Agents API serves host WebSockets through
`host_router`; there is no dedicated relay deployment.

## Agent-originated requests

Discover the local `hypercli-agents` MCP tools. For an agent-originated request,
first call ordinary `materialize_artifact` to publish an inert v1 request card,
then call `host_request` for the same operation. Use the exact product
`targetSessionId`, a fresh `requestId`, the same host handle, and identical
operation values at both calls. Never guess a session or reuse a request ID for
a different operation.

The card's `data` has exactly this host-request meaning:

- `data.type` is `"hypercli.host-request"`.
- `data.host.handle` is the requested host handle.
- `data.operation` is the SDK `Resource` wire shape: either
  `{kind:"connect",port}` or
  `{kind:"exec",argv,cwd,timeout,piped_stdin}`. Use the wire names `timeout` and
  `piped_stdin`, not the TypeScript publisher's `timeoutSeconds` and
  `pipedStdin` names.

Artifact publication only displays the request card. It is not owner approval,
a grant, a connection, a process launch, or evidence that the owner saw it.

### Connect example

Call `materialize_artifact` first:

```json
{
  "targetSessionId": "<session-id>",
  "requestId": "<request-id>",
  "artifact": {
    "v": 1,
    "data": {
      "type": "hypercli.host-request",
      "host": { "handle": "mbp" },
      "operation": { "kind": "connect", "port": 5173 }
    }
  }
}
```

Then call `host_request` with the same session, request ID, host, and operation:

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

Call `materialize_artifact` first. The `argv` array below is literal; it is not
a shell command line:

```json
{
  "targetSessionId": "<session-id>",
  "requestId": "<request-id>",
  "artifact": {
    "v": 1,
    "data": {
      "type": "hypercli.host-request",
      "host": { "handle": "mbp" },
      "operation": {
        "kind": "exec",
        "argv": ["/usr/bin/git", "status", "--short"],
        "cwd": "/Users/owner/project",
        "timeout": 30,
        "piped_stdin": false
      }
    }
  }
}
```

Then call `host_request` with the same session, request ID, host, and operation:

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
