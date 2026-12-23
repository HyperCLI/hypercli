# Coding Image Maintainer Guide

This directory builds hosted coding-agent images. Read `README.md` before
changing the provider contract, image entrypoints, runtime commands, or
workspace initialization.

These public recipes consume the private mono's agent-base image. Hyper-ACP
and Hyper-Runner source stays in the private mono's `acp/` tree; only compiled
binaries are distributed in carrier/runtime images. Never copy that source into
this repository or its build contexts.

## Sources Of Truth

- `README.md` is the human architecture and lifecycle reference for these
  images.
- Forward user and Buzz turns as ordinary ACP content, preserving their order.
  Keep routing and attribution out of message text. Images seed no instruction files.
- Agents read current platform skills through product MCP `hyper_skills`.
  The CLI fetches skills through the authenticated API.
- Read current bootstrap context through product MCP (`hyper_persona`,
  `hyper_user`, `hyper_soul`) or CLI (`hyper persona`, `hyper user`,
  `hyper soul`), where SOUL is the user's optional override and a selected
  persona adds guidance. The local `hypercli-agents` MCP server
  (`hyper_persona_resolve`, `hyper_user`, `hyper_soul`) and
  `hyper persona resolve` return the combined view and honor enabled debug
  overrides.
- The private mono's `acp/hyper-acp` owns hosted ACP startup. Plain ACP launches run
  `hyper-acp` with `HYPER_ACP_AGENT_COMMAND` and `HYPER_ACP_AGENT_ARGS`.
  Buzz/Nostr launches run `hyper-acp` with Buzz credentials, which links the copied
  `acp/hyper-acp/plugins/buzz` implementation for relay behavior, ordinary ACP
  turns and local reply signing/publication. The Buzz plugin
  manifest pins the unmodified upstream Buzz crates it consumes.
- The HyperCLI provider owns translation from Buzz's portable launch request to
  the HyperCLI deployments API.
- HyperClaw/Lagoon owns remote scheduling and container lifecycle.

Do not duplicate these contracts in another Markdown file. Update `README.md`
and the executable tests together when the contract changes.

## Change Rules

- Track upstream Buzz behavior and keep the hosted delta in
  the private mono's `acp/hyper-acp/plugins/buzz` minimal. Advance its documented
  upstream pin only after reviewing the complete upstream `buzz-acp` diff and
  running its tests.
- Never invent a Desktop provider operation. Protocol v1 supports only `info`
  and `deploy`.
- Preserve the resolved `launch` block. Do not reconstruct access,
  runtime, or policy from unrelated display fields.
- Keep runtime commands and prompt transports explicit in the runtime matrix.
- Keep provider-owned identity, relay, authorization, reply, mention, and
  workspace variables non-overridable by user environment.
- Keep Buzz provider deployments `restart: false`; normal
  `hyper-acp` with Buzz credentials exit must remain terminal for the pod.
- Do not convert ACP activity or thinking output into a final Buzz message.
- Do not replace user-managed files or links under `/home/node`.
- Do not put secrets, raw provider requests, auth tags, private keys, or
  terminal transcripts in logs, fixtures, or documentation.

## Required Verification

At minimum, run the image contract test for every touched runtime. Changes to
provider or lifecycle behavior also require the sanitized provider-wire and
deployment contract tests in the parent repositories. The checks must cover:

1. Exact command, arguments, MCP command, environment, and prompt transport.
2. No instruction-file seeding, with user-managed native instruction files preserved.
3. Ordinary ACP turns without host-injected system instructions or private fields.
4. Completed replies signed locally without automatic turn resubmission.
5. Independent text-mention matching and author authorization.
6. Persistent user-managed workspace files across initialization.
