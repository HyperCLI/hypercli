"""Webhooks API client."""
from __future__ import annotations

from dataclasses import dataclass, field
from urllib.parse import quote

from .config import get_agents_api_base_url
from .workspaces import _request


def _encode_ref(value: str) -> str:
    return quote(value, safe="")


@dataclass
class Webhook:
    id: str
    url: str
    state: str
    kind: str | None = None
    provider: str | None = None
    label: str | None = None
    # Display-once: the signing secret is served by registration alone and
    # never carried on list metadata, so it also hides from the repr.
    secret: str | None = field(default=None, repr=False)

    @classmethod
    def from_dict(cls, data: dict) -> "Webhook":
        return cls(
            id=str(data.get("id", "")),
            url=str(data.get("url", "")),
            state=str(data.get("state", "")),
            kind=data.get("kind"),
            provider=data.get("provider"),
            label=data.get("label"),
            secret=data.get("secret"),
        )

    @classmethod
    def from_metadata(cls, data: dict) -> "Webhook":
        """Parse one list row: a secret never parses, even if the wire sends one."""
        return cls.from_dict({key: value for key, value in data.items() if key != "secret"})


class WebhooksAPI:
    """Client for the deployment webhooks mounted under the /agents base."""

    def __init__(self, api_key: str, api_base: str | None = None, agents_api_base: str | None = None):
        if not api_key:
            raise ValueError("API key required for webhooks")
        self.api_key = api_key
        # Webhooks ride the deployments namespace under the agents mount, so
        # the base is the agents base verbatim: no strip-and-remount derivation
        # like routines/runners/workspaces would apply here.
        self.api_base = (api_base or agents_api_base or get_agents_api_base_url()).rstrip("/")

    def create(
        self,
        agent_id: str,
        *,
        kind: str,
        provider: str | None = None,
        label: str | None = None,
        secret: str | None = None,
    ) -> Webhook:
        payload = {"kind": kind}
        if provider is not None:
            payload["provider"] = provider
        if label is not None:
            payload["label"] = label
        if secret is not None:
            payload["secret"] = secret
        data = _request(
            "POST",
            f"{self.api_base}/deployments/{_encode_ref(agent_id)}/webhooks",
            api_key=self.api_key,
            json=payload,
        )
        webhook = Webhook.from_dict(data)
        if not webhook.secret:
            raise RuntimeError("Webhook registration response did not include the webhook secret")
        return webhook

    def list(self, agent_id: str) -> list[Webhook]:
        data = _request(
            "GET",
            f"{self.api_base}/deployments/{_encode_ref(agent_id)}/webhooks",
            api_key=self.api_key,
            params=None,
        )
        return [Webhook.from_metadata(row) for row in data]

    def revoke(self, agent_id: str, webhook_id: str) -> dict:
        return _request(
            "DELETE",
            f"{self.api_base}/deployments/{_encode_ref(agent_id)}/webhooks/{_encode_ref(webhook_id)}",
            api_key=self.api_key,
        )

    # routines.py calls its DELETE method ``delete``; both names are supported.
    delete = revoke
