# One app release version

The release maintainer edits only `hypercli-mono/VERSION` and runs
`python3 scripts/sync_versions.py` in mono. This repository's `VERSION` is a
generated, committed mirror: one stable `major.minor.patch` line. Never bump
individual packages. To check a standalone SDK checkout, run:

```sh
python3 tools/sync_versions.py --check
python3 -m unittest discover -s tools -p 'test_*.py'
```

The explicit `version-ownership.json` map covers:

| Package | Release projections |
| --- | --- |
| TypeScript SDK | npm manifest/lock, exported `APP_VERSION` |
| TypeScript CLI | npm manifest/lock/local SDK entry, `--version`, MCP client identity |
| Python SDK | pyproject, `hypercli.__version__` |
| Rust SDK | workspace version, local Cargo lock entry; `APP_VERSION` uses Cargo metadata |

All projections are committed. The legacy Python CLI has been removed; the
TypeScript CLI is the only CLI release. The Python SDK remains supported.
npm packages, supported wheels,
and the Cargo package need neither this script nor the mono checkout to report
or build their release version.
The TS CLI's existing `file:../ts-sdk` dependency remains a source-layout packaging
constraint; this change does not redesign npm distribution.

A standalone App checkout checks its generated `VERSION`, SDK pin and package
projections with `python3 hypercli/tools/sync_versions.py --check --parent .`.
The full release check is `python3 scripts/sync_versions.py --check` in mono.
Publish the SDK first, then advance its pin in the App and each parent in turn.

## Independent versions

The following are **not app release identities** and must not be rewritten:

- ACP protocol/schema versions and external ACP dependency pins.
- OpenAPI `info.version`, API routes (`v1`/`v2`), database migrations, storage
  formats and npm/Cargo lockfile format versions.
- Third-party dependency versions, checksums and external image/tool pins.
- Historical migration fixtures (including old calendar-versioned CLI installs)
  and server-response samples that exercise compatibility with older runtimes.
- Git/build SHA and development channel metadata; neither overrides appVersion.

The parent ownership map explicitly lists broader first-party repositories and
services outside this authorized package scope, including admin/GPU packages
requiring separate approval. Those are pending scope decisions, not an alternative
calendar-version policy for managed app releases. This code change does not publish
registries, create tags, or deploy anything.
