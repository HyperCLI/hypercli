#!/usr/bin/env python3
"""Refresh the Agent deployment item surface in docs/agents-openapi.json, offline.

Provenance: FastAPI main.app.openapi() from the sibling private Agents backend.
From the mono root run:

  agents/venv/bin/python hypercli/tools/export_agents_deployments_openapi.py
  agents/venv/bin/python hypercli/tools/export_agents_deployments_openapi.py --check

The offline export and surface merge are shared with the other Agents exporters
(tools/_agents_openapi.py). Only the deployment item route and its generated
component closure are merged; unrelated paths and components are preserved.
"""

import _agents_openapi


def deployment_path(path: str) -> bool:
    return path in {"/agents/deployments", "/agents/deployments/{agent_id}"}


if __name__ == "__main__":
    _agents_openapi.run(
        __doc__, path_filter=deployment_path,
        owned_prefix=("AgentUi", "AgentMeta", "CreateAgentRequest", "UpdateAgentRequest"),
        noun="deployment", label="Deployment",
    )
