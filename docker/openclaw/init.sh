#!/usr/bin/env bash
set -euo pipefail

USER_HOME="${HOME:-/home/node}"
STATE_DIR="${OPENCLAW_STATE_DIR:-${USER_HOME}/.openclaw}"
CONFIG_TEMPLATE="${OPENCLAW_CONFIG_TEMPLATE:-/opt/hypercli-openclaw/openclaw.json}"
CONFIG_PATH="${OPENCLAW_CONFIG_PATH:-${STATE_DIR}/openclaw.json}"
WORKSPACE_DIR="${STATE_DIR}/workspace"
SESSIONS_DIR="${STATE_DIR}/agents/default/sessions"
OPENCLAW_SKILLS_DIR="${OPENCLAW_SKILLS_DIR:-${STATE_DIR}/skills}"

# Restores can broaden store modes even on a doctor checkpoint hit. OpenClaw
# owns creation and validation; tighten only existing objects by descriptor.
python3 -I - "${STATE_DIR}" <<'PY'
import os
from pathlib import Path
import stat
import sys

parts = Path(sys.argv[1]).parts
# Leave ordinary startup alone without either store. Missing/../ paths can
# resolve differently after mkdir -p, so always walk those below.
for name in ("client", "control"):
    try:
        os.lstat(os.path.join(sys.argv[1], name))
        break
    except FileNotFoundError:
        continue
else:
    if ".." not in parts or os.path.isdir(sys.argv[1]):
        sys.exit(0)

# Path.parts strips trailing slashes and '.' that would bypass O_NOFOLLOW.
state = None
for index, part in enumerate(parts):
    try:
        child = os.open(part, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=state)
    except FileNotFoundError:
        if ".." in parts[index:]:
            sys.exit("[openclaw] ambiguous missing state directory")
        sys.exit(0)
    if state is not None:
        os.close(state)
    state = child

flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK

def private(parent, name, mode=None, *, directory=False, tighten_on=stat.S_IRWXO):
    try:
        fd = os.open(name, flags | (os.O_DIRECTORY if directory else 0), dir_fd=parent)
    except FileNotFoundError:
        return None
    info = os.fstat(fd)
    if info.st_uid != os.getuid() or info.st_mode & stat.S_IWOTH or (
        not directory and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1)
    ):
        kind = "client credential" if name in ("client", "credentials.sqlite") else "runtime pin"
        sys.exit(f"[openclaw] refusing unsafe {kind} path: {name}")
    if mode is not None and info.st_mode & tighten_on:
        os.fchmod(fd, info.st_mode & mode)
    return fd

# OpenClaw handles group-only fsGroup drift for client credentials.
client = private(state, "client", 0o700, directory=True)
if client is not None:
    private(client, "credentials.sqlite", 0o600)

# The runtime pin store rejects any group or other access before migration.
control = private(state, "control", directory=True)
if control is not None:
    private(control, "services.sqlite", 0o700, tighten_on=stat.S_IRWXG | stat.S_IRWXO)
PY

mkdir -p "${WORKSPACE_DIR}" "${SESSIONS_DIR}" "${OPENCLAW_SKILLS_DIR}"
# A caller may still point the Workspaces directory elsewhere; only that
# caller-supplied directory is created (never a shared/ default).
if [[ -n "${HYPER_WORKSPACES_DIR:-}" ]]; then
  mkdir -p "${HYPER_WORKSPACES_DIR}"
fi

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
