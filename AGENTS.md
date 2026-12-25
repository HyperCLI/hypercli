# Release versions

[`VERSION`](VERSION) is a committed mirror of the sole editable release value,
`hypercli-mono/VERSION`. Release maintainers run `python3 scripts/sync_versions.py`
in mono. Never edit the mirror, managed manifests, local lock versions or
runtime constants independently. Build revisions and channels stay separate.

`version-ownership.json` classifies package manifests and defines projections.
Register new packages there. Run `python3 tools/sync_versions.py --check` here;
the check and package builds need no parent checkout or private access.
Protocol/schema/API/database format versions and external dependency pins are
independent of the app release. See `docs/versioning.md` for scope and exclusions.

## Delivery

The parent or maintainer must promptly commit and push authorized changes
directly to `main` first. A protection flag alone does not require a PR.
Only if branch rules reject the direct push, open a PR targeting `main`.
Never force-push or change branch protections.

Subagents may commit assigned work locally and return the commit SHA and test
results. Subagents must never publish, including pushing any ref or opening or
merging PRs.
