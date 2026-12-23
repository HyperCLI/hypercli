"""Session files contract and sync tests (mirror of ts-sdk session-files)."""

import hashlib
import json
import os
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from hypercli.session_files import (
    SessionFileStat,
    SessionFiles,
    resolve_modified_since,
)

SESSION = "0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92"
FIXTURE = Path(__file__).resolve().parents[2] / "rs-sdk" / "tests" / "fixtures" / "session-files-contract.json"


def sha(body: bytes) -> str:
    return hashlib.sha256(body).digest().hex()


def page(items, generation="gen-1", next_cursor=None):
    return {"items": items, "next_cursor": next_cursor, "has_more": next_cursor is not None, "generation": generation}


def stat_wire(path, body, **extra):
    file_key = "file-" + __import__("re").sub(r"\W+", "-", path)
    return {
        "session_id": SESSION,
        "file_id": file_key,
        "revision_id": f"rev-{path}",
        "path": path,
        "filename": path.split("/")[-1],
        "content_type": "application/octet-stream",
        "size_bytes": len(body),
        "sha256": hashlib.sha256(body).hexdigest(),
        "uploaded_by": {"user_id": "user-1"},
        "created_at": "2026-12-01T00:00:00Z",
        "uploaded_at": "2026-12-01T00:00:00Z",
        "published_at": "2026-12-01T00:00:00Z",
        "deleted_at": None,
        "modified_at": "2026-12-02T03:04:05Z",
        "summary": None,
        "keywords": [],
        "summary_md": None,
        "keywords_md": None,
        "summary_status": "notrun",
        "summarized_at": None,
        "tomd_status": "notrun",
        "part_count": None,
        **extra,
    }


def fake_http(get=None, post=None):
    http = MagicMock()
    http.base_url = "https://example.test/agents"
    http.api_key = "test-key"
    http.timeout = 10.0
    http.headers = {"Authorization": "Bearer test-key"}
    http.get = get or MagicMock()
    http.post = post or MagicMock()
    return http


def fake_api(http):
    api = SessionFiles(http)
    api._json = lambda method, path, expected, **kwargs: getattr(http, method)(path, **kwargs)
    return api


def test_member_url_and_failure_privacy(monkeypatch, caplog):
    import httpx
    import hypercli.session_files as sf
    url = f"https://files.dev.hypercli.com/file-content/member/{SESSION}/report.pdf?session_id={SESSION}"
    wire = stat_wire("one/two/report.pdf", b"x", member_url=url)
    stat = SessionFileStat.from_dict(wire)
    assert stat.member_url == url and url not in repr(stat)
    with pytest.raises(TypeError):
        SessionFileStat.from_dict(dict(wire, member_url=url + "&sig=private"))
    monkeypatch.setattr(sf, "request_with_retry", lambda *a, **kw: httpx.Response(403, json={"detail": url}))
    with pytest.raises(sf.APIError) as error:
        SessionFiles(fake_http()).list(SESSION, prefix="sensitive")
    assert url not in str(error.value) + caplog.text and "sensitive" not in caplog.text


def test_delete_and_tombstone_are_exact(monkeypatch):
    import httpx
    import hypercli.session_files as sf
    stamp = "2026-12-01T00:00:00Z"
    row = dict(session_id=SESSION, file_id=SESSION, path="dir/x", created_at=stamp, modified_at=stamp, deleted_at=stamp)
    calls = []

    def request(method, url, **kwargs):
        calls.append((method, url))
        return httpx.Response(200, json=row)

    monkeypatch.setattr(sf, "request_with_retry", request)
    api = SessionFiles(fake_http())
    receipt = api.delete(SESSION, SESSION)
    assert calls == [("delete", f"https://example.test/agents/sessions/{SESSION}/files/{SESSION}")]
    assert api.metadata(SESSION, file_id=SESSION) == receipt
    assert vars(receipt) == row
    row["summary"] = "private"
    with pytest.raises(TypeError):
        api.delete(SESSION, SESSION)


class TestContractFixture:
    def setup_method(self):
        self.fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.api = fake_api(fake_http(get=MagicMock(side_effect=lambda path, params=None: self.fixture["stat_example_user"])))

    def test_parses_both_fixture_stat_examples(self):
        for example, uploader in (
            (self.fixture["stat_example_user"], {"user_id": "00000000-0000-4000-8000-000000000001"}),
            (self.fixture["stat_example_agent_no_enrichment"], {"agent_id": "00000000-0000-4000-8000-000000000002"}),
        ):
            stat = SessionFileStat.from_dict(dict(example))
            assert stat.uploaded_by.user_id == uploader.get("user_id")
            assert stat.uploaded_by.agent_id == uploader.get("agent_id")
            assert stat.keywords == example["keywords"]
        user = SessionFileStat.from_dict(self.fixture["stat_example_user"])
        agent = SessionFileStat.from_dict(self.fixture["stat_example_agent_no_enrichment"])
        assert user.is_summarized is True
        assert agent.is_summarized is False
        assert agent.part_count is None
        assert agent.content_type is None

    def test_covers_exactly_the_pinned_wire_field_list(self):
        assert sorted(self.fixture["stat_example_user"].keys()) == sorted(self.fixture["stat_fields"])

    def test_listing_uses_backend_parameter_names_and_empty_generation(self):
        http = fake_http()
        http.get.return_value = self.fixture["page_example"]
        page = fake_api(http).list(SESSION, prefix="research/", summarized=True, sort="modified",
                                       desc=True, modified_since="2026-12-21T00:00:00Z",
                                       limit=1, cursor="opaque-cursor")
        assert page.items == [] and page.generation == "0" and not page.has_more
        query = self.fixture["list_params"]
        assert http.get.call_args.kwargs["params"] == {**query, "descending": "true", "summarized": "true"}

    def test_pins_the_five_state_enum_for_both_states(self):
        assert self.fixture["processing_states"] == ["notrun", "queued", "running", "errored", "done"]
        for state in self.fixture["processing_states"]:
            stat = SessionFileStat.from_dict({**self.fixture["stat_example_user"], "tomd_status": state, "summary_status": state})
            assert stat.tomd_status == state
            assert stat.summary_status == state
        for bad in ("pending", "complete", "failed", ""):
            with pytest.raises(TypeError):
                SessionFileStat.from_dict({**self.fixture["stat_example_user"], "tomd_status": bad})
            with pytest.raises(TypeError):
                SessionFileStat.from_dict({**self.fixture["stat_example_user"], "summary_status": bad})

    def test_rejects_ambiguous_uploaded_by(self):
        for bad in ({"user_id": "a", "agent_id": "b"}, {}, None, "user"):
            with pytest.raises(TypeError):
                SessionFileStat.from_dict({**self.fixture["stat_example_user"], "uploaded_by": bad})

    def test_strict_none_passthrough_and_keywords_list(self):
        base = self.fixture["stat_example_agent_no_enrichment"]
        stat = SessionFileStat.from_dict(dict(base))
        assert stat.summary is None and stat.summary_md is None and stat.keywords_md is None
        assert stat.keywords == []
        assert stat.summarized_at is None and stat.deleted_at is None
        with pytest.raises(TypeError):
            SessionFileStat.from_dict({**base, "keywords": "not-a-list"})

    def test_share_url_is_hidden_from_repr(self):
        from hypercli.session_files import SessionFileShare

        share = SessionFileShare.from_dict({"share_id": SESSION, "revision_id": "r", "part_number": None, "url": "https://files.hypercli.com/x?sig=secret", "expires_at": "2026-12-29T00:00:00Z"})
        assert "sig=secret" not in repr(share)
        assert share.url.endswith("sig=secret")


class TestApiSurface:
    def test_stat_and_list_wire_params(self):
        get = MagicMock(side_effect=lambda path, params=None: page([stat_wire("docs/a.txt", b"alpha")]))
        api = fake_api(fake_http(get=get))
        result = api.list(SESSION, prefix="docs/", summarized=True, modified_since="24h", sort="modified", desc=True, limit=1)
        assert result.generation == "gen-1"
        path, kwargs = get.call_args
        assert path[0] == f"/sessions/{SESSION}/files"
        assert kwargs["params"]["prefix"] == "docs"
        assert kwargs["params"]["summarized"] == "true"
        assert kwargs["params"]["sort"] == "modified"
        assert kwargs["params"]["descending"] == "true"
        assert kwargs["params"]["limit"] == 1
        assert "modified_since" in kwargs["params"]

        with pytest.raises(TypeError):
            api.list(SESSION, sort="name")

    def test_selector_requires_exactly_one(self):
        api = SessionFiles(fake_http())
        with pytest.raises(TypeError):
            api.stat(SESSION)
        with pytest.raises(TypeError):
            api.stat(SESSION, path="a", file_id="b")

    def test_tomd_summarize_share_wire(self):
        http = fake_http()
        api = fake_api(http)
        for kind, method in (("tomd", api.request_tomd), ("summary", api.request_summarize)):
            http.post.return_value = dict(session_id=SESSION, request_id="req", kind=kind,
                                          revision_id="rev", status="queued", replay=False)
            task = method(SESSION, file_id="f1", revision_id="rev", request_id="req")
            assert task.status == "queued" and task.kind == kind
            assert http.post.call_args.kwargs["json"] == dict(file_id="f1", revision_id="rev", request_id="req")
            with pytest.raises(TypeError):
                method(SESSION, file_id="f1", request_id="different")
        http.post.return_value = dict(share_id=SESSION, revision_id="rev", part_number=2,
                                      url="https://example.test/x", expires_at="2026-12-29T00:00:00Z")
        share = api.share(SESSION, file_id="f1", part_number=2)
        assert share.share_id == SESSION and share.part_number == 2
        assert http.post.call_args.kwargs["json"] == {"file_id": "f1", "part_number": 2}
        http.delete.return_value = dict(share_id=SESSION, withdrawn=True, withdrawn_at=share.expires_at)
        assert api.withdraw_share(SESSION, SESSION).withdrawn
        http.delete.assert_called_once_with(f"/sessions/{SESSION}/files/shares/{SESSION}")
        for ttl in (0, 604801):
            with pytest.raises(TypeError):
                api.share(SESSION, file_id="f1", ttl_seconds=ttl)

    def test_upload_and_publish_replay(self, monkeypatch):
        import httpx
        wire = stat_wire("docs/a.txt", b"x")
        common = dict(request_id="req", session_id=SESSION, path=wire["path"], replay=False)
        stage = dict(common, filename="a.txt", content_type=wire["content_type"], size_bytes=1,
                     sha256=sha(b"x"), published=False, expires_at=wire["created_at"])
        raw = MagicMock(side_effect=lambda *a, **kw: httpx.Response(202, json=stage))
        monkeypatch.setattr(httpx.Client, "post", raw)
        http = fake_http()
        http.post.return_value = dict(common, published=True, published_at=wire["published_at"],
                                      file_id=wire["file_id"], revision_id=wire["revision_id"])
        http.get.return_value = wire
        api = fake_api(http)
        assert api.upload_bytes(SESSION, b"x", wire["path"], request_id="req").sha256 == sha(b"x")
        assert raw.call_args.args[0].endswith("/files/upload")
        assert raw.call_args.kwargs["content"] == b"x"
        assert raw.call_args.kwargs["params"] == {key: stage[key] for key in ("path", "request_id", "content_type", "filename")}
        http.post.assert_called_once_with(f"/sessions/{SESSION}/files/publish", json={"request_id":"req"})
        assert http.get.call_args.kwargs["params"] == dict(file_id=wire["file_id"], revision_id=wire["revision_id"])
        http.post.return_value["replay"] = True
        assert api.publish(SESSION, "req").revision_id == wire["revision_id"]
        assert raw.call_count == 1
        for published, replay in [(True, False), (True, 1), (1, True)]:
            stage.update(published=published, replay=replay)
            with pytest.raises(TypeError):
                api.upload_bytes(SESSION, b"x", wire["path"], request_id="req")
        assert http.post.call_count == 2

        stage.update(published=True, replay=True)
        assert api.upload_bytes(SESSION, b"x", wire["path"], request_id="req").sha256 == sha(b"x")
        stage["sha256"] = sha(b"wrong")
        with pytest.raises(TypeError):
            api.upload_bytes(SESSION, b"x", wire["path"], request_id="req")
        assert http.post.call_count == 3
        wire["revision_id"] = "different"
        with pytest.raises(TypeError):
            api.publish(SESSION, "req")

    def test_modified_since_durations(self):
        assert resolve_modified_since(None) is None
        assert resolve_modified_since("2026-12-20T12:00:00Z") == "2026-12-20T12:00:00Z"
        cutoff = resolve_modified_since("24h")
        assert cutoff.endswith("Z")
        with pytest.raises(TypeError):
            resolve_modified_since("24x")


class TestSyncEngine:
    @pytest.fixture(autouse=True)
    def _sandbox(self, tmp_path, monkeypatch):
        self.home = tmp_path / "home"
        self.dest = tmp_path / "dest"
        monkeypatch.setenv("HYPER_HOME", str(self.home))
        yield

    def _http(self, pages, bodies):
        queue = list(pages)

        def get(path, params=None):
            if not queue:
                raise AssertionError("listing exhausted")
            result = queue.pop(0)
            if isinstance(result, Exception):
                raise result
            return result

        def get_original_via_request(method, url, **kwargs):
            raise AssertionError

        api = fake_api(fake_http(get=MagicMock(side_effect=get)))
        # get_original goes through request_with_retry; patch it for bytes.
        import hypercli.session_files as sf

        def fake_get_bytes(inner_path, params):
            body = bodies[params["file_id"]]
            return body

        api._get_bytes = fake_get_bytes  # noqa: SLF001
        return api

    def test_partial_or_repeated_pages_cannot_prune(self):
        listing = page([stat_wire("docs/a.txt", b"x")])
        self._http([listing], {"file-docs-a-txt": b"x"}).sync_to_dir(SESSION, str(self.dest))
        for pages in ([page([], next_cursor="c"), page([], next_cursor="c")],
                      [dict(page([]), has_more=True)], [dict(page([]), items=[None])],
                      [dict(page([]), has_more=False, next_cursor="c")]):
            with pytest.raises(TypeError):
                self._http(pages, {}).sync_to_dir(SESSION, str(self.dest), remove=True)
            assert (self.dest / "docs/a.txt").read_bytes() == b"x"

    def test_partial_http_page_cannot_prune(self, monkeypatch):
        import httpx
        import hypercli.session_files as sf
        listing = page([stat_wire("docs/a.txt", b"x")])
        self._http([listing], {"file-docs-a-txt": b"x"}).sync_to_dir(SESSION, str(self.dest))
        api = SessionFiles(sf.HTTPClient("https://example.test/agents", "test-key"))
        for status, headers in [(206, {}), (200, {"content-range": "items 0-0/2"})]:
            response = httpx.Response(status, headers=headers, json=page([]))
            monkeypatch.setattr(sf, "request_with_retry", lambda *a, **kw: response)
            monkeypatch.setattr("hypercli.http.request_with_retry", lambda *a, **kw: response)
            with pytest.raises(TypeError):
                api.sync_to_dir(SESSION, str(self.dest), remove=True)
            assert (self.dest / "docs/a.txt").read_bytes() == b"x"

    def test_writes_and_repeat_noop(self):
        alpha, beta = b"alpha", b"beta"
        bodies = {"file-docs-a-txt": alpha, "file-nested-b-txt": beta}
        listing = page([stat_wire("docs/a.txt", alpha), stat_wire("nested/b.txt", beta)])
        api = self._http([listing, listing], bodies)
        first = api.sync_to_dir(SESSION, str(self.dest))
        assert first.written == ["docs/a.txt", "nested/b.txt"]
        assert first.prune_blocked_reason == "missing or invalid local sync manifest"
        assert (self.dest / "docs/a.txt").read_bytes() == alpha
        second = api.sync_to_dir(SESSION, str(self.dest))
        assert second.written == []
        assert sorted(second.unchanged) == ["docs/a.txt", "nested/b.txt"]

    def test_conflicts_preserved_without_overwrite(self):
        remote, edited = b"remote", b"edited"
        target = self.dest / "docs/c.txt"
        target.parent.mkdir(parents=True)
        target.write_bytes(edited)
        listing = page([stat_wire("docs/c.txt", remote)])
        api = self._http([listing, listing], {"file-docs-c-txt": remote})
        run = api.sync_to_dir(SESSION, str(self.dest))
        assert run.conflicting == ["docs/c.txt"]
        assert target.read_bytes() == edited
        overwritten = api.sync_to_dir(SESSION, str(self.dest), overwrite=True)
        assert overwritten.written == ["docs/c.txt"]
        assert target.read_bytes() == remote

    def test_generation_drift_aborts_before_writes(self):
        alpha = b"alpha"
        pages = [page([stat_wire("docs/a.txt", alpha)], "gen-1", "cursor-1"), page([], "gen-2")]
        api = self._http(pages, {"file-docs-a-txt": alpha})
        with pytest.raises(RuntimeError, match="listing changed during sync"):
            api.sync_to_dir(SESSION, str(self.dest))
        assert not (self.dest / "docs").exists()

    @pytest.mark.parametrize("case", ["older", "revoked", "changed", "different"])
    def test_prune_rechecks_access_and_generation(self, case):
        from hypercli.http import APIError
        bodies = {"file-old": b"a", "file-new": b"b"}
        seed = page([stat_wire("old", b"a")], "10")
        self._http([seed], bodies).sync_to_dir(SESSION, str(self.dest))
        current = stat_wire("new", b"b")
        final = {"revoked": APIError(403, "denied"), "changed": page([current], "12"),
                 "different": page([], "11")}.get(case)
        pages = [page([], "9"), page([], "9")] if case == "older" else [page([current], "11"), final]
        with pytest.raises((RuntimeError, APIError)):
            self._http(pages, bodies).sync_to_dir(SESSION, str(self.dest), remove=True)
        assert (self.dest / "old").read_bytes() == b"a"
        if case != "older":
            assert (self.dest / "new").read_bytes() == b"b"

    def test_prune_only_unchanged_absent_paths_and_edits_survive(self):
        alpha, beta = b"alpha", b"beta"
        bodies = {"file-docs-a-txt": alpha, "file-docs-keep-b-txt": beta}
        seed = page([stat_wire("docs/a.txt", alpha), stat_wire("docs/keep/b.txt", beta)])
        self._http([seed], bodies).sync_to_dir(SESSION, str(self.dest))

        after_removal = page([stat_wire("docs/keep/b.txt", beta)])
        pruned = self._http([after_removal, after_removal], bodies).sync_to_dir(SESSION, str(self.dest), remove=True)
        assert pruned.removed == ["docs/a.txt"]
        assert (self.dest / "docs/keep/b.txt").exists()

        (self.dest / "docs/keep/b.txt").write_bytes(b"edited")
        empty = page([])
        preserved = self._http([empty, empty], bodies).sync_to_dir(SESSION, str(self.dest), remove=True)
        assert preserved.removed == []
        assert preserved.conflicting == ["docs/keep/b.txt"]
        assert (self.dest / "docs/keep/b.txt").read_bytes() == b"edited"

    def test_transfer_failure_blocks_prune_and_symlinks_refused(self):
        alpha = b"alpha"
        bodies = {"file-docs-a-txt": alpha, "file-link-txt": alpha}
        # Seed a valid manifest first so the later failure is the only prune blocker.
        seed = page([stat_wire("docs/a.txt", alpha)])
        self._http([seed], bodies).sync_to_dir(SESSION, str(self.dest))
        (self.dest / "docs").mkdir(parents=True, exist_ok=True)
        (self.dest / "docs/outside.txt").write_bytes(alpha)
        os.symlink("docs/outside.txt", self.dest / "link.txt")
        listing = page([stat_wire("docs/a.txt", alpha), stat_wire("link.txt", alpha)])
        run = self._http([listing], bodies).sync_to_dir(SESSION, str(self.dest))
        assert [f["path"] for f in run.failed] == ["link.txt"]
        assert run.unchanged == ["docs/a.txt"]
        assert run.prune_blocked_reason == "a transfer failed during this run"
        assert (self.dest / "link.txt").is_symlink()

    def test_digest_mismatch_fails_closed(self):
        alpha = b"alpha"
        tampered = b"tampered"
        listing = page([stat_wire("docs/a.txt", alpha)])
        api = self._http([listing], {"file-docs-a-txt": tampered})
        run = api.sync_to_dir(SESSION, str(self.dest))
        assert run.failed and "digest" in run.failed[0]["reason"]
        assert not (self.dest / "docs/a.txt").exists()

    def test_corrupt_manifest_blocks_prune_not_writes(self):
        alpha = b"alpha"
        bodies = {"file-docs-a-txt": alpha}
        listing = page([stat_wire("docs/a.txt", alpha)])
        api = self._http([listing, listing], bodies)
        api.sync_to_dir(SESSION, str(self.dest))
        state_dir = self.home / "session-file-sync"
        manifest = next(state_dir.glob("*.json"))
        manifest.write_text("{not json")
        run = api.sync_to_dir(SESSION, str(self.dest), remove=True)
        assert run.prune_blocked_reason == "missing or invalid local sync manifest"
        assert run.unchanged == ["docs/a.txt"]

    def test_lock_serializes_runs(self, monkeypatch):
        alpha = b"alpha"
        listing = page([stat_wire("docs/a.txt", alpha)])
        api = self._http([listing], {"file-docs-a-txt": alpha})
        state = api._state_paths(SESSION, Path(os.path.normpath(os.path.abspath(str(self.dest)))))
        api._acquire_lock(state["lock"], 0.1)
        try:
            with pytest.raises(RuntimeError, match="holds the lock"):
                api.sync_to_dir(SESSION, str(self.dest), lock_wait_seconds=0.05)
        finally:
            state["lock"].unlink()
        time.sleep(0.05)
        api.sync_to_dir(SESSION, str(self.dest), lock_wait_seconds=5)
