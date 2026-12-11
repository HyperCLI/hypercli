"""User API"""
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, Optional, TypedDict

if TYPE_CHECKING:
    from .http import HTTPClient


class UserUi(TypedDict, total=False):
    """Legacy account Markdown metadata; dynamic consumers use get_profile()."""

    profile: str | None


def _parsed_meta(meta: object) -> dict:
    """Parse stored User.meta (JSON string or object) tolerate-or-empty."""
    try:
        value = json.loads(meta) if isinstance(meta, str) else meta
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _canonical_profile(meta: object) -> str | None:
    """Canonical account Markdown (User.meta.profile) with legacy ui.profile fallback."""
    value = _parsed_meta(meta)
    if "profile" in value:
        profile = value["profile"]
        return profile if isinstance(profile, str) or profile is None else None
    legacy = value.get("ui", {}).get("profile") if isinstance(value.get("ui"), dict) else None
    return legacy if isinstance(legacy, str) or legacy is None else None


@dataclass
class User:
    user_id: str
    email: str | None
    name: str | None
    is_active: bool
    created_at: str
    email_verified: bool | None = None
    updated_at: str = ""
    user_type: str | None = None
    meta: str | None = None
    # Canonical account Markdown from User.meta.profile, with legacy ui.profile
    # read fallback; None when neither key is stored.
    profile: str | None = None
    # Legacy Orchestra /api/user metadata projection; new profile consumers
    # use get_profile() instead.
    ui: dict | None = None

    @classmethod
    def from_dict(cls, data: dict) -> "User":
        meta = data.get("meta")
        profile = _canonical_profile(meta)
        return cls(
            user_id=data.get("user_id", ""),
            email=data.get("email"),
            name=data.get("name"),
            is_active=data.get("is_active", True),
            created_at=data.get("created_at", ""),
            email_verified=data.get("email_verified"),
            updated_at=data.get("updated_at", ""),
            user_type=data.get("user_type"),
            meta=meta if isinstance(meta, str) else None,
            profile=profile,
            ui={"profile": profile} if profile is not None else {},
        )


@dataclass
class UserProfile:
    """Public GET/PATCH /users/profile; storage is canonical User.meta.profile."""

    id: str
    avatar_url: str | None
    profile: str
    display_name: str | None

    @classmethod
    def from_dict(cls, data: dict) -> "UserProfile":
        return cls(
            id=str(data.get("id") or ""),
            avatar_url=data.get("avatar_url") if isinstance(data.get("avatar_url"), str) else None,
            profile=data.get("profile") if isinstance(data.get("profile"), str) else "",
            display_name=data.get("display_name")
            if isinstance(data.get("display_name"), str) else None,
        )


@dataclass
class RuntimeIdentity:
    runtime: str
    agent_id: str | None = None

    @classmethod
    def from_dict(cls, data: dict | None) -> "RuntimeIdentity | None":
        if not isinstance(data, dict):
            return None
        runtime = str(data.get("runtime") or data.get("kind") or "").strip()
        if not runtime:
            return None
        return cls(runtime=runtime, agent_id=data.get("agent_id"))


@dataclass
class AuthMe:
    user_id: str
    orchestra_user_id: str | None
    external_id: str | None
    privy_user_id: str | None
    wallet_address: str | None
    user_type: str | None
    team_id: str
    plan_id: str
    email: str | None
    auth_type: str
    capabilities: list[str]
    tags: list[str]
    runtime: RuntimeIdentity | None
    has_active_subscription: bool
    key_id: str | None
    key_name: str | None

    @classmethod
    def from_dict(cls, data: dict) -> "AuthMe":
        privy_user_id = data.get("privy_user_id")
        wallet_address = data.get("wallet_address")
        return cls(
            runtime=cls._parse_runtime_identity(data),
            user_id=data.get("user_id", ""),
            orchestra_user_id=data.get("orchestra_user_id"),
            external_id=data.get("external_id")
            or _derive_external_id(
                user_id=data.get("user_id"),
                privy_user_id=privy_user_id,
                wallet_address=wallet_address,
                turnkey_org_id=data.get("turnkey_org_id"),
            ),
            privy_user_id=privy_user_id,
            wallet_address=wallet_address,
            user_type=data.get("user_type"),
            team_id=data.get("team_id", ""),
            plan_id=data.get("plan_id", ""),
            email=data.get("email"),
            auth_type=data.get("auth_type", ""),
            capabilities=list(data.get("capabilities") or []),
            tags=list(data.get("tags") or []),
            has_active_subscription=bool(data.get("has_active_subscription")),
            key_id=data.get("key_id"),
            key_name=data.get("key_name"),
        )

    @staticmethod
    def _parse_runtime_identity(data: dict) -> "RuntimeIdentity | None":
        # Tolerate both response shapes: the nested ``runtime`` object (which
        # may itself use either ``runtime`` or ``kind`` for the runtime name)
        # and top-level fields such as ``runtime_kind``/``agent_id``.
        runtime = RuntimeIdentity.from_dict(data.get("runtime"))
        if runtime is not None:
            return runtime
        runtime_kind = str(data.get("runtime_kind") or "").strip()
        if runtime_kind:
            return RuntimeIdentity(runtime=runtime_kind, agent_id=data.get("agent_id"))
        return None

    @property
    def is_runtime_agent(self) -> bool:
        return self.runtime is not None and self.runtime.runtime == "agent"

    @property
    def runtime_agent_id(self) -> str | None:
        if not self.is_runtime_agent or self.runtime is None:
            return None
        return self.runtime.agent_id


def _derive_external_id(
    *,
    user_id: str | None,
    privy_user_id: str | None,
    wallet_address: str | None,
    turnkey_org_id: str | None,
) -> str | None:
    if privy_user_id:
        return privy_user_id
    if wallet_address:
        return f"wallet:{wallet_address.lower()}"
    if turnkey_org_id:
        return f"turnkey:{turnkey_org_id}"
    if user_id:
        return f"orchestra:{user_id}"
    return None


class UserAPI:
    """User API wrapper"""

    def __init__(self, http: "HTTPClient", auth_http: Optional["HTTPClient"] = None, profile_http: Optional["HTTPClient"] = None):
        self._http = http
        self._auth_http = auth_http or http
        self._profile_http = profile_http or http

    def get_profile(self) -> UserProfile:
        """Read canonical USER Markdown from the Backend; no local projection."""
        return UserProfile.from_dict(self._profile_http.get("/users/profile"))

    def update_profile(self, profile: str | None) -> UserProfile:
        """Write canonical USER. Backend requires user-family write access; None clears."""
        return UserProfile.from_dict(
            self._profile_http.patch("/users/profile", json={"profile": profile}))

    def get(self) -> User:
        """Get current user info"""
        data = self._http.get("/api/user")
        return User.from_dict(data)

    def auth_me(self) -> AuthMe:
        """Resolve the current auth context, including key capabilities."""
        data = self._auth_http.get("/api/auth/me")
        return AuthMe.from_dict(data)

    def update(
        self,
        *,
        name: str | None = None,
        email: str | None = None,
        profile: str | None = None,
        ui: UserUi | None = None,
    ) -> User:
        """Update the current user's display name, email and stored Markdown.

        Changing the email resets its verification status server-side.
        ``profile`` writes the canonical Orchestra metadata field (null
        clears it); ``ui`` is the deprecated ``ui.profile`` alias the
        backend normalizes to ``meta.profile`` (ts user.ts:209-249).
        """
        payload: dict = {}
        if name is not None:
            payload["name"] = name
        if email is not None:
            payload["email"] = email
        if profile is not None:
            payload["profile"] = profile
        elif ui is not None:
            payload["ui"] = dict(ui)
        data = self._http.patch("/api/user", json=payload)
        return User.from_dict(data)
