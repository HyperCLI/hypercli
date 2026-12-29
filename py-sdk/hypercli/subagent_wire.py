"""Strict product display records. These are never sent to the ACP peer."""

from __future__ import annotations

import re
from datetime import datetime
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    TypeAdapter,
    ValidationError,
    ValidationInfo,
    field_validator,
    model_validator,
)
from pydantic.alias_generators import to_camel

Id = Annotated[str, Field(min_length=1)]
Number = Annotated[int, Field(ge=0, le=2**53 - 1)]
Coverage = Literal["complete", "partial", "unavailable"]
ErrorCode = Literal[
    "invalid_request",
    "denied",
    "not_found",
    "unsupported",
    "unavailable",
    "resync_required",
    "revoked",
]
ToolStatus = Literal["pending", "in_progress", "completed", "failed"]


class SubagentError(Exception):
    """Sanitized, correlated observer error, without peer payloads or credentials."""

    def __init__(self, code: ErrorCode):
        self.code = code
        super().__init__(code)


class _Record(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, extra="forbid", strict=True, frozen=True)


class Child(_Record):
    child_id: Id
    parent_child_id: Id | None = None
    name: str | None = None


def _summary(text: str, limit: int = 1024):
    if not text.strip() or len(text.encode()) > limit:
        raise ValueError
    return text


class Assignment(_Record):
    parent_session_id: Id
    description: str | None = None

    @field_validator("description")
    @classmethod
    def _description(cls, value):
        if value is None:
            raise ValueError
        return _summary(value)


class Action(_Record):
    kind: Literal["command", "file", "tool"]
    summary: str

    @field_validator("summary")
    @classmethod
    def _summary_text(cls, value):
        return _summary(value)


def _history(record, info: ValidationInfo, fields: set[str]):
    present = record.model_fields_set & fields
    if info.context is True:
        if record.order is None or any(getattr(record, name) is None for name in present):
            raise ValueError
    elif present:
        raise ValueError


class Run(_Record):
    run_id: Id
    order: Number | None = None
    assignment: Assignment | None = None
    revision: Number
    state: Literal["running", "requires_action", "idle", "unknown"]
    stop_reason: (
        Literal["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled", "error"]
        | None
    ) = None
    started_at: datetime | None = None
    ended_at: datetime | None = None
    activity: str | None = None
    result_preview: str | None = None
    model: str | None = None
    effort: str | None = None

    @model_validator(mode="after")
    def _ordered(self, info: ValidationInfo):
        _history(self, info, {"order", "assignment"})
        return self

    @field_validator("started_at", "ended_at", mode="before")
    @classmethod
    def _time(cls, value):
        if value is None:
            return None
        if not isinstance(value, str) or not re.fullmatch(
            r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)",
            value,
        ):
            raise ValueError
        stamp = datetime.fromisoformat(
            value.removesuffix("Z") + ("+00:00" if value.endswith("Z") else "")
        )
        if stamp.tzinfo is None:
            raise ValueError
        return stamp


class Text(_Record):
    type: Literal["text"]
    text: str


class AgentChunk(_Record):
    session_update: Literal["agent_message_chunk"]
    message_id: str | None = None
    content: Text


class Tool(_Record):
    session_update: Literal["tool_call"]
    tool_call_id: Id
    title: str
    status: ToolStatus | None = None


class ToolPatch(_Record):
    session_update: Literal["tool_call_update"]
    tool_call_id: Id
    title: str | None = None
    status: ToolStatus | None = None


class Directed(_Record):
    session_update: Literal["session_message"]
    message_id: Id
    sender_session_id: Id
    recipient_session_id: Id
    sender_message_id: str | None = None
    recipient_message_id: str | None = None
    content: list[Text]


class DirectedChunk(_Record):
    session_update: Literal["session_message_chunk"]
    message_id: Id
    content: Text


class PlanEntry(_Record):
    content: str
    priority: Literal["low", "medium", "high"]
    status: Literal["pending", "in_progress", "completed"]


class Plan(_Record):
    session_update: Literal["plan"]
    entries: list[PlanEntry]


class Params(_Record):
    session_id: Id
    update: Annotated[
        AgentChunk | Tool | ToolPatch | Directed | DirectedChunk | Plan,
        Field(discriminator="session_update"),
    ]


class Display(_Record):
    type: Literal["session/update"]
    params: Params


class Row(_Record):
    seq: Number
    order: Number | None = None
    phase: Literal["progress", "final"] | None = None
    action: Action | None = None
    result: str | None = None
    exit_code: int | None = Field(default=None, ge=-(2**31), lt=2**31)
    run_id: Id
    item_id: Id
    revision: Number
    acp: Display

    @model_validator(mode="after")
    def _evidence(self, info: ValidationInfo):
        _history(self, info, {"order", "phase", "action", "result", "exit_code"})
        update = self.acp.params.update
        if self.phase and not isinstance(update, AgentChunk):
            raise ValueError
        outcome = self.exit_code is not None or self.result is not None
        if self.action or outcome:
            if not isinstance(update, Tool):
                raise ValueError
            if outcome and update.status not in ("completed", "failed") and not (
                update.status is None and update.title.endswith(" · interrupted")
            ):
                raise ValueError
            if self.exit_code is not None and update.title.split(" · ")[0] not in ("Command", "Read file"):
                raise ValueError
        if self.result is not None:
            _summary(self.result, 4096)
        return self


class _Page(_Record):
    request_id: Id
    next_cursor: Id | None = None
    has_more: bool

    @model_validator(mode="after")
    def _pagination(self):
        if self.has_more != (self.next_cursor is not None):
            raise ValueError
        return self


class ListResult(_Page):
    type: Literal["subagentListResult"]
    items: list[Child]
    coverage: Coverage | None = None
    arrival_child_id: Id | None = None

    @model_validator(mode="after")
    def _coverage(self):
        if "coverage" in self.model_fields_set and self.coverage is None:
            raise ValueError
        if "arrival_child_id" in self.model_fields_set and (
            self.coverage not in (None, "complete")
            or not any(c.child_id == self.arrival_child_id for c in self.items)
        ):
            raise ValueError
        return self


class ReadResult(_Page, Run):
    type: Literal["subagentReadResult"]
    child_id: Id
    as_of: Id
    previous_runs: list[Run]


class TailResult(_Page):
    type: Literal["subagentTailResult"]
    as_of: Id
    items: list[Row]
    coverage: Coverage

    @model_validator(mode="after")
    def _descending(self):
        if any(a.seq <= b.seq for a, b in zip(self.items, self.items[1:])):
            raise ValueError
        return self


class Subscribed(_Record):
    type: Literal["subagentSubscribed"]
    request_id: Id
    subscription_id: Id
    position: Id


class Unsubscribed(_Record):
    type: Literal["subagentUnsubscribed"]
    request_id: Id
    subscription_id: Id


class _Event(_Record):
    type: Literal["subagentEvent"]
    subscription_id: Id
    previous_position: Id
    position: Id


class Summary(Child):
    state: Literal["running", "requires_action", "idle", "unknown"]
    activity: str | None = None
    stop_reason: Literal["end_turn", "error", "cancelled"] | None = None


class RosterEvent(_Event):
    roster: list[Summary] = Field(max_length=256)
    coverage: Literal["complete", "partial"]
    arrival_child_id: Id | None = None

    @model_validator(mode="after")
    def _tree(self):
        known = set()
        for row in self.roster:
            if row.child_id in known or (row.parent_child_id and row.parent_child_id not in known):
                raise ValueError
            if row.stop_reason and row.state != "idle":
                raise ValueError
            known.add(row.child_id)
        if self.arrival_child_id and (
            self.coverage != "complete" or self.arrival_child_id not in known
        ):
            raise ValueError
        return self


class ItemEvent(_Event):
    item: Row


class StatusEvent(_Event):
    current_run_id: Id
    status: Run


class RequestError(_Record):
    type: Literal["subagentError"]
    request_id: Id
    code: ErrorCode


class WatchError(_Record):
    type: Literal["subagentError"]
    subscription_id: Id
    code: ErrorCode


Event = ItemEvent | StatusEvent
Frame = (
    ListResult
    | ReadResult
    | TailResult
    | Subscribed
    | Unsubscribed
    | Event
    | RosterEvent
    | RequestError
    | WatchError
)
_frames = TypeAdapter(Frame)


def decode_frame(data: object, *, history: bool = False) -> Frame:
    try:
        return _frames.validate_python(data, context=history)
    except ValidationError:
        raise SubagentError("invalid_request") from None
