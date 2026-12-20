---
name: hyper-proxy-port-forward
version: 1
firstrun: false
related_skills:
  - hyper-proxy-host-exec
  - hyper-proxy-browser-use
  - hypercli-agents
description: >
  Forward one owner-approved TCP port from the owner's computer into a hosted
  agent with `hyper host connect` or the `host_connect` MCP tool. Use for a
  local dev server, preview, or service behind a host proxy forward. Browser
  internet egress through the in-cluster WARP SOCKS alias `hyper-proxy:8080`
  is a separate operation, never host access. Browser and Chrome debugging
  endpoints belong to `hyper-proxy-browser-use`; one exact host command
  belongs to `hyper-proxy-host-exec`.
tools:
  - host_connect
commands:
  - hyper host publish <host> <agent-id> connect <port>
  - hyper host connect <host> <port> [local-port]
---

# Forward a host port to the agent

Load `hypercli` for routing and `hypercli-agents` for the local MCP tools.
This skill owns one lane of the host-access family: the persistent port
forward. For the owner approval flow, device discovery, the `host_request`
card contract, and owner controls, load `hyper-proxy-host-exec`; it owns the
family's doctrine. For browser or Chrome debugging endpoints reached through
a forward, load `hyper-proxy-browser-use`. The in-cluster WARP SOCKS egress
alias `hyper-proxy:8080` serves browser internet egress; it is never host
access.

Identify the owner's host handle, the receiving agent, and the port on which
the owner's service already listens. For example, to read a preview served on
the owner's loopback port `5173`:

1. **Get the exact offer.** If the owner already shared that port with this
   agent, use the existing offer. Otherwise follow `hyper-proxy-host-exec` and
   call `host_request` for `{"kind":"connect","port":5173}`; Hyper-ACP publishes the
   request card automatically. Wait for approval. Alternatively the owner can run
   `hyper host publish workstation <agent-id> connect 5173` on the service
   machine and keep it running. Use only one publisher for the share.
2. **Bind inside the agent.** Call the local `hypercli-agents` MCP tool
   `host_connect` with `{"host":"workstation","port":5173}`, substituting the
   actual handle. Or run `hyper host connect workstation 5173` in the
   hosted runtime and keep that process running. Use the returned loopback
   address; the local port need not be `5173`.
3. **Verify the destination.** From that same agent, request a known page or
   health route using the service's protocol and the returned address. Report
   the response you observed. A bound listener alone does not establish that
   the preview loaded. If the owner revokes the share or the publisher exits,
   stop using the address.

## Failures

- State confusion: a bound listener is not a working forward and approval is
  not listener readiness. Verify the destination through the service's
  protocol before reporting success; if the owner revokes the share or the
  publisher exits, stop using the returned address.
- Scope violation: if approval is declined or the forward cannot bind, report
  which step failed. Do not open a public port, change browser proxy settings,
  or substitute a different host or service.
- Version drift: when the installed `hyper host --help` contradicts this
  skill, follow the help, act, and report the drift.
