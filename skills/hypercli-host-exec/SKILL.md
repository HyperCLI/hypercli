---
name: hypercli-host-exec
version: 1
firstrun: false
related_skills:
  - hypercli-agents
  - hypercli-host
  - hypercli-host-connect
description: >
  Run one exact owner-approved command on the owner's machine from a hosted
  agent and report the observed exit code and output. Use for a host-side
  result such as the checked-out Git revision, rather than a persistent shell.
commands:
  - hyper host publish <host> <agent-id> exec [--stdin] [--cwd DIR] [--timeout SECONDS] -- PROGRAM [ARG...]
  - hyper --json host exec <exposure-id>
---

# Execute one published host command

For “which revision is my local checkout on?”, the command must run in the
owner's checkout, not the agent's workspace.

1. **Identify the operation.** Use `hypercli-host` for device selection.
   Agree on literal argv, the owner's working
   directory, timeout and whether stdin is needed. If no matching offer exists,
   use the request card and `host_request` flow in `hypercli-host` with those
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

For an ongoing connection to a host service, use `hypercli-host-connect`.
A one-shot exec is bounded by its timeout; it is not a service supervisor.
If a browser needs to remain open, prefer the owner starting a dedicated
profile. If the owner requests a launch via exec, first confirm the OS,
executable, and dedicated profile path. A launch receipt neither approves a
port forward nor proves that the browser is listening. Request connect
separately and check the service through the returned address.
