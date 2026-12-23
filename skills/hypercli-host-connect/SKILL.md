---
name: hypercli-host-connect
version: 1
firstrun: false
related_skills:
  - hypercli-agents
  - hypercli-host
  - hypercli-host-exec
description: >
  Forward one owner-approved TCP port from the owner's computer into a hosted
  agent. Use for a local dev server, preview, or service behind a host proxy
  forward; browser internet egress through WARP is a separate operation.
commands: []
---

# Forward a host port to the agent

Identify the owner's host handle, the receiving agent, and the port on which
the owner's service already listens. For example, to read a preview served on
the owner's loopback port `5173`:

1. **Get the exact offer.** If the owner already shared that port with this
   agent, use the existing offer. Otherwise follow `hypercli-host` and call
   `host_request` for `{"kind":"connect","port":5173}`; Hyper-ACP publishes the
   request card automatically. Wait for approval. Alternatively the owner can run
   `hyper-proxy workstation <agent-id> connect 5173` on the service
   machine and keep it running. Use only one publisher for the share.
2. **Bind inside the agent.** Call the local `hypercli-agents` MCP tool
   `host_connect` with `{"host":"workstation","port":5173}`, substituting the
   actual handle. For interactive approval, use the same MCP server that
   handled `host_request`: the requesting SDK instance holds the grant.
   For a manual publication only, you can also run
   `hyper-proxy connect workstation 5173` in the hosted runtime and keep
   that process running. Use the returned loopback
   address; the local port need not be `5173`.
3. **Verify the destination.** From that same agent, request a known page or
   health route using the service's protocol and the returned address. Report
   the response you observed. A bound listener alone does not establish that
   the preview loaded. If the owner revokes the share or the publisher exits,
   stop using the address.

If approval is declined or the forward cannot bind, report which step failed.
Do not open a public port, change browser proxy settings, or substitute a
different host or service. For a one-shot command use `hypercli-host-exec`.

## Browser and Chrome debugging endpoints

An ordinary port forward is not browser-share approval and never registers browser
tools. Ports such as `9222` or `9223` are neither identity nor consent. Do not
substitute a hand-written Node/CDP client for an explicitly available browser
MCP integration.

Current Chrome's user-enabled, normal-profile automation intentionally rejects
`/json/*`, including `/json/version`, with an empty 404. That is expected approval
mode behavior, not evidence that Chrome or the relay is broken. Do not restart
Chrome, add remote-debugging flags, use a disposable profile, or request an exec
merely to diagnose that expected 404. A compatible integration connects through
the approved forward's direct `/devtools/browser` WebSocket while preserving the
upgrade and path; Chrome's per-connection approval still applies. If no such
browser integration is available, report **relay ready; browser MCP unavailable**
and stop instead of running manual probes.

A dedicated browser with ordinary CDP discovery can use a known health route when
its configured protocol supports it. Report only the observed result and never
infer one Chrome mode from another.
