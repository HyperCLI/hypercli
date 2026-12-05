---
name: hypercli-host-connect
description: >
  Forward one owner-approved TCP port from the owner's computer into a hosted
  agent. Use for a local dev server, preview, or service behind a host proxy
  forward; browser internet egress through WARP is a separate operation.
commands:
  - hyper host publish <host> <agent-id> connect <port>
  - hyper host connect <host> <port> [local-port]
---

# Forward a host port to the agent

Identify the owner's host handle, the receiving agent, and the port on which
the owner's service already listens. For example, to read a preview served on
the owner's loopback port `5173`:

1. **Get the exact offer.** If the owner already shared that port with this
   agent, use the existing offer. Otherwise follow `hypercli-host` and call
   `host_request` for `{"kind":"connect","port":5173}`; Hyper-ACP publishes the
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

If approval is declined or the forward cannot bind, report which step failed.
Do not open a public port, change browser proxy settings, or substitute a
different host or service. For a one-shot command use `hypercli-host-exec`.

## Example: an owner-provided Chrome debugging port

Use `hypercli-host` to select the request target before asking the owner for a
handle. Use the invocation's `HYPER_SESSION_ID` or call `get_chat` with an exact
source reference to obtain the actual product DM session ID; never use the latest
chat or the participant's internal session ID. If the owner
already has a dedicated browser listening on loopback `9223`, request only
`connect` to `9223`. No OS, browser executable, or exec approval is needed.
Verify `/json/version` at the **returned agent-local address** and look for the
browser version and debugger endpoint before passing that origin to
`cdp-web-browsing`. Leave the managed desktop's `9222` instance alone.
