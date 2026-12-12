"""Main HyperCLI client"""
from dataclasses import dataclass

from .config import (
    get_agent_api_key,
    get_agents_api_base_url,
    _normalize_agents_api_base,
    _default_agents_ws_url,
    get_api_key,
    get_api_url,
)
from .http import HTTPClient
from .billing import Billing
from .jobs import Jobs
from .user import UserAPI
from .personas import PersonasAPI
from .memory import MemoryAPI
from .feedback import FeedbackAPI
from .integrations import IntegrationsAPI
from .skills import SkillCatalog
from .instances import Instances
from .renders import Renders
from .files import Files
from .voice import VoiceAPI
from .agents import Deployments
from .agent import HyperAgent
from .keys import KeysAPI
from .models import ModelsAPI
from .workspaces import WorkspacesAPI
from .routines import RoutinesAPI
from .runners import RunnersAPI
from .webhooks import WebhooksAPI
from .instances import AvailableGPU


@dataclass
class SystemStatus:
    """Compact public platform status: health rolls and their check time."""

    ok: bool
    checked_at: str
    models: dict[str, bool]
    clusters: dict[str, bool]

    @classmethod
    def from_dict(cls, data: dict) -> "SystemStatus":
        return cls(
            ok=bool((data or {}).get("ok")),
            checked_at=(data or {}).get("checked_at") or (data or {}).get("checkedAt") or "",
            models=dict((data or {}).get("models") or {}),
            clusters=dict((data or {}).get("clusters") or {}),
        )


class HyperCLI:
    """
    HyperCLI API Client

    Usage:
        from hypercli import HyperCLI

        client = HyperCLI()  # Uses HYPER_API_KEY from env or ~/.hypercli/config
        # or
        client = HyperCLI(api_key="your_key")

        # Billing
        balance = client.billing.balance()
        print(f"Balance: ${balance.total}")

        # Jobs
        job = client.jobs.create(
            image="nvidia/cuda:12.0",
            gpu_type="l40s",
            command="python train.py"
        )
        print(f"Job: {job.job_id}")

        # User
        user = client.user.get()
    """

    def __init__(
        self,
        api_key: str = None,
        api_url: str = None,
        agent_api_key: str = None,
        agent_dev: bool = False,
        agents_api_base_url: str = None,
        agents_ws_url: str = None,
        timeout: float = None,
    ):
        resolved_product_api_key = api_key or get_api_key()
        resolved_agent_api_key = agent_api_key or api_key or get_agent_api_key()
        self._api_key = resolved_product_api_key or resolved_agent_api_key
        if not self._api_key:
            raise ValueError(
                "API key required. Set HYPER_API_KEY or "
                "HYPER_AGENTS_API_KEY, create ~/.hypercli/config, or pass api_key parameter."
            )

        self._api_url = api_url or get_api_url()
        resolved_timeout = timeout if timeout is not None else 30.0
        self._http = HTTPClient(self._api_url, self._api_key, timeout=resolved_timeout)

        # API namespaces
        resolved_agents_api_base = _normalize_agents_api_base(
            agents_api_base_url
            or get_agents_api_base_url(agent_dev, self._api_url), preserve_origin=True
        )
        resolved_agents_ws_url = (
            agents_ws_url
            or _default_agents_ws_url(resolved_agents_api_base)
        )
        self._agents_api_base_url = resolved_agents_api_base
        self._agents_http = HTTPClient(self._agents_api_base_url, self._api_key, timeout=resolved_timeout)
        self.deployments = Deployments(
            self._http,
            api_key=resolved_agent_api_key,
            api_base=resolved_agents_api_base,
            agents_ws_url=resolved_agents_ws_url,
            timeout=timeout,
        )
        self.billing = Billing(self._http)
        self.jobs = Jobs(self._http)
        self.user = UserAPI(self._http, profile_http=self._agents_http)
        self.personas = PersonasAPI(self._agents_http)
        self.memory = MemoryAPI(self._agents_http)
        self.feedback = FeedbackAPI(self._agents_http)
        self.integrations = IntegrationsAPI(
            self._api_key,
            agents_api_base=resolved_agents_api_base,
            timeout=resolved_timeout,
        )
        self.skills = SkillCatalog(self._agents_http)
        self.instances = Instances(self._http)
        self.renders = Renders(self._http)
        self.files = Files(self._http)
        self.voice = VoiceAPI(self._agents_http)
        self.keys = KeysAPI(self._http)
        self.models = ModelsAPI(self._http)
        self.workspaces = WorkspacesAPI(
            self._api_key,
            agents_api_base=resolved_agents_api_base,
        )
        self.routines = RoutinesAPI(
            self._api_key,
            agents_api_base=resolved_agents_api_base,
        )
        self.runners = RunnersAPI(
            self._api_key,
            agents_api_base=resolved_agents_api_base,
        )
        self.webhooks = WebhooksAPI(
            self._api_key,
            agents_api_base=resolved_agents_api_base,
            timeout=resolved_timeout,
        )
        self.agent = HyperAgent(
            self._http,
            agent_api_key=resolved_agent_api_key,
            dev=agent_dev,
            agents_api_base_url=resolved_agents_api_base,
        )

    @property
    def api_url(self) -> str:
        return self._api_url

    @property
    def api_key(self) -> str:
        return self._api_key

    def status(self) -> SystemStatus:
        """Get compact public platform status."""
        return SystemStatus.from_dict(self._agents_http.get("/status"))
