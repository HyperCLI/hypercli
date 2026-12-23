import json
from datetime import datetime, timezone
from pathlib import Path

import httpx
import pytest

from hypercli import RunnerAvatar, RunnerDeleteIncomplete, RunnersAPI, RunnerUiMeta
from hypercli.http import APIError
from hypercli.runners import _derive_runners_base

F = json.loads((Path(__file__).parents[2] / "rs-sdk/tests/fixtures/runner_registration.json").read_text())
ID, BASE = F["runner_id"], F["base"]
PRIVATE_ID = F["private"]["runner_id"]
SENTINEL = "T_FAKE.928+"
ROW = {**BASE, **F["presence"]}
URL = "https://agents.invalid/prefix/agents/runners"


@pytest.fixture
def registry(monkeypatch):
    calls = []
    replies = []

    def request(client, method, url, **kwargs):
        assert not client.follow_redirects
        assert kwargs["headers"]["Authorization"] == f"Bearer {SENTINEL}"
        calls.append((method, url, kwargs.get("json")))
        status, body = replies.pop(0)
        if not status:
            raise httpx.ReadError("lost reply")
        if isinstance(body, bytes):
            return httpx.Response(status, content=body, request=httpx.Request(method, url))
        return httpx.Response(status, json=body, request=httpx.Request(method, url))

    monkeypatch.setattr(httpx.Client, "request", request)
    return RunnersAPI(SENTINEL, agents_api_base="https://agents.invalid/prefix/agents"), calls, replies


def test_base(monkeypatch):
    monkeypatch.setenv("HYPER_RUNNERS_API_BASE", "https://stale.invalid")
    assert _derive_runners_base(URL) == _derive_runners_base(URL[:-8]) == URL


def test_registration(registry):
    api, calls, replies = registry
    for opts in ({}, {"runner_id": ID}, {"private": True}, {"private": True, "runner_id": PRIVATE_ID}):
        response = {**BASE, "runner_id": PRIVATE_ID, "tags": F["private"]["tags"]} if opts.get("private") else BASE
        replies.append((200, response))
        row = api.register(**F["request"], **opts)
        assert row.runner_id == response["runner_id"] and row.tags == response["tags"]
        assert row.connected is None and row.private is None
        assert calls.pop() == ("POST", URL, {**F["request"], **opts})


def test_inventory(registry):
    api, calls, replies = registry
    private = {**ROW, **F["private"]}
    replies.extend([(200, [{**ROW, "tags": ["private"], "kind": "future"}, private]),
                    (200, {**private, "pairing_eligible": True}), (200, [])])
    public, enrolled = api.list()
    assert public.kind == "future" and public.private is None
    assert public.created_at == datetime(2026, 9, 1, 10, tzinfo=timezone.utc)
    assert enrolled.enrolled is False and enrolled.pairing_eligible is None
    assert public.runner_id != enrolled.runner_id
    assert api.get(PRIVATE_ID).pairing_eligible is True
    assert api.list() == []
    assert calls == [("GET", URL, None), ("GET", f"{URL}/{PRIVATE_ID}", None), ("GET", URL, None)]


def test_agent_placement_capability(registry):
    api, _, replies = registry
    ready = {**ROW, **F["private"], "enrolled": True, "ready": True, "agent_placement": True}
    replies.extend([(200, [ready]), (200, [{**ready, "enrolled": False}])])
    assert api.list()[0].agent_placement is True
    with pytest.raises(ValueError):
        api.list()


def test_patch(registry):
    api, calls, replies = registry
    for body in [{}, {"ui": None}, {"ui": {}}, F["patch"], {"ui": {"avatar": None}},
                 {"ui": {"avatar": {"image": "img"}}}]:
        replies.append((200, {**BASE, "meta": body if body.get("ui") else {}}))
        row = api.update(ID, **body)
        assert row.connected is None
        assert calls.pop() == ("PATCH", f"{URL}/{ID}", body)
        if body == F["patch"]:
            assert row.meta.ui.avatar.icon_index == 0 and row.meta.ui.description == "Build box"
    for ui, expected in [
        (RunnerUiMeta(), {}),
        (RunnerUiMeta(display_name="New name"), {"display_name": "New name"}),
        (RunnerUiMeta(display_name=None, avatar=RunnerAvatar(icon_index=0)),
         {"display_name": None, "avatar": {"icon_index": 0}}),
    ]:
        replies.append((200, BASE))
        api.update(ID, ui=ui)
        assert calls.pop() == ("PATCH", f"{URL}/{ID}", {"ui": expected})


def test_update_accepts_only_keyword_ui_and_known_fields(registry):
    api, calls, _ = registry
    with pytest.raises(TypeError):
        api.update(ID, {})
    for field in ("display_name", "description", "avatar"):
        with pytest.raises(TypeError):
            api.update(ID, **{field: None})
    for ui in ({"displayName": "box"}, {"avatar": {"iconIndex": 1}}):
        with pytest.raises(ValueError):
            api.update(ID, ui=ui)
        with pytest.raises(ValueError):
            RunnerUiMeta(**ui)
    assert not calls


def test_unknown_ui_response_fields_are_ignored(registry):
    api, _, replies = registry
    ui = {"future": True, "avatar": {"future": True, "icon_index": 0}}
    replies.append((200, {**ROW, "meta": {"ui": ui}}))
    assert api.get(ID).meta.ui.model_dump(exclude_unset=True) == {"avatar": {"icon_index": 0}}


def test_update_revalidates_mutated_ui_and_avatar_before_patch(registry):
    api, calls, _ = registry
    ui = RunnerUiMeta(avatar=RunnerAvatar(icon_index=0))
    ui.avatar.icon_index = True
    renamed = RunnerUiMeta(display_name="box")
    renamed.display_name = 42
    for patch in [ui, {"avatar": ui.avatar}, {"avatar": {"icon_index": True}}, renamed]:
        with pytest.raises(ValueError, match="Invalid runner registry data"):
            api.update(ID, ui=patch)
    assert not calls


def test_delete(registry):
    api, calls, replies = registry
    replies.extend([(409, F["live"]), (409, F["partial"]), (200, F["deleted"])])
    with pytest.raises(APIError, match="live control socket"):
        api.delete(ID)
    with pytest.raises(RunnerDeleteIncomplete) as exc:
        api.delete(ID)
    assert exc.value.status_code == 409
    assert exc.value.receipt.deleted_agents == F["deleted"]["deleted_agents"]
    assert exc.value.receipt.remaining_agents[1].reason == "Agent delete did not complete"
    assert api.delete(ID).assignments_removed == 2
    assert calls == [("DELETE", f"{URL}/{ID}", None)] * 3
    replies.append((409, {"detail": {**F["partial"]["detail"], "deleted_agents": []}}))
    with pytest.raises(RunnerDeleteIncomplete) as exc:
        api.delete(ID)
    assert exc.value.receipt.deleted_agents == []
    replies.append((409, {"detail": {**F["partial"]["detail"], "remaining_agents": []}}))
    with pytest.raises(APIError) as malformed:
        api.delete(ID)
    assert not isinstance(malformed.value, RunnerDeleteIncomplete)


@pytest.mark.parametrize("status", [0, 307, 308, 401, 403, 404, 409, 422, 429, 503])
def test_single_attempt(registry, status):
    api, calls, replies = registry
    for op in [lambda: api.register(**F["request"]), lambda: api.update(ID), lambda: api.delete(ID)]:
        replies.append((status, {"detail": SENTINEL}))
        with pytest.raises(APIError if status else httpx.ReadError) as exc:
            op()
        if status:
            assert exc.value.status_code == status and SENTINEL not in str(exc.value)
        assert len(calls) == 1
        calls.clear()


def test_malformed(registry):
    api, calls, replies = registry
    for data in [{"runners": []}, [BASE], [{**ROW, "connected": "false"}],
                 [{**ROW, "created_at": "invalid"}],
                 [{**ROW, "private": True}], [{**ROW, "pairing_eligible": False}],
                 [{**ROW, "meta": None}], [{**ROW, "connection_scope": "other"}]]:
        replies.append((200, data))
        with pytest.raises(ValueError):
            api.list()
    replies.append((200, {**ROW, **F["private"]}))
    with pytest.raises(ValueError):
        api.get(PRIVATE_ID)
    for op, data in [(api.get, {**ROW, "runner_id": BASE["owner_user_id"]}),
                     (api.update, ROW), (api.delete, {**F["deleted"], "ok": 1}),
                     (api.delete, {**F["deleted"], "assignments_removed": True}),
                     (api.delete, {**F["deleted"], "runner_id": BASE["owner_user_id"]})]:
        replies.append((200, data))
        with pytest.raises(ValueError):
            op(ID)
    for op in [lambda: api.register(**F["request"], runner_id=ID), lambda: api.update(ID)]:
        replies.append((200, {**BASE, "runner_id": BASE["owner_user_id"]}))
        with pytest.raises(ValueError):
            op()
    calls.clear()
    with pytest.raises(ValueError):
        api.delete("../x")
    assert not calls


@pytest.mark.parametrize("body", [
    SENTINEL.encode(),
    *[[{**ROW, field: SENTINEL}] for field in ("created_at", "last_seen_at", "disconnected_at", "ready")],
])
def test_invalid_response_discards_decoder_and_validation_input(registry, body):
    api, _, replies = registry
    replies.append((200, body))
    with pytest.raises(ValueError) as caught:
        api.list()
    error = caught.value
    assert type(error) is ValueError
    assert error.__context__ is error.__cause__ is None
    assert SENTINEL not in repr((str(error), error, error.args, vars(error)))


def test_delete_diagnostics_preserve_progress_without_echoing_credentials(registry):
    api, _, replies = registry
    replies.append((200, {**F["deleted"], "deleted_agents": [SENTINEL]}))
    with pytest.raises(ValueError) as invalid:
        api.delete(ID)
    assert type(invalid.value) is ValueError and invalid.value.__context__ is None
    detail = F["partial"]["detail"]
    first, second = detail["remaining_agents"]
    replies.append((409, {"detail": {
        **detail, "message": f"kept {SENTINEL}",
        "remaining_agents": [{**first, "reason": f"busy {SENTINEL}/{SENTINEL}"}, second],
    }}))
    with pytest.raises(RunnerDeleteIncomplete) as caught:
        api.delete(ID)
    error = caught.value
    assert error.__context__ is error.__cause__ is None
    assert SENTINEL not in repr((str(error), error, error.args, vars(error)))
    assert error.receipt.model_dump() == {
        **detail, "message": "kept [REDACTED]",
        "remaining_agents": [{**first, "reason": "busy [REDACTED]/[REDACTED]"}, second],
    }
