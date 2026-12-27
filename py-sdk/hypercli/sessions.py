"""Backend session catalog types. Source is descriptive, forward-open provenance."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime
import re
from typing import Any, Literal, TypedDict

from acp import schema

from .room_prompt import _check_room_settings
from .artifacts import ArtifactResolutionEvent, ArtifactRevision, _resolution_event, _revision


TalkCause = Literal['host_dual_timeout', 'app_quiet_end', 'app_explicit_end', 'model_admit']


class TalkReceipt(TypedDict):
    streamId: str
    seq: int
    cause: TalkCause
    messageId: str
    committedSeq: int


@dataclass
class SessionMessage:
    """Canonical persisted message DTO; ACP payloads are retained at full fidelity."""

    session_id: str
    seq: int
    role: str
    acp: dict[str, Any]
    message_id: str | None = None
    meta: SessionMessageMeta | None = None
    stop_reason: str | None = None
    created_at: str | None = None
    delivered_at: str | None = None
    completed_at: str | None = None
    participant_kind: str | None = None
    participant_id: str | None = None

    @property
    def artifact_revision(self) -> ArtifactRevision | None:
        """Supported publication projection; the original row stays intact."""
        if self.acp.get("type") != "artifact":
            return None
        try:
            revision = _revision(self.acp.get("revision"), self.session_id)
            return revision if revision["artifact"]["v"] == 1 else None
        except ValueError:
            return None

    @property
    def artifact_resolution(self) -> ArtifactResolutionEvent | None:
        """A committed resolution row, distinct from a publication."""
        event = _resolution_event(self.acp, self.session_id)
        if event is None:
            return None
        receipt = event["receipt"]
        if receipt is None:  # Only system expiry has a null receipt.
            if self.role != "assistant" or self.participant_kind is not None or self.participant_id is not None:
                return None
        elif (self.role != "user" or self.participant_kind != "user"
              or self.participant_id != receipt["actorId"]):
            return None
        return event

    @property
    def talk_receipt(self) -> TalkReceipt | None:
        """Covered identity from DM or the author's private Room projection."""
        talk = self.acp.get('talk')
        if (self.role != 'user' or self.acp.get('type') not in ('user_message', 'room_message') or not self.message_id
                or self.acp.get('messageId') != self.message_id or not isinstance(talk, dict)
                or not isinstance(talk.get('streamId'), str) or not talk['streamId']
                or self.acp['type'] == 'room_message' and talk['streamId'] != self.message_id
                or type(talk.get('seq')) is not int or talk['seq'] < 1
                or talk.get('cause') not in ('host_dual_timeout', 'app_quiet_end', 'app_explicit_end', 'model_admit')):
            return None
        return TalkReceipt(streamId=talk['streamId'], seq=talk['seq'], cause=talk['cause'],
                           messageId=self.message_id, committedSeq=self.seq)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionMessage":
        if (not isinstance(data, dict) or not isinstance(data.get("session_id"), str)
                or not data["session_id"]
                or type(data.get("seq")) is not int or data["seq"] < 1
                or data.get("role") not in ("user", "assistant", "tool")
                or not (data.get("message_id") is None or isinstance(data["message_id"], str))
                or not isinstance(data.get("acp"), dict)):
            raise ValueError("Invalid session message")
        meta = None
        if "meta" in data:
            # The authoritative current snapshot at full validity; a malformed
            # projection fails the read instead of fabricating reaction state.
            meta = session_message_meta_from_wire(data["meta"])
        row = {key: deepcopy(data[key]) for key in cls.__dataclass_fields__ if key in data}
        row["meta"] = meta
        return cls(**row)


@dataclass
class SessionReactionMember:
    """One reacting identity: bot flag plus its opaque native delivery receipt."""

    is_bot: bool
    receipt: str | None


@dataclass
class SessionReactionGroup:
    """One reaction key's current evidence.

    ``count`` counts known actors only; ``None`` means unknown, not zero.
    """

    count: int | None
    actors: dict[str, SessionReactionMember]
    actors_complete: bool


class SessionMessageMeta(dict):
    """Current product metadata on an existing session message, never ACP metadata.

    The mapping is the wire envelope verbatim: its keys and values are the
    canonical wire form, so ``dataclasses.asdict`` of a session message
    equals the raw public DTO byte for byte. The typed reaction views
    (``reaction_support``, ``reactions_complete``, ``reaction_updated_at`` and
    the ``reactions`` group views) are read-only projections over that
    mapping.
    """

    @property
    def reaction_support(self) -> Any:
        return self["reactionSupport"]

    @property
    def reactions_complete(self) -> Any:
        return self["reactionsComplete"]

    @property
    def reaction_updated_at(self) -> str | None:
        # Canonical UTC, six fractional digits. Compare strings, not parsed times.
        return self.get("reactionUpdatedAt")

    @property
    def reactions(self) -> dict[str, SessionReactionGroup]:
        return {key: _wire_group(value) for key, value in self["reactions"].items()}


def _wire_group(group: dict[str, Any]) -> SessionReactionGroup:
    """A typed view over one canonical wire group."""
    actors: dict[str, SessionReactionMember] = {}
    for actor_id, member in group["actors"].items():
        actors[actor_id] = SessionReactionMember(
            member["isBot"], member.get("receipt") if isinstance(member.get("receipt"), str) else None)
    return SessionReactionGroup(group["count"], actors, group["actorsComplete"])


class SessionReactionError(ValueError):
    """Malformed reaction metadata; never coerced into a fabricated projection."""


# The reference grammar shared with the backend: a scoped ``kind:opaque`` pair
# with bounded bytes and no control/space characters.
_REFERENCE = re.compile(r"[a-z0-9-]+:.+", re.DOTALL)
_UNSAFE_CHARS = re.compile(
    r"[\s\x00-\x20\x7f\u0085\u200e\u200f\u202a-\u202e\u2066-\u2069]")
_UNICODE_UNSAFE = re.compile(r"[\s\x00-\x20\x7f\u0085]")
_TIMESTAMP = re.compile(r"(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z")
_META_FIELDS = frozenset({"reactions", "reactionSupport", "reactionsComplete"})
_META_OPTIONAL = frozenset({"reactionUpdatedAt"})
_GROUP_FIELDS = frozenset({"count", "actors", "actorsComplete"})
_MEMBER_FIELDS = frozenset({"isBot", "receipt"})
_SUPPORT_STATES = frozenset({"supported", "unsupported", "unknown"})


def _reference(value: object) -> bool:
    if not isinstance(value, str) or _REFERENCE.fullmatch(value) is None:
        return False
    if len(value.encode("utf-8")) > 1024 or _UNSAFE_CHARS.search(value):
        return False
    return True


def _fail() -> None:
    raise SessionReactionError("Invalid session reaction metadata")


def _closed(value: object, keys: frozenset[str], optional: frozenset[str] = frozenset()) -> dict[str, Any]:
    if not isinstance(value, dict):
        _fail()
    present = set(value)
    if not keys <= present or not present <= keys | optional:
        _fail()
    return value


def _reaction_key_valid(kind: str, reaction: object) -> bool:
    if not isinstance(reaction, str) or not reaction or len(reaction) > 1024:
        return False
    if kind == "custom":
        return _reference(reaction)
    return kind == "unicode" and _UNICODE_UNSAFE.search(reaction) is None


def _parse_group(group: object) -> SessionReactionGroup:
    _closed(group, _GROUP_FIELDS)
    assert isinstance(group, dict)
    actors = group["actors"]
    actors_complete = group["actorsComplete"]
    if not isinstance(actors, dict) or type(actors_complete) is not bool:
        _fail()
    count = group["count"]
    size = len(actors)
    if count is not None:
        if type(count) is not int or isinstance(count, bool) or count < size or count >= 2 ** 64:
            _fail()
    if actors_complete and count != size:
        _fail()
    members: dict[str, SessionReactionMember] = {}
    for actor_id, member in actors.items():
        if not _reference(actor_id):
            _fail()
        _closed(member, _MEMBER_FIELDS)
        if not isinstance(member, dict):
            _fail()
        receipt = member["receipt"]
        if type(member["isBot"]) is not bool or not (
                receipt is None
                or (isinstance(receipt, str) and 0 < len(receipt) <= 4096)):
            _fail()
        members[str(actor_id)] = SessionReactionMember(member["isBot"], receipt)
    return SessionReactionGroup(count, members, actors_complete)


def _parse_timestamp(stamp: object) -> str | None:
    if stamp is None:
        return None
    if not isinstance(stamp, str) or _TIMESTAMP.fullmatch(stamp) is None:
        _fail()
    try:
        moment = datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%S.%fZ")
    except ValueError:
        _fail()
    # Canonical round-trip: the first 23 characters (zero-padded fields, three
    # fraction digits) must be the plain rendering the calendar produces.
    if stamp[:23] != moment.strftime("%Y-%m-%dT%H:%M:%S.%f")[:23]:
        _fail()
    return stamp


def _reaction_groups(reactions: dict[str, Any]) -> None:
    """Validate the canonical dictionary-of-groups shape in place."""
    for key, group in reactions.items():
        if not isinstance(key, str) or ":" not in key:
            _fail()
        kind, _, reaction = key.partition(":")
        if not _reaction_key_valid(kind, reaction):
            _fail()
        _parse_group(group)


def session_message_meta_from_wire(value: object, *, legacy_read: bool = True) -> SessionMessageMeta:
    """Strictly validate the persisted session-message reaction metadata.

    ``legacy_read`` accepts the rollout's original array-of-groups shape and
    normalizes it to the dictionary proof at this one read boundary; new
    operations already carry dictionary metadata.
    """
    if value is None:
        _fail()
    meta = _closed(value, _META_FIELDS, _META_OPTIONAL)
    assert isinstance(meta, dict)
    reactions = meta["reactions"]
    if not isinstance(reactions, list):
        if not isinstance(reactions, dict):
            _fail()
        if meta["reactionSupport"] not in _SUPPORT_STATES or type(meta["reactionsComplete"]) is not bool:
            _fail()
        if meta["reactionSupport"] != "supported" and meta["reactionsComplete"]:
            _fail()
        stamp = _parse_timestamp(meta.get("reactionUpdatedAt"))
        _reaction_groups(reactions)
        return SessionMessageMeta(dict(meta))

    if not legacy_read:
        _fail()
    seen_keys: set[str] = set()
    converted: dict[str, dict[str, Any]] = {}
    for group in reactions:
        _closed(group, frozenset({"reaction", "count", "actors", "actorsComplete"}))
        if not isinstance(group, dict) or not isinstance(group["reaction"], dict) \
                or not isinstance(group["reaction"].get("value"), str) \
                or not isinstance(group["actors"], list):
            _fail()
        key = f"{group['reaction'].get('kind')}:{group['reaction']['value']}"
        if key in seen_keys:
            _fail()
        seen_keys.add(key)
        actors: dict[str, dict[str, Any]] = {}
        actor_keys: set[str] = set()
        for member in group["actors"]:
            _closed(member, frozenset({"actor", "receipt"}))
            if not isinstance(member, dict):
                _fail()
            actor = _closed(member["actor"], frozenset({"id", "isBot"}))
            if not isinstance(actor, dict) or not isinstance(actor.get("id"), str) or actor["id"] in actor_keys:
                _fail()
            actor_keys.add(actor["id"])
            # Receipts pass through verbatim: a non-string value here must
            # fail the whole read at the re-validation below, never coerce
            # to null and pass (ts sessions.ts:186-194).
            actors[actor["id"]] = {"isBot": actor["isBot"], "receipt": member["receipt"]}
        converted[key] = {
            "count": group["count"],
            "actors": actors,
            "actorsComplete": group["actorsComplete"],
        }
    return session_message_meta_from_wire({
        **meta,
        "reactionUpdatedAt": meta.get("reactionUpdatedAt"),
        "reactions": converted,
    })


def newer_session_message_meta(current: SessionMessageMeta | None,
                               incoming: SessionMessageMeta | None) -> SessionMessageMeta | None:
    """Retain the freshest current projection; equal timestamps preserve identity."""
    if incoming is None:
        return current
    if current is None:
        return incoming
    if current.reaction_updated_at is not None and (
            incoming.reaction_updated_at is None
            or incoming.reaction_updated_at <= current.reaction_updated_at):
        return current
    return incoming


@dataclass
class SessionReactionOperation:
    """One confirmed product reaction event, or one room reaction tick.

    ``target``, ``actor`` and ``reaction`` are opaque product payloads; only
    the identity fields and the reflected ``meta`` snapshot are structural.
    ``seq`` is absent on the read-only ``roomReaction`` tick.
    """

    type: str
    session_id: str
    message_id: str
    meta: SessionMessageMeta
    agent_id: str | None = None
    seq: int | None = None
    target: dict[str, Any] | None = None
    actor: dict[str, Any] | None = None
    reaction: dict[str, Any] | None = None
    receipt: str | None = None


def parse_session_reaction_operation(frame: object) -> SessionReactionOperation:
    """Validate one confirmed product reaction event or room reaction tick."""
    if not isinstance(frame, dict) or type(frame.get("type")) is not str or not frame["type"]:
        _fail()
    if frame["type"] == "roomReaction":
        session_id, message_id = frame.get("session_id"), frame.get("message_id")
        if not isinstance(session_id, str) or not session_id or not isinstance(message_id, str) or not message_id:
            _fail()
        return SessionReactionOperation(
            type="roomReaction", agent_id=None, session_id=session_id, seq=None,
            message_id=message_id, target=None, actor=None, reaction=None, receipt=None,
            meta=session_message_meta_from_wire(frame.get("meta"), legacy_read=False),
        )
    if frame["type"] not in ("addReaction", "removeReaction"):
        _fail()
    seq = frame.get("seq")
    for required in ("agent_id", "session_id", "message_id"):
        if not isinstance(frame.get(required), str) or not frame[required]:
            _fail()
    if type(seq) is not int or isinstance(seq, bool) or seq <= 0:
        _fail()
    return SessionReactionOperation(
        type=frame["type"], agent_id=frame["agent_id"], session_id=frame["session_id"],
        seq=seq, message_id=frame["message_id"], target=frame.get("target"),
        actor=frame.get("actor"), reaction=frame.get("reaction"),
        receipt=frame.get("receipt"),
        meta=session_message_meta_from_wire(frame.get("meta"), legacy_read=False),
    )


def apply_session_reaction_operation(rows, event: SessionReactionOperation) -> list:
    """Apply the resulting snapshot, never increment counts or replay actor deltas."""
    for index, row in enumerate(rows):
        if row.session_id != event.session_id or row.message_id != event.message_id:
            continue
        if event.type != "roomReaction" and row.seq != event.seq:
            continue
        meta = newer_session_message_meta(getattr(row, "meta", None), event.meta)
        if meta is getattr(row, "meta", None):
            return rows
        updated = list(rows)
        updated[index] = type(row)(**{**row.__dict__, "meta": meta})
        return updated
    return rows


def session_reaction_display(key: str) -> str:
    if key.startswith("unicode:"):
        return key[len("unicode:"):]
    return f"Custom reaction {key[len('custom:'):]}"


@dataclass
class SessionMessagesWindow:
    """One ascending window of durable messages around a target seq."""

    session_id: str
    focus_seq: int
    items: list[SessionMessage]

    @classmethod
    def from_dict(cls, data: dict[str, Any], *, requested_session_id: str,
                  requested_seq: int) -> "SessionMessagesWindow":
        if not isinstance(data, dict):
            raise ValueError("Invalid session messages window")
        session_id = data.get("session_id")
        if not isinstance(session_id, str):
            session_id = requested_session_id
        raw_focus = data.get("focus_seq")
        try:
            focus_seq = int(raw_focus) if raw_focus is not None else requested_seq
        except (TypeError, ValueError):
            raise ValueError("Invalid session messages window") from None
        items = data.get("items")
        if not isinstance(items, list):
            raise ValueError("Invalid session messages window")
        return cls(session_id, focus_seq,
                   [SessionMessage.from_dict(row) for row in items if isinstance(row, dict)])


@dataclass
class SessionTranscriptHit:
    """One durable transcript search result."""

    session_id: str
    seq: int
    role: str
    agent_id: str | None
    title: str | None
    message_id: str | None
    excerpt: str
    score: float | None


@dataclass
class SessionTranscriptPage:
    """One keyset page of transcript search results."""

    items: list[SessionTranscriptHit]
    next_cursor: str | None = None
    has_more: bool = False

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionTranscriptPage":
        if not isinstance(data, dict) or not isinstance(data.get("items"), list):
            raise ValueError("Invalid transcript search page")
        hits: list[SessionTranscriptHit] = []
        for row in data["items"]:
            if not isinstance(row, dict):
                raise ValueError("Invalid transcript search page")
            seq = row.get("seq") or 0
            hits.append(SessionTranscriptHit(
                session_id=str(row.get("session_id") or ""),
                seq=int(seq) if isinstance(seq, int) else int(str(seq) or 0),
                role=row["role"] if isinstance(row.get("role"), str) else "assistant",
                agent_id=row["agent_id"] if isinstance(row.get("agent_id"), str) else None,
                title=row["title"] if isinstance(row.get("title"), str) else None,
                message_id=row["message_id"] if isinstance(row.get("message_id"), str) else None,
                excerpt=row["excerpt"] if isinstance(row.get("excerpt"), str) else "",
                score=row["score"] if isinstance(row.get("score"), (int, float)) else None,
            ))
        next_cursor = data.get("next_cursor")
        return cls(hits,
                   next_cursor if isinstance(next_cursor, str) else None,
                   data.get("has_more") is True)


@dataclass
class SessionMessagePage:
    items: list[SessionMessage]
    next_cursor: str | None = None
    has_more: bool = False
    head_seq: int | None = None
    import_outcome: dict[str, Any] | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionMessagePage":
        if (not isinstance(data, dict) or not isinstance(data.get("items"), list)
                or type(data.get("has_more")) is not bool
                or not (data.get("next_cursor") is None or isinstance(data["next_cursor"], str))
                or (data["has_more"] and not data.get("next_cursor"))):
            raise ValueError("Invalid session message page")
        return cls(items=[SessionMessage.from_dict(row) for row in data["items"]],
                   next_cursor=data.get("next_cursor"), has_more=data["has_more"],
                   head_seq=data.get("head_seq"), import_outcome=deepcopy(data.get("import_outcome")))


@dataclass
class SessionMessageEvent:
    type: str
    session_id: str
    message: SessionMessage

    @property
    def artifact_revision(self) -> ArtifactRevision | None:
        if self.type != "sessionMessage" or self.session_id != self.message.session_id:
            return None
        return self.message.artifact_revision

    @property
    def artifact_resolution(self) -> ArtifactResolutionEvent | None:
        if self.type != "sessionMessage" or self.session_id != self.message.session_id:
            return None
        return self.message.artifact_resolution


def _parse_session_setup(setup: Any) -> dict[str, Any]:
    if not isinstance(setup, dict) or not isinstance(setup.get("mcpServers"), list):
        raise ValueError("Invalid session setup: expected an object with mcpServers")
    parsed = schema.NewSessionRequest.model_validate(setup)
    # Upstream's forward-compatible parser drops invalid list entries. Recovery
    # must preserve the entire intended list or fail, never silently shorten it.
    if len(parsed.mcp_servers) != len(setup["mcpServers"]):
        raise ValueError("Invalid session setup MCP server entry")
    return deepcopy(setup)


@dataclass
class SessionSetup:
    """Platform-retained standard ACP setup for one session/agent pair."""

    session_id: str
    agent_id: str
    setup: dict[str, Any] | None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionSetup":
        if (not isinstance(data, dict)
                or not isinstance(data.get("session_id"), str)
                or not isinstance(data.get("agent_id"), str)
                or "setup" not in data):
            raise ValueError("Invalid session setup response")
        setup = data["setup"]
        if setup is not None:
            setup = _parse_session_setup(setup)
        return cls(data["session_id"], data["agent_id"], setup)


@dataclass(frozen=True)
class SessionGoal:
    """One current objective. The private envelope stays opaque."""
    session_id: str
    goal: str | dict[str, Any] | None
    goal_active: bool
    private: bool
    stale: bool
    can_edit: bool

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionGoal":
        if (not isinstance(data.get("sessionId"), str)
                or any(type(data.get(k)) is not bool for k in ("goalActive", "private", "stale", "canEdit"))
                or "goal" not in data or (data["goal"] is None and data["goalActive"])
                or (data["goal"] is not None and (data["stale"] or not isinstance(
                    data["goal"], dict if data["private"] else str)))):
            raise ValueError("Invalid conversation goal")
        return cls(data["sessionId"], data["goal"], data["goalActive"], data["private"], data["stale"], data["canEdit"])


@dataclass
class SessionRecord:
    id: str
    source: str | None = None
    summary_text: str | None = None
    summary_keywords: list[str] = field(default_factory=list)
    created_at: str | None = None
    updated_at: str | None = None
    participants: list[dict[str, Any]] = field(default_factory=list)
    import_outcome: dict[str, Any] | None = None
    last_message_id: str | None = None
    message_count: int | None = None
    head_seq: int | None = None
    receipts: list[dict[str, Any]] = field(default_factory=list)
    agent_state: str | None = None  # computed per request ("live"|"archived"|"deleted"); None on old servers
    external_url: str | None = None  # opaque external reference, independent of source
    meta: dict[str, Any] = field(default_factory=dict)
    mode: str | None = None
    private: bool | None = None  # Unknown on older servers.

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionRecord":
        agent_state = data.get("agentState", data.get("agent_state"))
        return cls(
            id=str(data["id"]),
            meta=deepcopy(data.get("meta", {})),
            mode=data.get("mode"),
            source=data.get("source") if isinstance(data.get("source"), str) else None,
            external_url=data.get("external_url"),
            summary_text=data.get("summary_text"),
            summary_keywords=list(data.get("summary_keywords") or []),
            created_at=data.get("created_at"),
            updated_at=data.get("updated_at"),
            participants=list(data.get("participants") or []),
            import_outcome=data.get("import_outcome") if isinstance(data.get("import_outcome"), dict) else None,
            last_message_id=data.get("last_message_id"),
            message_count=data.get("message_count"),
            head_seq=data.get("head_seq"),
            receipts=list(data.get("receipts") or []),
            agent_state=agent_state if isinstance(agent_state, str) else None,
            private=data.get("private") if isinstance(data.get("private"), bool) else None,
        )


@dataclass
class SessionPage:
    items: list[SessionRecord]
    next_cursor: str | None = None
    has_more: bool = False

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionPage":
        return cls(
            items=[SessionRecord.from_dict(row) for row in data.get("items", [])],
            next_cursor=data.get("next_cursor"),
            has_more=data.get("has_more") is True,
        )


@dataclass
class RoomParticipant:
    kind: Literal["user", "agent"]
    id: str
    role: Literal["owner", "user", "agent"]
    handle: str
    name: str


@dataclass
class RoomParticipants:
    room_url: str
    participants: list[RoomParticipant]

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "RoomParticipants":
        if (not isinstance(data, dict) or not isinstance(data.get("roomUrl"), str)
                or not data["roomUrl"].strip() or not isinstance(data.get("participants"), list)):
            raise ValueError("Invalid Room participants")
        participants = []
        for row in data["participants"]:
            if (not isinstance(row, dict)
                    or (row.get("kind"), row.get("role")) not in (("user", "owner"), ("user", "user"), ("agent", "agent"))
                    or not isinstance(row.get("id"), str) or not row["id"].strip()
                    or not isinstance(row.get("handle"), str) or not row["handle"].strip()
                    or not isinstance(row.get("name"), str)):
                raise ValueError("Invalid Room participant")
            participants.append(RoomParticipant(kind=row["kind"], id=row["id"], role=row["role"],
                                                handle=row["handle"], name=row["name"]))
        return cls(room_url=data["roomUrl"], participants=participants)


@dataclass
class RoomAgent:
    """One verified agent roster entry on a room read."""

    agent_id: str
    name: str
    internal_session_id: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "RoomAgent":
        internal_session_id = data.get("internal_session_id")
        if (not isinstance(data, dict)
                or not isinstance(data.get("agent_id"), str)
                or not isinstance(data.get("name"), str)
                or not (internal_session_id is None or isinstance(internal_session_id, str))):
            raise ValueError("Invalid room agent entry")
        return cls(data["agent_id"], data["name"], internal_session_id)


@dataclass
class RoomUser:
    user_id: str
    name: str
    role: str


def _room_brief_from_wire(data: dict[str, Any]) -> dict[str, Any]:
    """Keep Markdown independent of the legacy compatibility projection."""
    if not isinstance(data, dict):
        raise ValueError("Invalid room record response")
    if "prompt_conflict" in data and not isinstance(data["prompt_conflict"], bool):
        raise ValueError("Invalid room prompt conflict")
    if "rules" in data and not isinstance(data["rules"], list):
        raise ValueError("Invalid room record response")
    _check_room_settings(data, read=True)
    return {"purpose": "", "style": "", "rules": [], **data}


@dataclass
class RoomRecord:
    """Explicit multiparty room (docs/MULTIPARTY.md) as the product API reads it.

    ``agent_turn_limit`` is the effective per-epoch allowance the backend
    enforces (product default 25); ``configured_agent_turn_limit`` preserves
    the explicit configuration and is ``None`` when the default is in force.
    """

    id: str
    room_id: str
    session_id: str
    kind: str = "room"
    title: str | None = None
    purpose: str = ""
    style: str = ""
    rules: list[str] = field(default_factory=list)
    owner_id: str = ""
    users: list[RoomUser] = field(default_factory=list)
    configured_token_limit: int | None = None
    agents: list[RoomAgent] = field(default_factory=list)
    token_limit: int | None = None
    agent_turn_limit: int = 25
    configured_agent_turn_limit: int | None = None
    status: str = "live"
    setup_revision: int = 0
    created_at: str | None = None
    updated_at: str | None = None
    prompt: str | None = None
    prompt_conflict: bool | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "RoomRecord":
        if isinstance(data, dict) and "prompt" not in data and not {"purpose", "style", "rules"} <= data.keys():
            raise ValueError("Invalid room record response")
        data = _room_brief_from_wire(data)
        rules = data.get("rules") if isinstance(data, dict) else None
        agents = data.get("agents") if isinstance(data, dict) else None
        token_limit = data.get("token_limit") if isinstance(data, dict) else None
        agent_turn_limit = data.get("agent_turn_limit") if isinstance(data, dict) else None
        configured = data.get("configured_agent_turn_limit") if isinstance(data, dict) else None
        setup_revision = data.get("setup_revision") if isinstance(data, dict) else None
        if (not isinstance(data, dict)
                or not isinstance(data.get("id"), str)
                or data.get("kind") != "room"
                or not isinstance(data.get("owner_id"), str)
                or not isinstance(data.get("status"), str)
                or not (isinstance(rules, list) and all(isinstance(rule, str) for rule in rules))
                or not (isinstance(agents, list))
                or not (token_limit is None or (isinstance(token_limit, int) and not isinstance(token_limit, bool)))
                or not (isinstance(agent_turn_limit, int) and not isinstance(agent_turn_limit, bool))
                or not (configured is None or (isinstance(configured, int) and not isinstance(configured, bool)))
                or not (isinstance(setup_revision, int) and not isinstance(setup_revision, bool))):
            raise ValueError("Invalid room record response")
        if (data.get("session_id") != data["id"] or not isinstance(data.get("room_id"), str)
                or data["room_id"] == data["id"] or agent_turn_limit < 0
                or not isinstance(data.get("users"), list)
                or any(not isinstance(u, dict) or not isinstance(u.get("user_id"), str)
                       or not isinstance(u.get("name"), str) or u.get("role") not in ("owner", "user") for u in data["users"])
                or any(k not in data or (data[k] is not None and (type(data[k]) is not int or data[k] < 0))
                       for k in ("configured_token_limit", "configured_agent_turn_limit", "token_limit"))):
            raise ValueError("Invalid room record response")
        title = data.get("title")
        purpose = data.get("purpose")
        style = data.get("style")
        created_at = data.get("created_at")
        updated_at = data.get("updated_at")
        if not all(value is None or isinstance(value, str) for value in (title, created_at, updated_at)) \
                or not isinstance(purpose, str) or not isinstance(style, str):
            raise ValueError("Invalid room record response")
        return cls(
            id=data["id"], room_id=data["room_id"], session_id=data["session_id"],
            kind="room",
            prompt=data.get("prompt"),
            prompt_conflict=data.get("prompt_conflict"),
            title=title,
            purpose=purpose,
            style=style,
            rules=list(rules),
            owner_id=data["owner_id"],
            users=[RoomUser(**u) for u in data["users"]],
            configured_token_limit=data["configured_token_limit"],
            agents=[RoomAgent.from_dict(agent) for agent in agents],
            token_limit=token_limit,
            agent_turn_limit=agent_turn_limit,
            configured_agent_turn_limit=configured,
            status=data["status"],
            setup_revision=setup_revision,
            created_at=created_at,
            updated_at=updated_at,
        )


@dataclass
class RoomMessage:
    """One canonical room message committed by the authenticated owner."""

    session_id: str
    message_id: str
    seq: int
    epoch_id: str
    sender_id: str
    sender_kind: str
    sender_name: str
    body: str
    reply_to: str | None = None
    mentions: list[str] = field(default_factory=list)
    created_at: str | None = None
    fanout: dict[str, bool] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "RoomMessage":
        fanout = data.get("fanout") if isinstance(data, dict) else None
        seq = data.get("seq") if isinstance(data, dict) else None
        reply_to = data.get("reply_to") if isinstance(data, dict) else None
        created_at = data.get("created_at") if isinstance(data, dict) else None
        mentions = data.get("mentions") if isinstance(data, dict) else None
        if (not isinstance(data, dict)
                or not isinstance(data.get("session_id"), str)
                or not isinstance(data.get("message_id"), str)
                or not (isinstance(seq, int) and not isinstance(seq, bool))
                or not isinstance(data.get("epoch_id"), str)
                or not isinstance(data.get("sender_id"), str)
                or not isinstance(data.get("sender_kind"), str)
                or not isinstance(data.get("sender_name"), str)
                or not isinstance(data.get("body"), str)
                or not (reply_to is None or isinstance(reply_to, str))
                or not (mentions is None or (isinstance(mentions, list)
                        and all(isinstance(mention, str) for mention in mentions)))
                or not (created_at is None or isinstance(created_at, str))
                or not (isinstance(fanout, dict)
                        and all(isinstance(key, str) and isinstance(value, bool)
                                for key, value in fanout.items()))):
            raise ValueError("Invalid room message response")
        return cls(
            session_id=data["session_id"],
            message_id=data["message_id"],
            seq=seq,
            epoch_id=data["epoch_id"],
            sender_id=data["sender_id"],
            sender_kind=data["sender_kind"],
            sender_name=data["sender_name"],
            body=data["body"],
            reply_to=reply_to,
            mentions=list(mentions or []),
            created_at=created_at,
            fanout=dict(fanout),
        )


@dataclass
class RoomAttachmentDelivery:
    """Per-agent delivery evidence for one room attachment upload."""

    agent_id: str
    delivered: bool
    reason: str | None


@dataclass
class RoomAttachment:
    """One uploaded room attachment with the backend's per-agent delivery report."""

    attachment_id: str
    name: str
    mime_type: str
    size: int
    deliveries: list[RoomAttachmentDelivery]

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "RoomAttachment":
        def invalid() -> ValueError:
            return ValueError("Invalid room attachment response")

        size = data.get("size") if isinstance(data, dict) else None
        deliveries = data.get("deliveries") if isinstance(data, dict) else None
        if (not isinstance(size, int) or isinstance(size, bool) or size < 0
                or not isinstance(deliveries, list)):
            raise invalid()
        parsed: list[RoomAttachmentDelivery] = []
        for entry in deliveries:
            if not isinstance(entry, dict):
                raise invalid()
            agent_id = entry.get("agent_id")
            reason = entry.get("reason")
            if (not isinstance(agent_id, str) or type(entry.get("delivered")) is not bool
                    or not (reason is None or isinstance(reason, str))):
                raise invalid()
            parsed.append(RoomAttachmentDelivery(agent_id, entry["delivered"], reason))
        attachment_id = data.get("attachment_id") if isinstance(data, dict) else None
        name = data.get("name") if isinstance(data, dict) else None
        mime_type = data.get("mime_type") if isinstance(data, dict) else None
        if (not isinstance(attachment_id, str) or not isinstance(name, str)
                or not isinstance(mime_type, str)):
            raise invalid()
        return cls(attachment_id, name, mime_type, size, parsed)


@dataclass
class RoomReaction:
    """The room reactions endpoints reply with the message's refreshed session
    reaction metadata, in the same shape as session messages."""

    message_id: str
    meta: SessionMessageMeta

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "RoomReaction":
        def invalid() -> ValueError:
            return ValueError("Invalid room reaction response")

        if not isinstance(data, dict) or not isinstance(data.get("message_id"), str):
            raise invalid()
        try:
            meta = session_message_meta_from_wire(data.get("meta"))
        except SessionReactionError as exc:
            raise invalid() from exc
        return cls(data["message_id"], meta)
