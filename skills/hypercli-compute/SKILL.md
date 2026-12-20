---
name: hypercli-compute
version: 1
firstrun: false
related_skills:
  - generate-artifact
  - hypercli-auth
description: >
  Browse live GPU inventory and create, inspect, connect to, and control GPU
  jobs with hyper jobs. Use for GPU capacity, job submission, authenticated
  endpoints, logs, exec, extension, and cancellation. Named hypercli-compute,
  not hypercli-jobs, because it formerly covered the retired hyper instances
  family. Not for media renders or managed agent runtimes.
commands:
  - hyper jobs --help
  - hyper jobs gpus
  - hyper jobs create --image <image> --dry-run -- <command>
  - hyper jobs list
  - hyper jobs get <job>
  - hyper jobs token <job>
  - hyper jobs logs <job>
  - hyper jobs extend <job> --seconds N
  - hyper jobs exec <job> -- nvidia-smi
  - hyper jobs cancel <job> --yes
  - hyper topup --help
  - hyper topup redeem --help
---

# HyperCLI Compute

Load `hypercli` and `hypercli-auth` first. Use `hyper jobs`, not the retired
`hyper instances` or `hyper launch` commands. Confirm the installed surface with
`hyper jobs --help`; live help wins over stale documentation. GPU availability
and pricing are live data: never quote remembered values.

## Complete command map

| Area | Commands |
| --- | --- |
| Catalog | `hyper jobs gpus` |
| Submit | `hyper jobs create` (supports `--dry-run`) |
| Inspect | `hyper jobs list`, `hyper jobs ls`, `hyper jobs get`, `hyper jobs logs`, `hyper jobs token` |
| Control | `hyper jobs cancel`, `hyper jobs extend` |
| Debug | `hyper jobs exec` |
| Balance | `hyper topup redeem` |

`hyper jobs ls` and `hyper jobs list` are one command. Compute is `hyper jobs`
only: the `hyper instances` group and the `hyper launch` shortcut are retired.

Job charges draw the GPU balance. To credit a balance from a top-up code an
operator issued, run `hyper topup redeem <code>` once; redemption is one-shot
and the printed balance is the settled one.

## Preflight and submit

```bash
hyper me
hyper jobs gpus
hyper jobs create --image <image> --dry-run -- <command>
hyper jobs create --image <image> -- <command>
```

Confirm the image, GPU type/count, runtime, current price, and paying identity
before a real create. Record the returned job ID. A dry run is local: it checks
no remote capacity and creates nothing.

Useful create flags:

- `--gpu TYPE --count N --region REGION --runtime SEC`
- `--on-demand` for on-demand instead of default spot capacity
- `--env KEY=VALUE` (repeatable), `--name NAME`, and `--constraint KEY=VALUE`
- `--port lb=PORT --auth` for an authenticated HTTPS endpoint
- `--port PORT/tcp=PORT` for raw TCP mappings; `--port` is repeatable

The CLI shell-quotes every argument after `--` before sending the command to the
job host. Use normal local-shell quoting for arguments containing spaces, empty
strings, quotes, or JSON:

```bash
hyper jobs create --image <image> -- \
  vllm serve org/model --kv-transfer-config '{"kv_role":"kv_both"}'
```

## Connect to an authenticated endpoint

`--port lb=PORT` publishes `https://<hostname>`; `--auth` requires the job's
service token. This is an authenticated public endpoint, not a private network.
Wait for `get` to report a hostname and logs to show application readiness:

```bash
export JOB_HOST="$(hyper jobs get "$JOB_ID" --json | jq -r '.hostname // empty')"
export JOB_TOKEN="$(hyper jobs token "$JOB_ID")"
curl "https://$JOB_HOST/v1/models" -H "Authorization: Bearer $JOB_TOKEN"
```

`token` prints only the credential in table mode so command substitution works.
Its JSON form is `{"token":"..."}`.

## Inspect and control

```bash
hyper jobs list
hyper jobs get <job>
hyper jobs logs <job> --tail 200
hyper jobs logs <job> --follow
hyper jobs exec <job> -- nvidia-smi
hyper jobs extend <job> --seconds 7200
hyper jobs cancel <job> --yes
```

Full UUIDs and unambiguous ID prefixes work. `logs --follow` stops on Ctrl+C, not
when the job ends. `extend` takes the new total runtime. `exec` preserves stderr
and the remote exit status. A cancellation acknowledgement is not a terminal
state; verify with `get`.

For rich launch/status presentation, load `generate-artifact` and use its native
job/vLLM models. Keep action hints presentational and credentials out of every
artifact.

## Safety and failures

- Obtain explicit approval before a real launch, extension, exec, or cancel.
  One create can start billable compute.
- Submit once. After an ambiguous timeout or transport failure, check `list`
  under the same identity before retrying; a duplicate can bill twice.
- Treat `queued`, `assigned`, and `running` as transitional. Verify terminal
  state with `get` rather than submitting another job.
- Dry runs expose environment values. Job JSON, the job token, logs, and exec
  output can contain secrets. Redact them in reports/artifacts.
- Stop on `401` or `403`; fix authentication or grants instead of retrying.
