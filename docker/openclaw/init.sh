#!/usr/bin/env bash
set -euo pipefail

USER_HOME="${HOME:-/home/node}"
STATE_DIR="${OPENCLAW_STATE_DIR:-${USER_HOME}/.openclaw}"
CONFIG_TEMPLATE="${OPENCLAW_CONFIG_TEMPLATE:-/opt/hypercli-openclaw/openclaw.json}"
CONFIG_PATH="${OPENCLAW_CONFIG_PATH:-${STATE_DIR}/openclaw.json}"
WORKSPACE_DIR="${STATE_DIR}/workspace"
SESSIONS_DIR="${STATE_DIR}/agents/default/sessions"
HYPER_WORKSPACES_DIR="${HYPER_WORKSPACES_DIR:-${USER_HOME}/shared}"
OPENCLAW_SKILLS_DIR="${OPENCLAW_SKILLS_DIR:-${STATE_DIR}/skills}"

mkdir -p "${WORKSPACE_DIR}" "${SESSIONS_DIR}" "${HYPER_WORKSPACES_DIR}" "${OPENCLAW_SKILLS_DIR}"

# Doctor 2026.12.8 refuses to run its state-migration steps when $HOME is
# writable by group or others, and the platform's agent pods deliver exactly
# that: the workspace root is the PVC kubelet provisions with fsGroup bits
# (group-write + setgid). Apply doctor's own printed guidance before any boot
# phase can trip on it; a failure to fix is loud -- doctor will fail with its
# explicit error rather than letting the pod die mid-boot unsupervised.
chmod go-w "${USER_HOME}"

if [[ ! -f "${CONFIG_PATH}" ]]; then
  cp "${CONFIG_TEMPLATE}" "${CONFIG_PATH}"
fi

chmod 700 "${STATE_DIR}" 2>/dev/null || true
chmod 600 "${CONFIG_PATH}" 2>/dev/null || true
