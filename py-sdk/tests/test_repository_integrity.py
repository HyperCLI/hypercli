import json
from pathlib import Path

MARKERS = ("<<<<<<< ", "=======", ">>>>>>> ")


def _merge_conflict_markers(source_root: Path):
    """Scan one source root for unresolved merge-conflict markers."""
    conflicts: list[str] = []
    for path in sorted(source_root.rglob("*")):
        if not path.is_file() or path.suffix not in {".py", ".ts", ".tsx"}:
            continue
        for line_number, line in enumerate(path.read_text().splitlines(), start=1):
            if line.startswith(MARKERS):
                conflicts.append(f"{path.relative_to(source_root)}:{line_number}")
    return conflicts


def _sdk_source_roots() -> tuple[Path, ...]:
    # The py-sdk package root is relative to this test file (py-sdk/tests/…),
    # so it resolves in every layout: a full repository checkout, the smoke
    # image's vendored copy (/sdk/tests/…), and any wheel-installed source
    # tree. The ts-sdk sources are addressed from the repository root two
    # levels up, which both the full checkout and the smoke image layout
    # (/ts-sdk/src) satisfy.
    py_sdk_root = Path(__file__).resolve().parents[1]
    repo_root = Path(__file__).resolve().parents[2]
    return (py_sdk_root / "hypercli", repo_root / "ts-sdk" / "src")


def test_sdk_sources_have_no_merge_conflict_markers():
    source_roots = _sdk_source_roots()
    for source_root in source_roots:
        # A silently missing root would make this scan vacuous; require the
        # checked-out package to exist and contain scannable sources.
        assert source_root.is_dir(), f"Source root is missing: {source_root}"
        assert any(
            path.suffix in {".py", ".ts", ".tsx"}
            for path in source_root.rglob("*")
        ), f"Source root has no scannable sources: {source_root}"
    conflicts = [conflict for root in source_roots for conflict in _merge_conflict_markers(root)]
    assert conflicts == [], f"Unresolved merge conflicts: {', '.join(conflicts)}"


def test_conflict_scan_detects_a_seeded_marker():
    """Prove the scan actually finds conflicts instead of scanning nothing."""
    import tempfile

    with tempfile.TemporaryDirectory() as scratch:
        seeded = Path(scratch) / "hypercli"
        seeded.mkdir()
        clean_file = seeded / "clean.py"
        clean_file.write_text("value = 1\n")
        marked_file = seeded / "marked.py"
        marked_file.write_text('<<<<<<< HEAD\nvalue = 1\n=======\nvalue = 2\n>>>>>>> feature\n')

        assert _merge_conflict_markers(seeded) == ["marked.py:1", "marked.py:3", "marked.py:5"]

        marked_file.unlink()
        assert _merge_conflict_markers(seeded) == []


def test_agents_openapi_restore_accepts_optional_lifecycle_action():
    repo_root = Path(__file__).resolve().parents[2]
    schema = json.loads((repo_root / "docs" / "agents-openapi.json").read_text())
    restore = schema["paths"]["/agents/deployments/{agent_id}/restore"]["post"]

    body = restore["requestBody"]
    assert body.get("required", False) is False
    schema_options = body["content"]["application/json"]["schema"]["anyOf"]
    assert {"$ref": "#/components/schemas/LifecycleActionRequest"} in schema_options


def test_agents_openapi_voice_surface_is_clone_and_transcribe():
    repo_root = Path(__file__).resolve().parents[2]
    schema = json.loads((repo_root / "docs/agents-openapi.json").read_text())
    assert {path for path in schema["paths"] if path.startswith("/agents/voice/")} == {
        "/agents/voice/clone", "/agents/voice/transcribe",
    }
    assert "post" in schema["paths"]["/agents/voice/clone"]
    assert "post" in schema["paths"]["/agents/voice/transcribe"]
