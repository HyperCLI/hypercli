#!/usr/bin/env bash
set -euo pipefail

# ACP default: background the gateway in-pod and run hyper-acp (spawning
# `openclaw acp`) in front. `gateway ...` selects the deprecated native
# gateway mode; any other argument is exec'd directly.
LAUNCH_MODE=acp
case "${1:-}" in
  ""|hyper-acp|/usr/local/bin/hyper-acp|/opt/hypercli/bin/hyper-acp|acp)
    if [[ $# -gt 0 ]]; then shift; fi
    ;;
  gateway)
    LAUNCH_MODE=gateway
    shift
    ;;
  *)
    LAUNCH_MODE=command
    ;;
esac

# stdio ACP reserves fd 1 for JSON-RPC frames; boot chatter goes to stderr
# and fd 1 is restored right before hyper-acp starts.
[[ "${LAUNCH_MODE}" == "acp" ]] && exec 3>&1 1>&2

. /opt/hypercli/lib/desktop.sh

USER_HOME="${HOME:-/home/node}"
export OPENCLAW_STATE_DIR="${OPENCLAW_STATE_DIR:-${USER_HOME}/.openclaw}"
export OPENCLAW_CONFIG_PATH="${OPENCLAW_CONFIG_PATH:-${OPENCLAW_STATE_DIR}/openclaw.json}"
# The resident workspaces-sync mirror is retired; a caller-supplied
# HYPER_WORKSPACES_DIR override still passes through verbatim.
if [[ -n "${HYPER_WORKSPACES_DIR:-}" ]]; then
  export HYPER_WORKSPACES_DIR
fi

runtime_config=$(python3 /opt/hypercli/lib/runtime-config.py)
eval "${runtime_config}"
unset runtime_config

/opt/hypercli-openclaw/init.sh
CONFIG_PATH="${OPENCLAW_CONFIG_PATH}" node /opt/hypercli-openclaw/config.ts

BUILD_INFO_PATH="${OPENCLAW_BUILD_INFO_PATH:-/app/dist/build-info.json}"
RUNTIME_CHECKPOINT="${OPENCLAW_STATE_DIR}/.hypercli-runtime-checkpoint.json"
if [[ ! -r "${BUILD_INFO_PATH}" ]] || ! cmp -s "${BUILD_INFO_PATH}" "${RUNTIME_CHECKPOINT}"; then
  echo "[openclaw] repairing OpenClaw state for this runtime build"
  openclaw doctor --fix --non-interactive --yes --no-workspace-suggestions
  if [[ -r "${BUILD_INFO_PATH}" ]]; then
    cp "${BUILD_INFO_PATH}" "${RUNTIME_CHECKPOINT}" 2>/dev/null || true
  fi
else
  echo "[openclaw] state already repaired for this runtime build; skipping doctor"
fi

if hyper_desktop_enabled; then
  hyper_start_desktop
fi

if [[ "${LAUNCH_MODE}" == "gateway" ]]; then
  if [[ $# -eq 0 ]]; then
    set -- run
  fi
  if [[ "${1}" == "run" ]]; then
    run_args=("${@:2}")
    echo "[openclaw] starting gateway on ${OPENCLAW_GATEWAY_BIND:-loopback}:${OPENCLAW_PORT:-18789}"
    exec openclaw gateway run --port "${OPENCLAW_PORT:-18789}" --bind "${OPENCLAW_GATEWAY_BIND:-loopback}" "${run_args[@]}"
  fi
  exec openclaw gateway "$@"
fi

if [[ "${LAUNCH_MODE}" == "command" ]]; then
  exec "$@"
fi

# ACP mode: background the gateway (pod-internal hop), wait for it to accept
# loopback connections, then run hyper-acp in front (`openclaw acp` is baked
# in via HYPER_ACP_AGENT_* image ENVs). First process to exit ends the pod.
GATEWAY_PORT="${OPENCLAW_PORT:-18789}"
GATEWAY_BIND="${OPENCLAW_GATEWAY_BIND:-loopback}"
# URL is env-pinned to loopback: the bridge only ever dials the pod-internal gateway.
export OPENCLAW_GATEWAY_URL="${OPENCLAW_GATEWAY_URL:-ws://127.0.0.1:${GATEWAY_PORT}}"

# Hosted sessions require the backend ACP bridge rather than stdio fallback.
# Preserve the launcher's explicit callback; otherwise use the configured
# Agents base, falling back to the product base only when Agents is omitted.
if [[ -z "${HYPER_ACP_WS_URL:-}" ]]; then
  HYPER_ACP_WS_URL=$(python3 /opt/hypercli/lib/runtime-config.py --acp-ws-url)
  export HYPER_ACP_WS_URL
fi

openclaw gateway run --port "${GATEWAY_PORT}" --bind "${GATEWAY_BIND}" >&2 &
gateway_pid=$!

acp_pid=""
shutdown() { [[ -z "${acp_pid}" ]] || kill "${acp_pid}" 2>/dev/null || true; kill "${gateway_pid}" 2>/dev/null || true; }
trap shutdown TERM INT

deadline=$(( SECONDS + ${OPENCLAW_ACP_GATEWAY_READY_TIMEOUT_SECONDS:-180} ))
while (( SECONDS < deadline )); do
  if ! kill -0 "${gateway_pid}" 2>/dev/null; then
    echo "[openclaw] gateway exited during ACP startup" >&2
    kill "${gateway_pid}" 2>/dev/null || true
    wait 2>/dev/null || true
    exit 1
  fi
  if (exec 9<>"/dev/tcp/127.0.0.1/${GATEWAY_PORT}") 2>/dev/null; then
    exec 1>&3 3>&-
    # background children of non-interactive shells would get /dev/null stdin
    hyper-acp "$@" <&0 &
    acp_pid=$!
    status=0
    wait -n "${acp_pid}" "${gateway_pid}" || status=$?
    kill "${acp_pid}" "${gateway_pid}" 2>/dev/null || true
    wait 2>/dev/null || true
    exit "${status}"
  fi
  sleep 1
done
echo "[openclaw] gateway readiness timed out after ${OPENCLAW_ACP_GATEWAY_READY_TIMEOUT_SECONDS:-180}s" >&2
kill "${gateway_pid}" 2>/dev/null || true
wait 2>/dev/null || true
exit 1
