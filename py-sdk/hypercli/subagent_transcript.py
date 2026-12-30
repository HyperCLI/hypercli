"""One child, pinned historical pages and a contiguous stream across runs."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass

from .subagent_wire import (
    AgentChunk,
    Coverage,
    Directed,
    DirectedChunk,
    ErrorCode,
    Event,
    ItemEvent,
    ReadResult,
    Row,
    Run,
    SubagentError,
    TailResult,
    Tool,
    ToolPatch,
)


def _require(ok):
    if not ok:
        raise SubagentError("resync_required")


def _fold(base: Row | None, row: Row) -> Row:
    previous = base.acp.params.update if base else None
    update = row.acp.params.update
    contiguous = base and base.revision + 1 == row.revision
    if isinstance(update, ToolPatch):
        _require(
            contiguous
            and isinstance(previous, Tool)
            and previous.tool_call_id == update.tool_call_id
        )
        update = previous.model_copy(
            update=update.model_dump(exclude_none=True, include={"title", "status"})
        )
    elif isinstance(update, DirectedChunk):
        _require(
            contiguous
            and isinstance(previous, Directed)
            and previous.message_id == update.message_id
        )
        update = previous.model_copy(update={"content": [*previous.content, update.content]})
    elif isinstance(update, AgentChunk) and base:
        _require(
            contiguous
            and isinstance(previous, AgentChunk)
            and (
                not previous.message_id
                or not update.message_id
                or previous.message_id == update.message_id
            )
        )
        content = update.content.model_copy(
            update={"text": previous.content.text + update.content.text}
        )
        update = update.model_copy(
            update={"message_id": update.message_id or previous.message_id, "content": content}
        )
    else:
        _require(not base or (type(previous) is type(update) and base.revision < row.revision))
        return row
    params = row.acp.params.model_copy(update={"update": update})
    return row.model_copy(update={"acp": row.acp.model_copy(update={"params": params})})


@dataclass(frozen=True)
class TranscriptSnapshot:
    child_id: str
    position: str
    current_run_id: str
    coverage: Coverage | None
    runs: dict[str, Run]
    items: list[Row]


class SubagentTranscript:
    """Attach before starting an unfiltered Tail. Resume only from matching cached state."""

    def __init__(self, read: ReadResult):
        self.child_id = read.child_id
        self._position = self._read = read.as_of
        self._current = read.run_id
        self._history = read.order is not None
        self._run_slots: dict[int, str] = {}
        self._item_slots: dict[int, tuple[str, str]] = {}
        self._tail: str | None = None
        self._coverage: Coverage | None = None
        self._runs: dict[str, Run] = {}
        self._rows: dict[int, Row] = {}
        self._items: dict[tuple[str, str], Row] = {}
        self._buffer: list[Event] = []
        self._error: ErrorCode | None = None
        self.merge_read(read)

    @property
    def position(self) -> str:
        if self._error:
            raise SubagentError(self._error)
        return self._position

    def snapshot(self) -> TranscriptSnapshot:
        runs = self._runs
        items = list(self._items.values())
        if self._history:
            runs = dict(sorted(runs.items(), key=lambda pair: pair[1].order))
            items.sort(key=lambda row: row.order)
        return deepcopy(
            TranscriptSnapshot(
                self.child_id,
                self.position,
                self._current,
                self._coverage,
                runs,
                items,
            )
        )

    def invalidate(self, code: ErrorCode):
        self._error = code
        self._runs.clear()
        self._rows.clear()
        self._items.clear()
        self._buffer.clear()
        self._run_slots.clear()
        self._item_slots.clear()

    def _record_run(self, run: Run):
        old = self._runs.get(run.run_id)
        _require(self._history == (run.order is not None))
        if run.order is not None:
            _require(self._run_slots.setdefault(run.order, run.run_id) == run.run_id)
            _require(not old or (old.order == run.order and (old.revision != run.revision or old == run)))
        if old is None or old.revision < run.revision:
            self._runs[run.run_id] = run

    def merge_read(self, page: ReadResult):
        if self._error:
            raise SubagentError(self._error)
        if page.child_id != self.child_id or page.as_of != self._read:
            self.invalidate("resync_required")
            raise SubagentError("resync_required")
        try:
            self._record_run(Run.model_construct(**{k: getattr(page, k) for k in Run.model_fields}))
            for run in page.previous_runs:
                self._record_run(run)
        except SubagentError:
            self.invalidate("resync_required")
            raise

    def _record(self, row: Row) -> bool:
        _require(row.acp.params.session_id == self.child_id)
        _require(self._history == (row.order is not None))
        prior = self._rows.get(row.seq)
        if prior:
            _require(row == prior)
            return False
        if row.order is not None:
            key = (row.run_id, row.item_id)
            _require(self._item_slots.setdefault(row.order, key) == key)
        self._rows[row.seq] = row
        return True

    def _append(self, row: Row):
        key = (row.run_id, row.item_id)
        if row.order is not None:
            _require(key not in self._items or self._items[key].order == row.order)
        base = self._items.get(key)
        folded = _fold(base, row)
        if base and self._history:
            retained = {}
            for name in ("action", "result", "exit_code", "phase"):
                old = getattr(base, name)
                if old is not None:
                    _require(getattr(row, name) in (None, old))
                    retained[name] = old
            if base.result is not None or base.exit_code is not None:
                tool = folded.acp.params.update
                _require(isinstance(tool, Tool) and (
                    tool.status in ("completed", "failed")
                    or (tool.status is None and tool.title.endswith(" · interrupted"))
                ))
            folded = folded.model_copy(update=retained)
        self._items[key] = folded
        self._newest = row.seq

    def merge_tail(self, page: TailResult):
        self._merge_tail(page, defer=False)

    def _bootstrap_tail(self, page: TailResult):
        self._merge_tail(page, defer=page.has_more)

    def _merge_tail(self, page: TailResult, *, defer: bool):
        if self._error:
            raise SubagentError(self._error)
        try:
            _require(self._tail is None or page.as_of == self._tail)
            if self._history:
                _require(page.as_of == self._read and self._coverage in (None, page.coverage))
            self._coverage = page.coverage
            for item in page.items:
                self._record(item.model_copy(deep=True))
            # During ordered bootstrap every page is checked against Read.
            # Leave _tail unset so live changes stay buffered until the one
            # chronological fold, including revisions of still-unseen items.
            if defer:
                return
            self._tail = page.as_of
            self._items.clear()
            self._newest = -1
            for seq in sorted(self._rows):
                self._append(self._rows[seq])
            events, self._buffer = self._buffer, []
            for event in events:
                self.apply(event)
        except SubagentError:
            self.invalidate("resync_required")
            raise

    def apply(self, event: Event):
        try:
            position = self._buffer[-1].position if self._buffer else self.position
            if position == event.position:
                return
            _require(position == event.previous_position)
            if self._tail is None:
                _require(len(self._buffer) < 1024)
                self._buffer.append(event)
                return
            if isinstance(event, ItemEvent):
                if self._record(event.item):
                    _require(event.item.seq > self._newest)
                    self._append(event.item)
            else:
                if self._history and event.current_run_id != self._current:
                    _require(event.status.run_id == event.current_run_id and event.status.order is not None
                             and event.status.order > self._runs[self._current].order)
                self._record_run(event.status)
                self._current = event.current_run_id
            self._position = event.position
        except SubagentError as exc:
            self.invalidate(exc.code)
            raise
