---
name: hyper-proxy-host-exec
version: 1
firstrun: false
related_skills:
  - hypercli-agents
  - hyper-proxy-port-forward
  - hyper-proxy-browser-use
description: >
  Publish or consume one exact host command or port for a selected hosted agent
  with `hyper-proxy`. Browser internet egress through the in-cluster WARP
  SOCKS alias `hyper-proxy:8080` is a separate operation, never host access.
commands: []
---

# HyperCLI Host Access

Load `hypercli` for routing. Use `hyper-proxy ls` to check availability. Confirm the host handle, agent UUID
and exact operation with the owner. If there is no matching manual publication,
ask the owner to publish it. Stop if they decline or withdraw access. Local MCP
cannot request a grant. A retained card or request ID conveys no authority.

On the owner's machine, publish literal arguments, for example:

```bash
hyper-proxy <host> <agent-id> exec --cwd /path/to/checkout -- git rev-parse HEAD
```

Keep the publisher running. In the selected agent run `hyper-proxy exec <exposure-id> --json`
once. Decode `stdoutBase64` and `stderrBase64` separately and report `exitCode`.
Use `--stdin` only for an explicitly piped publication. A lost receipt leaves the
outcome unknown. Never retry automatically; a second run requires a fresh publication.

The owner runs `hyper-proxy <host> <agent-id> connect <port>` for an existing
service. In the agent, keep `hyper-proxy connect <host> <port>` in the foreground
and use its printed loopback address. Check the intended service through that
address. A bound listener alone does not establish service readiness. Stop the
forward when done. Do not expose the listener on a public interface.

See `hyper-proxy-browser-use` for browser consent and debugging endpoints.
