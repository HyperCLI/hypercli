---
name: hyper-proxy-port-forward
version: 1
firstrun: false
related_skills:
  - hyper-proxy-host-exec
  - hyper-proxy-browser-use
  - hypercli-agents
description: >
  Forward one owner-published TCP port to the selected agent
  with `hyper-proxy`. Browser internet egress through the in-cluster WARP
  SOCKS alias `hyper-proxy:8080` is a separate operation, never host access.
commands: []
---

# Forward a host port to the agent

Load `hypercli` for routing. Use `hyper-proxy ls` to check availability. Confirm the host handle, agent UUID
and exact operation with the owner. If there is no matching manual publication,
ask the owner to publish it. Stop if they decline or withdraw access. Local MCP
cannot request a grant. A retained card or request ID conveys no authority.

The owner runs `hyper-proxy <host> <agent-id> connect <port>` for an existing
service. In the agent, keep `hyper-proxy connect <host> <port>` in the foreground
and use its printed loopback address. Check the intended service through that
address. A bound listener alone does not establish service readiness. Stop the
forward when done. Do not expose the listener on a public interface.

See `hyper-proxy-browser-use` for browser consent and debugging endpoints.
