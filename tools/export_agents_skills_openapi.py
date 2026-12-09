#!/usr/bin/env python3
"""Refresh only the skills surface in docs/agents-openapi.json, offline.

Provenance: FastAPI main.app.openapi() from the sibling private Agents backend,
whose agents router mounts agents.skills_routes. Requires that backend's Python
dependencies; from the mono root run:

  agents/venv/bin/python hypercli/tools/export_agents_skills_openapi.py
  agents/venv/bin/python hypercli/tools/export_agents_skills_openapi.py --check

The offline export and the surface merge are shared with the rooms exporter
(tools/_agents_openapi.py). The full app is imported but never started (no
lifespan, requests or dependency execution). Ambient environment is cleared,
dotenv loading is disabled, and network access/database engine creation are
blocked. Dummy configuration only satisfies import-time settings validation; it
does not supply API schemas. Only paths under /agents/skills and their
generated component closure are merged, so unrelated snapshot content is
preserved. Skill* components may change in lockstep with those paths (the
skills surface owns them); conflicting foreign components fail. This is a
source snapshot, not evidence of a deployed backend version.
"""

import argparse
import json
from pathlib import Path

import _agents_openapi


def skills_path(path: str) -> bool:
    return path == "/agents/skills" or path.startswith("/agents/skills/")


def main():
    root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--backend", type=Path, default=root.parent / "agents/backend")
    parser.add_argument("--check", action="store_true", help="Fail if the snapshot needs updating")
    args = parser.parse_args()
    target = root / "docs/agents-openapi.json"
    original = target.read_text()
    snapshot = json.loads(original)
    skills, seen = _agents_openapi.refresh(
        snapshot,
        _agents_openapi.export(args.backend.resolve()),
        path_filter=skills_path, owned_prefix="Skill", noun="skills",
    )
    rendered = json.dumps(snapshot, indent=2) + "\n"
    if args.check:
        if rendered != original:
            raise SystemExit("Skills OpenAPI snapshot is stale; rerun without --check")
    else:
        target.write_text(rendered)
    print(f"Validated {len(skills)} skills paths and {len(seen)} referenced components")


if __name__ == "__main__":
    main()
