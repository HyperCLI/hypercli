#!/usr/bin/env python3
"""Refresh only the webhooks registration surface in docs/agents-openapi.json, offline.

Provenance: FastAPI main.app.openapi() from the sibling private Agents backend,
whose routes module mounts agents.webhooks.registration_routes. Requires that
backend's Python dependencies; from the mono root run:

  agents/venv/bin/python hypercli/tools/export_agents_webhooks_openapi.py
  agents/venv/bin/python hypercli/tools/export_agents_webhooks_openapi.py --check

The offline export and the surface merge are shared with the rooms and skills
exporters (tools/_agents_openapi.py). Only the deployment webhook registration
paths (/agents/deployments/{agent_id}/webhooks and
/agents/deployments/{agent_id}/webhooks/{webhook_id}) and their generated
component closure are merged.
"""

import _agents_openapi


def webhooks_path(path: str) -> bool:
    return path in (
        "/agents/deployments/{agent_id}/webhooks",
        "/agents/deployments/{agent_id}/webhooks/{webhook_id}",
    )


if __name__ == "__main__":
    _agents_openapi.run(
        __doc__,
        path_filter=webhooks_path,
        owned_prefix="Webhook",
        noun="webhooks",
        label="Webhooks",
    )
