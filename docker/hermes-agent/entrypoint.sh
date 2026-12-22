#!/usr/bin/env bash
set -euo pipefail

. /opt/hypercli/lib/desktop.sh

export HOME="${HOME:-/home/hermes}"
export HERMES_HOME="${HERMES_HOME:-${HOME}/.hermes}"
# The resident workspaces-sync mirror is retired; a caller-supplied
# HYPER_WORKSPACES_DIR override still passes through verbatim (never a
# shared/ default).
if [[ -n "${HYPER_WORKSPACES_DIR:-}" ]]; then
  export HYPER_WORKSPACES_DIR
fi
export CONFIG_PATH="${HERMES_HOME}/config.yaml"
export CONFIG_TEMPLATE="${HERMES_CONFIG_TEMPLATE:-/opt/hypercli-hermes/config.yaml}"
export MEM0_CONFIG_PATH="${HERMES_HOME}/mem0.json"
export MEM0_CONFIG_TEMPLATE="${MEM0_CONFIG_TEMPLATE:-/opt/hypercli-hermes/mem0.json}"
export HERMES_SKILLS_DIR="${HERMES_SKILLS_DIR:-${HERMES_HOME}/skills}"
export HERMES_PLATFORM_MANAGED_DIR="/run/hypercli-hermes-managed"
export HERMES_MANAGED_DIR="${HERMES_MANAGED_DIR:-${HERMES_PLATFORM_MANAGED_DIR}}"

runtime_config=$(python3 /opt/hypercli/lib/runtime-config.py)
eval "${runtime_config}"
unset runtime_config

if [[ -n "${HYPER_RUNTIME_API_KEY:-}" && -z "${OPENAI_API_KEY:-}" ]]; then
  export OPENAI_API_KEY="${HYPER_RUNTIME_API_KEY}"
fi

# Hosted sessions require the backend ACP bridge rather than stdio fallback.
# Preserve the launcher's explicit callback; otherwise use the configured
# Agents base, falling back to the product base only when Agents is omitted.
if [[ -z "${HYPER_ACP_WS_URL:-}" ]]; then
  HYPER_ACP_WS_URL=$(python3 /opt/hypercli/lib/runtime-config.py --acp-ws-url)
  export HYPER_ACP_WS_URL
fi

mkdir -p "${HERMES_MANAGED_DIR}"
/opt/hypercli-hermes/init.sh
python3 /opt/hypercli-hermes/config.py "${HERMES_MANAGED_DIR}"
if hyper_desktop_enabled; then
  hyper_start_desktop
fi
exec /opt/hermes/docker/entrypoint-dispatch.sh "$@"
