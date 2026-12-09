#!/usr/bin/env bash
# Live tests against the dev backend, one serialized job per subcommand.
# Usage: live.sh <group> <sub>
#
# Required env (set by the workflow):
#   HYPER_API_KEY   — CI key (hypercli-ci-v2, scope *:*)
#   HYPER_API_BASE=https://api.dev.hypercli.com — product API. Mandatory:
#   --dev only retargets the AGENTS API; jobs/flow/files/voice read apiUrl
#   from HYPER_API_BASE and would silently hit prod (401) without it.
#
# Conventions:
#   --dev trails subcommand args (hyper --dev agents ls is rejected).
#   For agents exec / jobs create / jobs exec, --dev must come BEFORE `--`
#   (everything after -- is folded into the command string).
#   Exit codes: 0 ok, 1 CliError (mapped API error), 2 UsageError.
#   Errors print "error: <msg>" on stderr; info ("total N") always stderr.
#   Persistent refs: hypercli-ci-*; hypercli-ci-does-not-exist never resolves.
set -euo pipefail

GROUP="${1:?usage: live.sh <group> <sub>}"
SUB="${2:?usage: live.sh <group> <sub>}"

export HYPER_API_KEY="${HYPER_API_KEY:?HYPER_API_KEY is required}"
export HYPER_API_BASE="${HYPER_API_BASE:-https://api.dev.hypercli.com}"

NOID="hypercli-ci-does-not-exist"
CLI=(node dist/index.js)

cd "${CLI_WORKDIR:-/opt/cli}"

step() { echo "==> $*"; }

# assert_fail <want-rc> <grep -F pattern> -- <argv...>
# Runs the CLI (append --dev before any `--`). Non-zero rc is the success
# case; rc 0 fails the test.
assert_fail() {
  local want="$1" pat="$2" out rc=0; shift 2
  [ "$1" = "--" ] && shift
  local args=("$@")
  local dev_args=() token placed=0
  for token in "${args[@]}"; do
    if [ "$placed" = 0 ] && [ "$token" = "--" ]; then
      dev_args+=("--dev")
      placed=1
    fi
    dev_args+=("$token")
  done
  [ "$placed" = 1 ] || dev_args+=("--dev")
  # Voice selects its environment through HYPER_API_BASE, not retired flags.
  if [[ "${GROUP}" == "voice" ]]; then dev_args=("${args[@]}"); fi
  out="$("${CLI[@]}" "${dev_args[@]}" 2>&1)" || rc=$?
  [ "${rc}" -eq "${want}" ] || { echo "want exit ${want}, got ${rc}: ${out}"; exit 1; }
  grep -qF -- "${pat}" <<<"${out}" || { echo "missing '${pat}': ${out}"; exit 1; }
  echo "expected failure ok (${dev_args[*]}): ${pat}"
}

# retry_404 <argv...> — bounded retry for the transient read-after-write 404
# window right after a create/restore transition: a get agent within ~a
# minute of the transition can 404 on replica lag or a backend restart.
# 5 attempts, 3s/6s/12s/24s backoff; a 404 past the window and any other
# failure stay hard.
retry_404() {
  local delay=3 out rc=0 n
  for n in 1 2 3 4 5; do
    rc=0
    out="$("$@" 2>&1)" || rc=$?
    [ -z "${out}" ] || printf '%s\n' "${out}"
    [ "${rc}" -eq 0 ] && return 0
    grep -qF 'HTTP 404' <<<"${out}" || return "${rc}"
    [ "${n}" -lt 5 ] || return "${rc}"
    echo "transient HTTP 404 (attempt ${n}/5); retry in ${delay}s" >&2
    sleep "${delay}"
    delay=$((delay * 2))
  done
}

# wait_running <id> <timeout> [retry-timeout] — agents wait RUNNING,
# recovering once from an agent that entered STOPPED mid-wait (pod
# self-stop, or a start that raced the replica window) via an explicit
# start + one fresh wait at the retry timeout (default 180s, matching the
# original inline recovery). A second miss is a hard failure.
wait_running() {
  local id="$1" timeout="$2" retry_timeout="${3:-180}"
  if "${CLI[@]}" agents wait "${id}" --state RUNNING --timeout "${timeout}" --interval 5 --dev; then
    return 0
  fi
  echo "wait RUNNING missed for ${id}; one explicit start retry" >&2
  retry_404 "${CLI[@]}" agents start "${id}" --dev
  "${CLI[@]}" agents wait "${id}" --state RUNNING --timeout "${retry_timeout}" --interval 5 --dev
}

case "${GROUP}/${SUB}" in
  me/me)
    step "me (three authorities: identity, capabilities, agents)"
    "${CLI[@]}" me --dev | tee /tmp/me-table.txt
    grep -q '^Identity$' /tmp/me-table.txt
    grep -q '^Capabilities$' /tmp/me-table.txt
    grep -q '^Agents$' /tmp/me-table.txt
    "${CLI[@]}" me --dev --json > /tmp/me.json
    node -e '
      const j = JSON.parse(require("fs").readFileSync("/tmp/me.json", "utf8"));
      if (!j.identity || !j.identity.userId) throw new Error("identity.userId missing");
      if (typeof j.identity.email !== "string" || !j.identity.email.includes("@")) throw new Error("identity.email missing");
      if (j.identity.authType !== "api_key") throw new Error("identity.authType unexpected: " + j.identity.authType);
      if (!Array.isArray(j.capabilities) || j.capabilities.length === 0) throw new Error("capabilities missing");
      if (!("agents" in j) && !("agents_error" in j)) throw new Error("agents authority missing");
      console.log("me json ok: email=" + j.identity.email +
        " effectivePlan=" + (j.agents ? j.agents.effectivePlanId : "unavailable"));
    '
    ;;

  configure/configure)
    step "configure (offline help + non-TTY negative path)"
    "${CLI[@]}" configure --help > /dev/null
    rc=0
    out="$("${CLI[@]}" configure --dev </dev/null 2>&1)" || rc=$?
    [ "${rc}" -eq 2 ] || { echo "configure: expected exit 2, got ${rc}" >&2; exit 1; }
    printf '%s' "${out}" | grep -q 'configure needs a TTY, or pass --api-key/--api-url'
    ;;

  skills/list|skills/ls)
    step "skills ${SUB} (authenticated live inventory)"
    "${CLI[@]}" skills "${SUB}" --dev | tee /tmp/skills-list.txt
    grep -q '^NAME' /tmp/skills-list.txt
    grep -q 'hypercli-agents' /tmp/skills-list.txt
    "${CLI[@]}" skills "${SUB}" --dev --json | node -e '
      const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
      if (!Array.isArray(j) || j.length === 0) throw new Error("skills list is empty");
      for (const s of j) {
        if (!s.name || !s.description || !Array.isArray(s.commands)) throw new Error("bad skill entry");
      }
      if (!j.some((s) => s.name === "hypercli")) throw new Error("hypercli skill missing");
      console.log("skills json ok:", j.length, "skills");
    '
    ;;

  skills/export)
    step "skills export (positional <dir>)"
    OUT="$(mktemp -d)"
    "${CLI[@]}" skills export "${OUT}" --dev
    count="$(find "${OUT}" -name SKILL.md | wc -l)"
    [ "${count}" -ge 1 ] || { echo "skills export wrote no SKILL.md files" >&2; exit 1; }
    grep -q '^name: hypercli$' "${OUT}/hypercli/SKILL.md"
    echo "exported ${count} skills to ${OUT}"
    ;;

  skills/install)
    step "skills install (help + read-only negative path only; real install mutates an agent)"
    "${CLI[@]}" skills install --help > /dev/null
    assert_fail 1 "no agent matches 'hypercli-ci-no-such-agent-zzz'" -- skills install hypercli-ci-no-such-agent-zzz
    ;;

  skills/get)
    step "skills get (live verified artifact fetch: exec bit, direct run; unknown artifact writes nothing)"
    # No --dev in this case: the CLI takes every endpoint from HYPER_API_BASE
    # (exported above) and exits 2 on --dev.
    SKILL_GET_ROOT="/tmp/hypercli-skills"
    SKILL_GET_DIR="${SKILL_GET_ROOT}/cdp-web-browsing"
    SKILL_GET_FILE="${SKILL_GET_DIR}/cdp_live.py"
    rm -rf -- "${SKILL_GET_ROOT}"
    OUT="$(mktemp -d)"
    "${CLI[@]}" skills get cdp-web-browsing cdp_live.py --json > "${OUT}/get.json"
    node -e '
      const crypto = require("node:crypto");
      const fs = require("node:fs");
      const record = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const file = process.argv[2], dir = process.argv[3], root = process.argv[4];
      if (record.skill !== "cdp-web-browsing" || record.artifact !== "cdp_live.py") throw new Error("unexpected record: " + JSON.stringify(record));
      if (record.path !== file) throw new Error(`wrong destination: ${record.path} (want ${file})`);
      if (!fs.existsSync(file)) throw new Error(`artifact was not written: ${file}`);
      const mode = (path) => fs.statSync(path).mode & 0o777;
      const oct = (n) => n.toString(8);
      // A `#!` body is written executable so the skill can run it by path.
      if (!(mode(file) & 0o100)) throw new Error(`artifact is not executable: mode ${oct(mode(file))}`);
      const body = fs.readFileSync(file);
      const sha = crypto.createHash("sha256").update(body).digest("hex");
      if (sha !== record.sha256) throw new Error(`sha256 mismatch: file ${sha}, reported ${record.sha256}`);
      if (body.length !== record.bytes) throw new Error(`size mismatch: file ${body.length}, reported ${record.bytes}`);
      // Staging root 0700, the directories below it 0755.
      if (mode(root) !== 0o700) throw new Error(`staging root mode ${oct(mode(root))}, want 700`);
      if (mode(dir) !== 0o755) throw new Error(`skill directory mode ${oct(mode(dir))}, want 755`);
      console.log(`skills get ok: ${file} mode ${oct(mode(file))}, ${body.length} bytes, sha256 ${sha.slice(0, 16)}…`);
    ' "${OUT}/get.json" "${SKILL_GET_FILE}" "${SKILL_GET_DIR}" "${SKILL_GET_ROOT}"
    # The skill runs the fetched helper by its path; so does this check. Its
    # shebang names the agent images' interpreter, which the CI image links to
    # its python3 (docker/cli/ci.Dockerfile).
    "${SKILL_GET_FILE}" help > /dev/null
    echo "direct run ok: ${SKILL_GET_FILE} help"
    rc=0
    out="$("${CLI[@]}" skills get cdp-web-browsing no-such-artifact 2>&1)" || rc=$?
    [ "${rc}" -eq 1 ] || { echo "skills get (unknown artifact): want exit 1, got ${rc}: ${out}"; exit 1; }
    grep -qF "unknown artifact 'no-such-artifact' for skill 'cdp-web-browsing'" <<<"${out}" \
      || { echo "missing the unknown-artifact error: ${out}"; exit 1; }
    [ "$(ls -A "${SKILL_GET_DIR}")" = "cdp_live.py" ] \
      || { echo "unknown artifact left files behind: $(ls -A "${SKILL_GET_DIR}")"; exit 1; }
    rm -rf -- "${OUT}"
    echo "expected failure ok (skills get cdp-web-browsing no-such-artifact): wrote nothing"
    ;;

  agents/ls|agents/list)
    step "agents ${SUB} (table, json, state filter, error mapping)"
    err="$("${CLI[@]}" agents "${SUB}" --dev 2>&1 >/dev/null)"
    grep -q '^total [0-9]' <<<"${err}" || { echo "ls: missing 'total N' on stderr"; exit 1; }
    jsonout="$("${CLI[@]}" agents "${SUB}" --json --dev 2>/dev/null)"
    grep -q '^\[' <<<"${jsonout}" || { echo "ls --json: stdout is not a JSON array"; exit 1; }
    grep -q '\]$' <<<"${jsonout}" || { echo "ls --json: unterminated JSON array"; exit 1; }
    "${CLI[@]}" agents "${SUB}" --state RUNNING --dev >/dev/null
    assert_fail 1 "HTTP 422" -- agents "${SUB}" --state running
    ;;

  agents/status)
    step "agents status (negative path)"
    assert_fail 1 "no agent matches '${NOID}'" -- agents status "${NOID}"
    assert_fail 1 "no agent matches '${NOID}'" -- agents status "${NOID}" --verbose
    assert_fail 2 "missing agent id" -- agents status
    ;;

  agents/wait)
    step "agents wait (negative path + flag validation)"
    assert_fail 1 "no agent matches '${NOID}'" -- agents wait "${NOID}" --state RUNNING --timeout 5 --interval 1
    assert_fail 2 "--timeout must be a positive number of seconds" -- agents wait "${NOID}" --timeout nope
    assert_fail 2 "missing agent id" -- agents wait
    ;;

  agents/logs)
    step "agents logs (negative path + -n validation)"
    assert_fail 1 "no agent matches '${NOID}'" -- agents logs "${NOID}" -n 10
    assert_fail 2 "--lines must be a non-negative integer" -- agents logs "${NOID}" -n nope
    ;;

  agents/exec)
    step "agents exec (negative path; --dev before --)"
    assert_fail 1 "no agent matches '${NOID}'" -- agents exec "${NOID}" -- echo hi
    assert_fail 2 "usage: hyper agents exec <id> [--] CMD [ARGS...]" -- agents exec "${NOID}"
    ;;

  agents/cp)
    step "agents cp (negative path; resolution before any local access)"
    assert_fail 1 "no agent matches '${NOID}'" -- agents cp "${NOID}:/tmp/x" ci-local-dst
    assert_fail 1 "no agent matches '${NOID}'" -- agents cp ci-local-src "${NOID}:/tmp/x"
    assert_fail 2 "exactly one side of cp must be remote" -- agents cp localA localB
    ;;

  agents/token)
    step "agents token (negative path only; on a real agent it mints a key)"
    assert_fail 1 "no agent matches '${NOID}'" -- agents token "${NOID}"
    assert_fail 2 "missing agent id" -- agents token
    ;;

  agents/models)
    step "agents models (no catalog invocation; openclaw-only per-agent)"
    assert_fail 2 "missing agent id" -- agents models
    assert_fail 1 "no agent matches '${NOID}'" -- agents models "${NOID}"
    ;;

  agents/create)
    step "agents create (dry-run payload + validation; real create lives in lifecycle)"
    out="$("${CLI[@]}" agents create hypercli-ci-dryrun --runtime opencode --dry-run --dev)"
    grep -qF '"name": "hypercli-ci-dryrun"' <<<"${out}"
    # All runtimes ride the single SDK createAgent entry; the legacy per-runtime
    # method spellings (createOpenCode et al) no longer exist in ts-sdk/ts-cli.
    grep -qF '"method": "createAgent"' <<<"${out}"
    assert_fail 2 "" -- agents create x --runtime bogus --dry-run
    assert_fail 2 "" -- agents create x --runtime openclaw --model m --dry-run
    ;;

  agents/activate)
    step "agents activate (no real grant code; deterministic 404)"
    assert_fail 1 "Grant code not found" -- agents activate CI-BOGUS-CODE-0000
    ;;

  agents/routines)
    step "agents routines (client-side validation; dev 404s the routines API)"
    "${CLI[@]}" agents routines list --help > /dev/null
    assert_fail 2 "" -- agents routines create --prompt poke
    assert_fail 2 "" -- agents routines create --cron "* * * * *" --run-at 2030-01-01T00:00:00Z --prompt p
    ;;

  agents/lifecycle)
    step "agents lifecycle (serialized, real mutation: create → start → chat → stop → archive → restore → start → chat → stop → delete)"
    # Unique-per-run name avoids the async hostname release 409 race; the
    # sweep cleans up hypercli-ci-lifecycle-* orphans from crashed runs.
    NAME="hypercli-ci-lifecycle-${LIFECYCLE_SUFFIX:?LIFECYCLE_SUFFIX is required}"
    PREFIX="hypercli-ci-lifecycle"
    "${CLI[@]}" agents ls --json --dev 2>/dev/null | node -e '
      const a = JSON.parse(require("fs").readFileSync(0, "utf8"));
      for (const x of a) {
        const n = x.name || x.display_name || "";
        if (n.startsWith(process.argv[1])) console.log(x.id, n);
      }
    ' "${PREFIX}" | while read -r OLD_ID OLD_NAME; do
      step "sweep leftover ${OLD_NAME} (${OLD_ID})"
      "${CLI[@]}" agents stop "${OLD_ID}" --yes --dev || true
      "${CLI[@]}" agents delete "${OLD_ID}" --yes --dev || true
    done

    # Create (real). The CI account's slot inventory is large-tier; a delete
    # moments earlier can lag slot release, so retry a few times with backoff
    # and keep stderr visible instead of piping it into /dev/null.
    ID=""
    CREATE_JSON=""
    for attempt in 1 2 3 4 5 6; do
      if CREATE_JSON="$("${CLI[@]}" agents create "${NAME}" --runtime opencode --size large --json --dev 2>>/tmp/create.err)"; then
        ID="$(printf '%s' "${CREATE_JSON}" | node -e \
          'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).id)')"
      fi
      [ -n "${ID}" ] && break
      echo "create attempt ${attempt} failed; stderr so far:" >&2
      cat /tmp/create.err >&2 || true
      # hostname release after delete is async; give the domains cache time
      sleep 15
    done
    [ -n "${ID}" ] || { echo "create returned no id after 6 attempts"; cat /tmp/create.err >&2; exit 1; }
    echo "created ${NAME} id=${ID}"

    wait_running "${ID}" 120

    step "chat 1/2"
    "${CLI[@]}" agents chat "${ID}" "Reply with exactly: CI_OK" --timeout 120 --dev

    step "stop → archive → restore"
    "${CLI[@]}" agents stop "${ID}" --yes --dev
    "${CLI[@]}" agents wait "${ID}" --state STOPPED --timeout 120 --interval 5 --dev
    "${CLI[@]}" agents archive "${ID}" --dev
    # Large-tier storage snapshot/finalize is slow (observed ~73s); wait for
    # the acknowledged archive before restore, which 409s on a pending one.
    "${CLI[@]}" agents wait "${ID}" --state ARCHIVED --timeout 240 --interval 5 --dev
    retry_404 "${CLI[@]}" agents restore "${ID}" --dev
    # Restore is async too: storage must finish re-materializing (back to
    # STOPPED) before start, which 409s on a still-restoring agent. The wait
    # polls get agent, so it rides the same post-transition 404 window.
    retry_404 "${CLI[@]}" agents wait "${ID}" --state STOPPED --timeout 240 --interval 5 --dev

    step "start → chat 2/2"
    retry_404 "${CLI[@]}" agents start "${ID}" --dev
    wait_running "${ID}" 180
    "${CLI[@]}" agents chat "${ID}" "Reply with exactly: CI_OK" --timeout 120 --dev

    step "stop → delete"
    "${CLI[@]}" agents stop "${ID}" --yes --dev
    "${CLI[@]}" agents wait "${ID}" --state STOPPED --timeout 120 --interval 5 --dev || true
    "${CLI[@]}" agents delete "${ID}" --yes --dev
    echo "lifecycle ok: ${NAME} (${ID}) create → start → chat → stop → archive → restore → start → chat → stop → delete"
    ;;

  agents/e2e-routines)
    step "agents e2e-routines (real agent + chat session json + one-shot routine on dev)"
    # Semi-real e2e (mirrors agents/lifecycle conventions): unique-per-run
    # name, presweep of crashed-run orphans, best-effort cleanup trap.
    : "${LIFECYCLE_SUFFIX:?LIFECYCLE_SUFFIX is required}"
    PREFIX="hypercli-ci-routines"
    NAME="${PREFIX}-${LIFECYCLE_SUFFIX}"
    ID=""
    RID=""

    cleanup() {
      step "cleanup (best-effort)"
      [ -z "${RID}" ] || "${CLI[@]}" routines delete "${RID}" --yes --dev || true
      if [ -n "${ID}" ]; then
        "${CLI[@]}" agents stop "${ID}" --yes --dev || true
        "${CLI[@]}" agents delete "${ID}" --yes --dev || true
      fi
    }
    on_exit() {
      local rc=$?
      cleanup
      if [ "${rc}" -ne 0 ] \
        && { [ "${E2E_KEEP_ALIVE_ON_FAILURE:-}" = "1" ] || [ "${E2E_KEEP_ALIVE_ON_FAILURE:-}" = "true" ]; }; then
        trap - EXIT
        echo "E2E_KEEP_ALIVE_ON_FAILURE is set; leaving this container alive for debugging." >&2
        echo "Rerun inside the container: cd /opt/cli && /tests/live.sh agents e2e-routines" >&2
        tail -f /dev/null
      fi
      exit "${rc}"
    }
    trap on_exit EXIT

    # Presweep orphans from crashed runs.
    "${CLI[@]}" agents ls --json --dev 2>/dev/null | node -e '
      const a = JSON.parse(require("fs").readFileSync(0, "utf8"));
      for (const x of a) {
        const n = x.name || x.display_name || "";
        if (n.startsWith(process.argv[1])) console.log(x.id, n);
      }
    ' "${PREFIX}" | while read -r OLD_ID OLD_NAME; do
      step "sweep leftover ${OLD_NAME} (${OLD_ID})"
      "${CLI[@]}" agents stop "${OLD_ID}" --yes --dev || true
      "${CLI[@]}" agents delete "${OLD_ID}" --yes --dev || true
    done

    # Create (real). Same 6x/15s retry as agents/lifecycle: slot release after
    # a delete lags, and hostname release is async.
    CREATE_JSON=""
    for attempt in 1 2 3 4 5 6; do
      if CREATE_JSON="$("${CLI[@]}" agents create "${NAME}" --runtime opencode --size large --json --dev 2>>/tmp/create.err)"; then
        ID="$(printf '%s' "${CREATE_JSON}" | node -e \
          'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).id)')"
      fi
      [ -n "${ID}" ] && break
      echo "create attempt ${attempt} failed; stderr so far:" >&2
      cat /tmp/create.err >&2 || true
      sleep 15
    done
    [ -n "${ID}" ] || { echo "create returned no id after 6 attempts"; cat /tmp/create.err >&2; exit 1; }
    echo "created ${NAME} id=${ID}"

    # create leaves agents provisioning; wait for STOPPED then start (the raw
    # start immediately after create 409s on storage provisioning).
    "${CLI[@]}" agents wait "${ID}" --state STOPPED --timeout 240 --interval 5 --dev
    "${CLI[@]}" agents start "${ID}" --dev
    "${CLI[@]}" agents wait "${ID}" --state RUNNING --timeout 180 --interval 5 --dev

    step "chat 1/2 (fresh session)"
    "${CLI[@]}" agents chat "${ID}" "Reply with exactly: CI_OK" --timeout 120 --json --dev > /tmp/chat1.json
    SESSION_ID="$(node -e '
      const j = JSON.parse(require("fs").readFileSync("/tmp/chat1.json", "utf8"));
      if (typeof j.session_id !== "string" || j.session_id.length === 0) throw new Error("session_id missing");
      if (!j.session || j.session.id !== j.session_id) throw new Error("session.id !== session_id");
      if (j.session.resumed !== false) throw new Error("fresh chat must report session.resumed === false");
      process.stdout.write(j.session_id);
    ')"
    echo "session ${SESSION_ID} (resumed=false)"

    step "chat 2/2 (resume with -s)"
    "${CLI[@]}" agents chat "${ID}" "ping" -s "${SESSION_ID}" --timeout 120 --json --dev > /tmp/chat2.json
    node -e '
      const j = JSON.parse(require("fs").readFileSync("/tmp/chat2.json", "utf8"));
      if (!j.session || j.session.id !== process.argv[1]) throw new Error("session.id mismatch on resume");
      if (j.session.resumed !== true) throw new Error("resumed chat must report session.resumed === true");
      console.log("resume ok:", j.session.id);
    ' "${SESSION_ID}"

    step "one-shot routine (run at now+90s)"
    TOKEN="$(printf '%s' "${LIFECYCLE_SUFFIX}" | cut -c1-7)"
    FLAG="/home/node/hyperci-flag-${TOKEN}.txt"
    RUN_AT="$(date -u -d "+90 seconds" +%Y-%m-%dT%H:%M:%SZ)"
    "${CLI[@]}" routines create --run-at "${RUN_AT}" --agent "${ID}" --session "${SESSION_ID}" \
      --prompt "Create the file ${FLAG} containing exactly ${TOKEN}" --name "${NAME}" --json --dev > /tmp/routine.json
    RID="$(node -e '
      const j = JSON.parse(require("fs").readFileSync("/tmp/routine.json", "utf8"));
      if (typeof j.id !== "string" || j.id.length === 0) throw new Error("routine id missing");
      if (j.next_run_at === null || j.next_run_at === undefined) throw new Error("next_run_at missing on a fresh one-shot routine");
      process.stdout.write(j.id);
    ')"
    echo "routine ${RID} scheduled for ${RUN_AT}"

    step "poll routine run (deadline 8 min)"
    deadline=$(( $(date +%s) + 480 ))
    fired=0
    while [ "$(date +%s)" -lt "${deadline}" ]; do
      if got="$("${CLI[@]}" routines get "${RID}" --json --dev 2>/dev/null | node -e '
        const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
        process.stdout.write(j.enabled === false && j.next_run_at === null ? "1" : "0");
      ')" && [ "${got}" = "1" ]; then
        fired=1
        break
      fi
      sleep 15
    done
    [ "${fired}" = "1" ] || { echo "routine ${RID} did not run within 8 minutes"; exit 1; }
    echo "routine ${RID} fired"

    step "verify flag file (up to 3 min after fire)"
    deadline=$(( $(date +%s) + 180 ))
    while true; do
      if "${CLI[@]}" agents exec "${ID}" --dev -- cat "${FLAG}" 2>/dev/null | grep -qF "${TOKEN}"; then
        echo "flag ok: ${FLAG} contains ${TOKEN}"
        break
      fi
      [ "$(date +%s)" -lt "${deadline}" ] || { echo "flag file ${FLAG} never contained ${TOKEN}"; exit 1; }
      sleep 15
    done
    ;;

  jobs/gpus)
    step "jobs gpus (catalog; count varies on dev)"
    "${CLI[@]}" jobs gpus --dev | grep -q 'GPU_TYPE'
    "${CLI[@]}" jobs gpus --json --dev | grep -qF '"gpuType"'
    ;;

  jobs/list|jobs/ls)
    step "jobs ${SUB} (table + json)"
    "${CLI[@]}" jobs "${SUB}" --dev | grep -q 'ID'
    "${CLI[@]}" jobs "${SUB}" --json --dev | grep -qF '['
    ;;

  jobs/get|jobs/logs)
    step "jobs ${SUB} (unknown-id resolution + usage)"
    assert_fail 1 "no job in 'hyper jobs list'" -- jobs "${SUB}" "${NOID}"
    assert_fail 2 "usage: hyper jobs ${SUB}" -- jobs "${SUB}"
    ;;

  jobs/create)
    step "jobs create (dry-run positive + usage negatives)"
    out="$("${CLI[@]}" jobs create --image alpine --dry-run --dev -- echo hi 2>&1)"
    grep -qF '"image": "alpine"' <<<"${out}"
    grep -qF '"command": "echo hi"' <<<"${out}"
    assert_fail 2 "missing '-- CMD...'" -- jobs create --image alpine
    ;;

  jobs/cancel)
    step "jobs cancel (non-TTY refusal = zero mutation)"
    assert_fail 2 "usage: hyper jobs cancel" -- jobs cancel
    assert_fail 1 "refusing to cancel" -- jobs cancel "${NOID}"
    ;;

  jobs/extend)
    step "jobs extend (usage negative)"
    assert_fail 2 "usage: hyper jobs extend" -- jobs extend
    ;;

  jobs/exec)
    step "jobs exec (unknown-id negative; --dev before --)"
    assert_fail 1 "no job in 'hyper jobs list'" -- jobs exec "${NOID}" -- echo hi
    ;;

  flow/list)
    step "flow list (table + json)"
    "${CLI[@]}" flow list --dev | grep -q 'TYPE'
    "${CLI[@]}" flow list --json --dev | grep -qF '['
    ;;

  flow/status)
    step "flow status (404 negative + usage)"
    assert_fail 1 "Render not found" -- flow status "${NOID}"
    assert_fail 2 "usage: hyper flow status" -- flow status
    ;;

  flow/wait)
    step "flow wait (404 negative, returns fast; + usage)"
    assert_fail 1 "Render not found" -- flow wait "${NOID}" --timeout 5
    assert_fail 2 "usage: hyper flow wait" -- flow wait
    ;;

  flow/create)
    step "flow create (dry-run positive + type/prompt validation)"
    out="$("${CLI[@]}" flow create text-to-image --prompt "ci smoke" --dry-run --dev 2>&1)"
    grep -qF '"type": "text-to-image"' <<<"${out}"
    assert_fail 2 "unknown flow type 'bogus-type'" -- flow create bogus-type
    assert_fail 2 "requires --prompt" -- flow create text-to-image
    ;;

  flow/cancel)
    step "flow cancel (non-TTY refusal = zero mutation)"
    assert_fail 1 "refusing to cancel" -- flow cancel "${NOID}"
    ;;

  files/upload)
    step "files upload (usage + pre-network path error; real upload not run)"
    assert_fail 2 "usage: hyper files upload" -- files upload
    assert_fail 1 "cannot read file" -- files upload "${NOID}.txt"
    ;;

  files/get)
    step "files get (404 negative + usage)"
    assert_fail 1 "failed to get file ${NOID}: 404" -- files get "${NOID}"
    assert_fail 2 "usage: hyper files get" -- files get
    ;;

  files/delete)
    step "files delete (non-TTY refusal = zero mutation)"
    assert_fail 1 "refusing to delete" -- files delete "${NOID}"
    ;;

  voice/clone|voice/transcribe)
    step "voice clone -> transcribe (checked reference, required live round trip)"
    assert_fail 2 "usage: hyper voice clone" -- voice clone
    assert_fail 2 "usage: hyper voice clone" -- voice clone one two
    assert_fail 2 "unknown voice command 'bogus'" -- voice bogus
    : "${HYPERCLI_VOICE_REFERENCE_PATH:?Set the checked reference speech fixture path}"
    test -s "${HYPERCLI_VOICE_REFERENCE_PATH}"
    VOICE_SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/hypercli-voice-XXXXXXXX")"
    trap 'rm -rf -- "${VOICE_SCRATCH}"' EXIT
    VOICE_TEXT="Hey this is hyper voice"
    VOICE_AUDIO="${VOICE_SCRATCH}/clone.mp3"
    VOICE_CLONE_JSON="${VOICE_SCRATCH}/clone.json"
    VOICE_TRANSCRIBE_JSON="${VOICE_SCRATCH}/transcribe.json"
    clone_args=(voice clone "${VOICE_TEXT}" --file "${HYPERCLI_VOICE_REFERENCE_PATH}" --out "${VOICE_AUDIO}" --json)
    transcribe_args=(voice transcribe "${VOICE_AUDIO}" --language en --json)
    if [[ "${SUB}" == "transcribe" ]]; then clone_args+=(--rest); else transcribe_args+=(--rest); fi
    "${CLI[@]}" "${clone_args[@]}" > "${VOICE_CLONE_JSON}"
    node -e '
      const fs = require("fs");
      const record = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const audio = process.argv[2];
      if (record.out !== audio) throw new Error(`clone out mismatch: ${record.out} !== ${audio}`);
      if (!Number.isInteger(record.bytes) || record.bytes <= 0) throw new Error(`clone bytes invalid: ${record.bytes}`);
      if (fs.statSync(audio).size !== record.bytes) throw new Error("clone audio byte count mismatch");
      console.log(`clone json ok: ${record.bytes} bytes`);
    ' "${VOICE_CLONE_JSON}" "${VOICE_AUDIO}"

    "${CLI[@]}" "${transcribe_args[@]}" > "${VOICE_TRANSCRIBE_JSON}"
    node -e '
      const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      if (!j || typeof j.text !== "string" || j.text.length === 0) throw new Error("transcript text missing");
      const normalized = j.text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const tokens = new Set(normalized.split(/\s+/).filter(Boolean));
      for (const token of ["hyper", "voice"]) {
        if (!tokens.has(token)) throw new Error(`transcript missing token ${token}: ${j.text}`);
      }
      console.log(`transcribe json ok: ${j.text}`);
    ' "${VOICE_TRANSCRIBE_JSON}"
    ;;

  *)
    echo "no live test defined for ${GROUP}/${SUB}" >&2
    exit 64
    ;;
esac

echo "OK ${GROUP}/${SUB}"
