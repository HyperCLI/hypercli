"""Webhooks API client."""
from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import quote, urlsplit

from .config import get_agents_api_base_url
from .workspaces import _request


def _derive_webhooks_base(agents_api_base: str | None = None) -> str:
    """Resolve the deployment-webhooks mount from the agents API base.

    Along the ``routines._derive_routines_base`` pattern: the configured
    agents base is scheme-normalized, then the service mount is derived from
    it. Routines and workspaces are sibling services mounted beside the agents
    API, so their derivations swap the trailing ``/agents`` segment for their
    own suffix; webhook endpoints mount under the agents API itself
    (``{.../agents}/deployments/{agent_id}/webhooks``), so the trailing
    segment is kept and the ``/webhooks`` suffix rides the per-deployment
    paths the API methods build.
    """
    raw = (agents_api_base or get_agents_api_base_url()).strip().rstrip("/")
    parsed = urlsplit(raw if "://" in raw else f"https://{raw}")
    path = parsed.path.rstrip("/")
    if not path.endswith("/agents"):
        path = f"{path}/agents"
    return f"{parsed.scheme}://{parsed.netloc}{path}"


def _encode_ref(value: str) -> str:
    return quote(value, safe="")


def _wire_value(data: dict, snake: str):
    """Read a snake_case wire field, falling back to its camelCase twin.

    The backend emits snake_case (the routines/workspaces wire precedent);
    camel twins are tolerated for emitters that adopted the ts casing
    (``checked_at``/``checkedAt`` in the system-status port).
    """
    if snake in data:
        return data[snake]
    first, *rest = snake.split("_")
    camel = first + "".join(part[0].upper() + part[1:] for part in rest)
    return data.get(camel)


@dataclass
class Webhook:
    """One registered webhook attached to a deployment.

    ``secret`` is display-once: populated only from a register receipt and
    never from list metadata (the server never re-serves a stored secret).
    """

    id: str
    url: str
    state: str
    kind: str
    secret: str | None = None
    agent_id: str | None = None
    provider: str | None = None
    label: str | None = None
    created_at: str | None = None
    updated_at: str | None = None
    revoked_at: str | None = None

    @classmethod
    def from_dict(cls, data: dict) -> Webhook:
        return cls(
            id=str(data.get("id", "")),
            url=str(data.get("url", "")),
            state=str(data.get("state", "")),
            kind=str(data.get("kind", "")),
            secret=data.get("secret"),
            agent_id=_wire_value(data, "agent_id"),
            provider=data.get("provider"),
            label=data.get("label"),
            created_at=_wire_value(data, "created_at"),
            updated_at=_wire_value(data, "updated_at"),
            revoked_at=_wire_value(data, "revoked_at"),
        )


class WebhooksAPI:
    """Client for the owner-scoped webhook endpoints under /agents/deployments.

    Registration lives at ``{agents base}/deployments/{agent_id}/webhooks``
    and authenticates with the owner's bearer token, like every other
    agents-API surface.
    """

    def __init__(self, api_key: str, api_base: str | None = None, agents_api_base: str | None = None):
        if not api_key:
            raise ValueError("API key required for webhooks")
        self.api_key = api_key
        self.api_base = (api_base or _derive_webhooks_base(agents_api_base)).rstrip("/")

    def _collection(self, agent_id: str) -> str:
        """The ``/webhooks`` suffix rides the per-deployment path."""
        return f"{self.api_base}/deployments/{_encode_ref(agent_id)}/webhooks"

    def list_webhooks(self, agent_id: str) -> list[Webhook]:
        """List a deployment's registered webhooks (metadata only)."""
        data = _request("GET", self._collection(agent_id), api_key=self.api_key)
        return [Webhook.from_dict(item) for item in data]

    def register_webhook(
        self,
        agent_id: str,
        *,
        kind: str,
        provider: str | None = None,
        label: str | None = None,
        secret: str | None = None,
    ) -> Webhook:
        """Register one webhook (kind ``trigger`` or ``chat``) for a deployment.

        The receipt carries the display-once signing ``secret``; persist it
        immediately, the server will not serve it again.
        """
        payload = {"kind": kind}
        if provider is not None:
            payload["provider"] = provider
        if label is not None:
            payload["label"] = label
        if secret is not None:
            payload["secret"] = secret
        data = _request(
            "POST",
            self._collection(agent_id),
            api_key=self.api_key,
            json=payload,
        )
        return Webhook.from_dict(data)

    def revoke_webhook(self, agent_id: str, webhook_id: str) -> dict:
        """Revoke (permanently disable) one registered webhook."""
        collection = self._collection(agent_id)
        return _request(
            "DELETE",
            f"{collection}/{_encode_ref(webhook_id)}",
            api_key=self.api_key,
        )
