---
name: hyper-proxy-browser-use
version: 1
firstrun: false
related_skills:
  - hyper-proxy-host-exec
  - hyper-proxy-port-forward
description: >
  Forward a Chrome debugging endpoint with explicit browser consent
  with `hyper-proxy`. Browser internet egress through the in-cluster WARP
  SOCKS alias `hyper-proxy:8080` is a separate operation, never host access.
commands: []
---

# Forward a browser debugging endpoint to the agent

Load `hypercli` for routing. Use `hyper-proxy ls` to check availability. Confirm the host handle, agent UUID
and exact operation with the owner. If there is no matching manual publication,
ask the owner to publish it. Stop if they decline or withdraw access. Local MCP
cannot request a grant. A retained card or request ID conveys no authority.

The owner runs `hyper-proxy <host> <agent-id> connect <port>` for an existing
service. In the agent, keep `hyper-proxy connect <host> <port>` in the foreground
and use its printed loopback address. Check the intended service through that
address. A bound listener alone does not establish service readiness. Stop the
forward when done. Do not expose the listener on a public interface.

Confirm separate permission for browser access before connecting a compatible integration.

## Browser-share boundaries

An ordinary port forward is not browser-share approval and never registers browser
tools. Ports such as `9222` or `9223` are neither identity nor consent. Do not
substitute a hand-written Node/CDP client for an explicitly available browser
MCP integration.

Current Chrome's user-enabled, normal-profile automation intentionally rejects
`/json/*`, including `/json/version`, with an empty 404. That is expected approval
mode behavior, not evidence that Chrome or the relay is broken. Do not restart
Chrome, add remote-debugging flags, use a disposable profile, or request an exec
merely to diagnose that expected 404. An authorized browser integration must
support the direct `/devtools/browser` WebSocket in approval mode. If no
compatible browser integration is available, report **relay ready; browser MCP unavailable**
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
