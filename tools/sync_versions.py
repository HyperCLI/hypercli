#!/usr/bin/env python3
"""Check committed release projections; Python 3.11+, no dependencies.

The public checkout is standalone. --parent enables the parent's ownership map
and its explicit projectionOwners along the SDK submodule chain.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import tomllib

PUBLIC = Path(__file__).resolve().parents[1]
MANIFESTS = {"package.json", "Cargo.toml", "pyproject.toml"}


def owned_path(root: Path, name: str) -> Path:
    """Keep inputs and targets in the owning worktree, including missing files."""
    relative = Path(name)
    if (relative.is_absolute() or not relative.parts or ".." in relative.parts
            or ".git" in relative.parts or relative.as_posix() != name):
        raise ValueError(f"invalid repository path: {name}")
    path = root
    for part in relative.parts:
        path /= part
        if path.is_symlink():
            raise ValueError(f"unexpected symlink: {path}")
        if (path / ".git").exists():
            raise ValueError(f"path crosses repository boundary: {path}")
    if path.exists() and not path.is_file():
        raise ValueError(f"expected regular file: {path}")
    return path


def ownership_map(root: Path) -> dict:
    return json.loads(owned_path(root, "version-ownership.json").read_text())


def check_parent_checkout(parent: Path, public: Path) -> list[Path]:
    """Verify indexed gitlinks, including staged updates, and return declared owners."""
    ownership = ownership_map(parent)
    path = Path(ownership.get("sdkPath", "hypercli"))
    if path.is_absolute() or ".." in path.parts or path.name != "hypercli":
        raise ValueError("sdkPath must be a relative submodule chain ending in hypercli")
    if public.resolve() != (parent / path).resolve():
        raise ValueError(f"--parent must contain this SDK checkout at {path}/")
    owners = ownership.get("projectionOwners", [])
    prefixes = {p.as_posix() for p in path.parents if p != Path(".")}
    if (not isinstance(owners, list)
            or any(not isinstance(name, str) or name not in prefixes for name in owners)
            or len(set(owners)) != len(owners)):
        raise ValueError("projectionOwners must be an array of unique strict sdkPath prefixes")
    roots = [parent / name for name in owners]
    for name in path.parts:
        child = parent / name
        if child.is_symlink() or not (child / ".git").exists():
            raise ValueError(f"Expected an initialized submodule at {child}")
        check_link(parent, name)
        parent = child
    for root in roots:
        manifest = owned_path(root, "version-ownership.json")
        if not manifest.is_file():
            raise ValueError(f"Expected a checked-out ownership map at {manifest}")
    return roots


def check_link(parent: Path, name: str) -> None:
    entry = subprocess.check_output(
        ["git", "ls-files", "--stage", "--", name], cwd=parent, text=True,
    ).strip().split()
    if len(entry) != 4 or entry[0] != "160000" or entry[2:] != ["0", name]:
        raise ValueError(f"parent must record an unconflicted {name} submodule gitlink")
    expected = entry[1]
    actual = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=parent / name, text=True,
    ).strip()
    if actual != expected:
        raise ValueError(
            f"SDK checkout mismatch: parent records {expected}, {name} HEAD is {actual}. "
            f"No version files were updated. Align {name} with the recorded commit "
            "before synchronizing; for a clean, behind SDK branch use "
            f"`git -C {name} fetch origin` then `git -C {name} merge --ff-only {expected}`. "
            "If this is an intentional SDK update, stage its parent gitlink with "
            f"`git add {name}` first. Keep Cargo --locked."
        )


def app_version(root: Path) -> str:
    text = owned_path(root, "VERSION").read_bytes().decode("ascii")
    if not re.fullmatch(r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}\r?\n", text):
        raise ValueError(f"{root}/VERSION must contain one stable SemVer line (major.minor.patch)")
    version = text.rstrip("\r\n")
    if int(version.split(".")[0]) >= 2000:
        raise ValueError("calendar versions are not app release versions")
    return version


def replace_version(text: str, pattern: str, value: str, count: int = 1) -> str:
    matches = list(re.finditer(pattern, text, re.MULTILINE))
    if len(matches) != count:
        raise ValueError(f"expected {count} matches, got {len(matches)} for {pattern!r}")
    for match in reversed(matches):
        start, end = match.span("version")
        text = text[:start] + value + text[end:]
    return text


def project(text: str, rule: dict, version: str) -> str:
    kind = rule["kind"]
    value = rule.get("value", "{appVersion}").replace("{appVersion}", version)
    if kind == "generated":
        return rule["content"].replace("{appVersion}", version)
    if kind == "json":
        json.loads(text)
        for keys in rule["keys"]:
            start, end = json_value_span(text, keys)
            text = text[:start] + json.dumps(value) + text[end:]
        return text
    if kind == "toml":
        # Parse first so malformed TOML cannot be repaired into apparent success.
        tomllib.loads(text)
        table = re.escape(rule["table"])
        key = re.escape(rule.get("key", "version"))
        pattern = rf'^\[{table}\]\n(?:(?!\[)[^\n]*\n)*?{key}\s*=\s*"(?P<version>[^"\n]+)"'
        return replace_version(text, pattern, value)
    if kind == "cargo-lock":
        tomllib.loads(text)
        for name in rule["names"]:
            pattern = rf'^\[\[package\]\]\nname = "{re.escape(name)}"\nversion = "(?P<version>[^"\n]+)"'
            text = replace_version(text, pattern, value)
        return text
    if kind == "regex":
        return replace_version(text, rule["pattern"], value, rule.get("count", 1))
    raise ValueError(f"unknown projection kind: {kind}")


def cargo_lock_coverage(text: str, names: list[str], version: str) -> list[str]:
    """Cover both the existing local release and the target during a bump."""
    data = tomllib.loads(text)
    releases = {version}
    for package in data["package"]:
        if package["name"] in names:
            if "source" in package:
                raise ValueError(f'expected local package: {package["name"]}')
            releases.add(package["version"])
    return [
        f'local package "{package["name"]}" tracks appVersion but is not in the cargo-lock names list'
        for package in data["package"]
        if package["version"] in releases and "source" not in package and package["name"] not in names
    ]


def json_value_span(text: str, keys: list[str], start: int = 0) -> tuple[int, int]:
    """Locate an exact object path while preserving all surrounding formatting."""
    decoder = json.JSONDecoder()
    start = re.compile(r"\s*").match(text, start).end()
    if not keys:
        _, end = decoder.raw_decode(text, start)
        return start, end
    if text[start] != "{":
        raise ValueError(f"expected JSON object for {keys}")
    pos = start + 1
    while True:
        pos = re.compile(r"\s*").match(text, pos).end()
        if text[pos] == "}":
            raise ValueError(f"missing JSON field {keys}")
        key, pos = decoder.raw_decode(text, pos)
        pos = re.compile(r"\s*:\s*").match(text, pos).end()
        if key == keys[0]:
            return json_value_span(text, keys[1:], pos)
        _, pos = decoder.raw_decode(text, pos)
        pos = re.compile(r"\s*").match(text, pos).end()
        if text[pos] == ",":
            pos += 1


def inventory(root: Path, ownership: dict) -> list[str]:
    """Fail closed on newly added manifests, including not-yet-staged files."""
    paths = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd=root
    ).decode().split("\0")
    # Cached paths include unstaged package deletions; inventory the working tree.
    found = {p for p in paths if Path(p).name in MANIFESTS and (root / p).is_file()}
    classified = set(ownership["manifests"])
    errors = [f"unclassified manifest: {p}" for p in sorted(found - classified)]
    errors += [f"missing classified manifest: {p}" for p in sorted(classified - found)]
    targets = {r["path"] for r in ownership["projections"]}
    for path, classification in ownership["manifests"].items():
        if classification == "app" and path not in targets:
            errors.append(f"app manifest has no projection: {path}")
        elif classification.startswith("inherits:"):
            # An inherited Cargo version must remain inherited, not become a
            # new independent literal that passes the ownership inventory.
            data = tomllib.loads((root / path).read_text())
            if data["package"].get("version") != {"workspace": True}:
                errors.append(f"app manifest must inherit workspace version: {path}")
            if classification.removeprefix("inherits:") not in targets:
                errors.append(f"unmanaged workspace authority: {path}")
        elif classification != "app" and not classification.startswith("excluded:"):
            errors.append(f"invalid manifest classification: {path}")
    return errors


def local_sdk_errors(root: Path, ownership: dict) -> list[str]:
    """Opted-in parents build each listed Cargo consumer from the SDK gitlink."""
    if "localSdk" not in ownership:
        return []
    consumers = ownership["localSdk"]
    if not isinstance(consumers, dict) or not consumers:
        return ["localSdk must map Cargo consumers to their lockfiles"]
    errors = []
    locks = {rule["path"]: rule["names"] for rule in ownership["projections"]
             if rule["kind"] == "cargo-lock"}
    for name in ownership["manifests"]:
        if name.endswith("Cargo.toml") and name not in consumers:
            data = tomllib.loads((root / name).read_text())
            if "hypercli-sdk" in data.get("dependencies", {}):
                errors.append(f"{name}: missing localSdk registration")
    for manifest, lock in consumers.items():
        if manifest not in ownership["manifests"] or "hypercli-sdk" not in locks.get(lock, []):
            errors.append(f"{manifest}: register manifest and hypercli-sdk in {lock}")
            continue
        path = root / manifest
        if not (root / lock).resolve().is_relative_to(root.resolve()):
            errors.append(f"SDK lock escapes repository: {lock}")
            continue
        dep = tomllib.loads(path.read_text()).get("dependencies", {}).get("hypercli-sdk")
        if (not isinstance(dep, dict) or not isinstance(dep.get("path"), str)
                or Path(dep["path"]).is_absolute() or {"git", "registry", "package"} & dep.keys()
                or (path.parent / dep["path"]).resolve() != (root / ownership.get("sdkPath", "hypercli") / "rs-sdk").resolve()):
            errors.append(f"{manifest}: hypercli-sdk must use the local hypercli/rs-sdk path")
        packages = tomllib.loads((root / lock).read_text())["package"]
        sdk = [p for p in packages if p["name"] == "hypercli-sdk"]
        if len(sdk) != 1 or "source" in sdk[0]:
            errors.append(f"{lock}: expected exactly one local hypercli-sdk package")
    return errors


def plan(root: Path, ownership: dict, version: str) -> tuple[list[str], dict[Path, str]]:
    for name in ownership["manifests"]:
        owned_path(root, name)
    targets = set()
    for rule in ownership["projections"]:
        name = rule["path"]
        owned_path(root, name)
        if name in targets or name in {"VERSION", "version-ownership.json"}:
            raise ValueError(f"duplicate or reserved projection: {name}")
        if ownership["manifests"].get(name, "").startswith("excluded:"):
            raise ValueError(f"excluded manifest cannot be projected: {name}")
        targets.add(name)
    errors = inventory(root, ownership)
    errors.extend(local_sdk_errors(root, ownership))
    changes: dict[Path, str] = {}
    for rule in ownership["projections"]:
        path = root / rule["path"]
        try:
            text = path.read_text() if path.exists() else ""
            if rule["kind"] == "cargo-lock":
                errors += [f"{rule['path']}: {error}" for error in cargo_lock_coverage(text, rule["names"], version)]
            expected = project(text, rule, version)
            if expected != text:
                changes[path] = expected
        except (ValueError, KeyError, OSError) as exc:
            errors.append(f"{rule['path']}: {exc}")
    return errors, changes


def apply(root: Path, changes: dict[Path, str]) -> None:
    for path, text in changes.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        print(f"updated {path.relative_to(root)}")


def synchronize(root: Path, ownership: dict, version: str, check: bool) -> list[str]:
    """Single-scope entry point used by parent contract tests."""
    errors, changes = plan(root, ownership, version)
    if check:
        errors += [f"version drift: {p.relative_to(root)}" for p in changes]
    elif not errors:
        apply(root, changes)
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="report drift without writing")
    parser.add_argument("--parent", type=Path, help="also project a parent checkout using version-ownership.json")
    args = parser.parse_args()
    try:
        roots = [PUBLIC]
        if args.parent:
            parent = args.parent.resolve()
            roots.extend(check_parent_checkout(parent, PUBLIC))
            roots.append(parent)
        if not args.check:
            raise ValueError("standalone validation requires --check; synchronize from hypercli-mono")
        version = app_version(PUBLIC)
        errors = []
        for root in roots:
            if app_version(root) != version:
                errors.append(f"{root.name}: version drift: VERSION")
            problems = synchronize(root, ownership_map(root), version, check=True)
            errors.extend(f"{root.name}: {error}" for error in problems)
        if errors:
            print("\n".join(errors), file=sys.stderr)
            return 1
        print(f"appVersion {version}: checked")
        return 0
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as exc:
        print(f"version check failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
