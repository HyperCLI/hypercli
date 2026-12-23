---
name: hyper-proxy-browser-use
version: 1
firstrun: false
tools:
  - host_connect
related_skills:
  - hyper-proxy-host-exec
  - hyper-proxy-port-forward
description: >
  Reach the owner's Chrome DevTools Protocol (CDP) debugging endpoint, such as
  port `9222`, through an owner-approved host port forward and connect a
  browser integration to it. Use `host_connect` for interactive approval and
  `hyper-proxy connect` for manual publications. Acting in an existing browser tab over CDP is a
  separate workflow, not this skill. Browser internet egress through the
  in-cluster WARP SOCKS alias `hyper-proxy:8080` is a separate operation,
  never host access. The forward's approval flow and card contract belong to
  `hyper-proxy-host-exec`; an ordinary service forward belongs to
  `hyper-proxy-port-forward`.
commands: []
---

# Forward a browser debugging endpoint to the agent

Load `hypercli` for routing. This skill owns the browser lane of the
host-access family: forwarding the owner's Chrome debugging endpoint into the
agent and connecting a browser integration to it. For the owner approval
flow, device discovery, the `host_request` card contract, and owner controls,
load `hyper-proxy-host-exec`; it owns the family's doctrine. For an ordinary
service forward, load `hyper-proxy-port-forward`. Acting in an existing
browser tab over CDP is a separate workflow and stays outside this skill.

## Forward the debugging endpoint

1. **Get the approved forward.** Follow `hyper-proxy-host-exec` for the owner
   approval flow and `host_request`, or have the owner publish the debugging
   port with `hyper-proxy`. Browser-share approval is its own owner
   decision; request the debugging endpoint explicitly.
2. **Bind inside the agent.** Call the local `hypercli-agents` MCP tool
   `host_connect`. For interactive approval, use the same MCP server that
   handled `host_request`: the requesting SDK instance holds the grant.
   For a manual publication only, you can also run
   `hyper-proxy connect <host> <port>` in the hosted runtime and keep that
   process running. Use the returned loopback address.
3. **Connect the integration.** A compatible integration connects through
   the approved forward's direct `/devtools/browser` WebSocket while
   preserving the upgrade and path; Chrome's per-connection approval still
   applies.

## Browser-share boundaries

An ordinary port forward is not browser-share approval and never registers browser
tools. Ports such as `9222` or `9223` are neither identity nor consent. Do not
substitute a hand-written Node/CDP client for an explicitly available browser
MCP integration.

Current Chrome's user-enabled, normal-profile automation intentionally rejects
`/json/*`, including `/json/version`, with an empty 404. That is expected approval
mode behavior, not evidence that Chrome or the relay is broken. Do not restart
Chrome, add remote-debugging flags, use a disposable profile, or request an exec
merely to diagnose that expected 404. If no compatible
browser integration is available, report **relay ready; browser MCP unavailable**
and stop instead of running manual probes.

A dedicated browser with ordinary CDP discovery can use a known health route when
its configured protocol supports it. Report only the observed result and never
infer one Chrome mode from another.

## Failures

- State confusion: a ready forward is not browser MCP authority and a bound
  address is not proof that Chrome answered. Report **relay ready; browser
  MCP unavailable** when no compatible integration exists, instead of
  running manual probes.
- Scope violation: ports such as `9222` or `9223` are neither identity nor
  consent; an ordinary port forward is not browser-share approval. Do not
  restart Chrome, add remote-debugging flags, or use a disposable profile to
  route around approval mode.
- Version drift: when the installed `hyper-proxy --help` contradicts this
  skill, follow the help, act, and report the drift.
