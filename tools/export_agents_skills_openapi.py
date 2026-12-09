#!/usr/bin/env python3
"""Refresh only the skills surface in docs/agents-openapi.json, offline.

Provenance: FastAPI main.app.openapi() from the sibling private Agents backend,
whose agents router mounts agents.skills_routes. Requires that backend's Python
dependencies; from the mono root run:

  agents/venv/bin/python hypercli/tools/export_agents_skills_openapi.py
  agents/venv/bin/python hypercli/tools/export_agents_skills_openapi.py --check

The offline export and the surface merge are shared with the rooms exporter
(tools/_agents_openapi.py). Only paths under /agents/skills and their
generated component closure are merged.
"""

import _agents_openapi


def skills_path(path: str) -> bool:
    return path == "/agents/skills" or path.startswith("/agents/skills/")


if __name__ == "__main__":
    _agents_openapi.run(
        __doc__, path_filter=skills_path, owned_prefix="Skill", noun="skills", label="Skills",
    )
