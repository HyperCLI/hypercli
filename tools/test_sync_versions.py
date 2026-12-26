"""Offline release-contract tests, including real standalone checkout projections."""
import contextlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import sync_versions as versions


class VersionContract(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.map = json.loads((versions.PUBLIC / "version-ownership.json").read_text())
        paths = {"VERSION", *self.map["manifests"]}
        paths.update(rule["path"] for rule in self.map["projections"])
        for name in paths:
            dest = self.root / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(versions.PUBLIC / name, dest)
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)

    def sync(self, version=None, check=True):
        with contextlib.redirect_stdout(io.StringIO()):
            return versions.synchronize(self.root, self.map, version or versions.app_version(self.root), check)

    def snapshot(self):
        return {str(p.relative_to(self.root)): p.read_bytes() for p in self.root.rglob("*")
                if p.is_file() and ".git" not in p.parts}

    def test_standalone_idempotence_and_next_release(self):
        self.assertEqual(self.sync(), [])
        before = self.snapshot()
        self.assertEqual(self.sync(check=False), [])
        self.assertEqual(before, self.snapshot())
        self.assertEqual(self.sync("0.9.1", check=False), [])
        self.assertEqual(self.sync("0.9.1"), [])
        # Runtime identity and package manifests change together without parent files.
        for name in ("ts-sdk", "ts-cli"):
            package = json.loads((self.root / name / "package.json").read_text())
            self.assertEqual(package["version"], "0.9.1")
            self.assertIn("'0.9.1'", (self.root / name / "src/version.ts").read_text())
        self.assertIn('version = "0.9.1"', (self.root / "Cargo.toml").read_text())
        # Release synchronization must leave the external ACP dependency alone.
        manifest = Path("ts-sdk/package.json")
        original = json.loads(before[str(manifest)])
        updated = json.loads((self.root / manifest).read_text())
        self.assertEqual(updated["dependencies"]["@agentclientprotocol/sdk"],
                         original["dependencies"]["@agentclientprotocol/sdk"])

    def test_check_detects_drift_without_mutation(self):
        for name, old, new in (
            ("ts-cli/package.json", '"0.8.0"', '"2026.10.6"'),
            ("ts-cli/src/version.ts", "'0.8.0'", "'0.1.0'"),
            ("ts-cli/package-lock.json", '"0.8.0"', '"0.7.0"'),
            ("Cargo.lock", 'name = "hypercli-sdk"\nversion = "0.8.0"', 'name = "hypercli-sdk"\nversion = "0.1.0"'),
        ):
            with self.subTest(name=name):
                path = self.root / name
                original = path.read_text()
                # Read the actual baseline version so future releases need no test edits.
                old = old.replace("0.8.0", versions.app_version(self.root))
                self.assertIn(old, original)
                path.write_text(original.replace(old, new, 1))
                before = self.snapshot()
                self.assertIn(f"version drift: {name}", self.sync())
                self.assertEqual(before, self.snapshot())
                self.assertEqual(self.sync(check=False), [])
                self.assertEqual(path.read_text(), original)

    def test_new_manifest_requires_explicit_ownership(self):
        path = self.root / "new-cli/package.json"
        path.parent.mkdir()
        path.write_text('{"name":"new-cli","version":"0.8.0"}')
        self.assertIn("unclassified manifest: new-cli/package.json", self.sync())

    def test_inherited_cargo_version_cannot_become_independent(self):
        path = self.root / "rs-sdk/Cargo.toml"
        path.write_text(path.read_text().replace("version.workspace = true", 'version = "0.8.0"'))
        self.assertIn("app manifest must inherit workspace version: rs-sdk/Cargo.toml", self.sync())

    def test_removed_package_does_not_require_staging_to_update_ownership(self):
        name = "compat/Cargo.toml"
        path = self.root / name
        path.parent.mkdir()
        path.write_text('[package]\nname = "compat"\nversion = "0.8.0"\n')
        subprocess.run(["git", "add", name], cwd=self.root, check=True)
        path.unlink()
        self.assertEqual(versions.inventory(self.root, self.map), [])
        self.map["manifests"][name] = "excluded: test compatibility package"
        self.assertIn(f"missing classified manifest: {name}",
                      versions.inventory(self.root, self.map))

    def test_invalid_authority_and_calendar_version_are_rejected(self):
        for data in ("", "2026.10.6\n", "0.8.0-dev\n", "0.8.0+build\n", "1.2.3", " 1.2.3\n",
                     "1.2.3\n\n", "1.2.3\n4.5.6\n", "00.2.3\n", "v1.2.3\n", "1.2.3４\n"):
            (self.root / "VERSION").write_text(data)
            with self.assertRaises(ValueError):
                versions.app_version(self.root)

    def test_cargo_lock_names_must_cover_local_appversion_packages(self):
        rule = next(r for r in self.map["projections"] if r["kind"] == "cargo-lock")
        rule["names"] = []
        before = self.snapshot()
        errors = self.sync()
        self.assertIn('Cargo.lock: local package "hypercli-sdk" tracks appVersion '
                      "but is not in the cargo-lock names list", errors)
        self.assertEqual(self.sync(check=False), errors)
        self.assertEqual(before, self.snapshot())

    def test_bump_rejects_unregistered_previous_release_and_external_packages(self):
        lock = self.root / "Cargo.lock"
        original = lock.read_text()
        lock.write_text(original + '\n[[package]]\nname = "forgotten"\n'
                        f'version = "{versions.app_version(self.root)}"\n')
        before = self.snapshot()
        self.assertIn("forgotten", str(self.sync("1.2.3", check=False)))
        self.assertEqual(self.snapshot(), before)
        lock.write_text(original.replace('name = "hypercli-sdk"',
                                         'name = "hypercli-sdk"\nsource = "registry+fixture"'))
        self.assertIn("expected local package", str(self.sync("1.2.3")))

    def test_missing_selector_fails_closed(self):
        path = self.root / "py-sdk/hypercli/__init__.py"
        path.write_text(path.read_text().replace("__version__ =", "version ="))
        before = self.snapshot()
        self.assertTrue(any("expected 1 matches" in e for e in self.sync(check=False)))
        self.assertEqual(before, self.snapshot())


class ParentCheckoutContract(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.parent = Path(self.temp.name)
        self.sdk = self.parent / "hypercli"
        self.sdk.mkdir()
        for root in (self.parent, self.sdk):
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            (root / "VERSION").write_text("0.8.3\n")
        (self.sdk / "package.json").write_text('{"version":"0.8.3"}\n')
        (self.sdk / "version-ownership.json").write_text(json.dumps({
            "manifests": {"package.json": "app"},
            "projections": [{"path": "package.json", "kind": "json", "keys": [["version"]]}],
        }))
        (self.parent / "version-ownership.json").write_text('{"manifests":{},"projections":[]}')
        subprocess.run(["git", "add", "."], cwd=self.sdk, check=True)
        subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                        "commit", "-qm", "fixture"], cwd=self.sdk, check=True)
        self.sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.sdk, text=True).strip()
        self.record(self.sha)

    def record(self, sha):
        subprocess.run(["git", "update-index", "--add", "--cacheinfo", f"160000,{sha},hypercli"],
                       cwd=self.parent, check=True)

    def invoke(self, check=True):
        argv = ["sync_versions.py", "--parent", str(self.parent)] + (["--check"] if check else [])
        output = io.StringIO()
        with patch.object(versions, "PUBLIC", self.sdk), patch("sys.argv", argv), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            return versions.main(), output.getvalue()

    def test_stale_checkout_fails_before_reading_authority_or_writing(self):
        expected = "1" * 40
        self.record(expected)
        # Even a broken authority must not obscure the checkout mismatch.
        (self.sdk / "VERSION").write_text("invalid")
        before = {p: p.read_bytes() for p in self.parent.rglob("*")
                  if p.is_file() and ".git" not in p.parts}
        for check in (False, True):
            with self.subTest(check=check):
                code, message = self.invoke(check)
                self.assertEqual(code, 1)
                self.assertIn("SDK checkout mismatch", message)
                self.assertIn(expected, message)
                self.assertIn(self.sha, message)
                for path, content in before.items():
                    self.assertEqual(path.read_bytes(), content)

    def test_nested_parent_checks_each_gitlink(self):
        wrapper = self.parent / "wrapper"
        wrapper.mkdir()
        self.sdk = self.sdk.rename(wrapper / "hypercli")
        subprocess.run(["git", "init", "-q"], cwd=wrapper, check=True)
        subprocess.run(["git", "update-index", "--add", "--cacheinfo", f"160000,{self.sha},hypercli"],
                       cwd=wrapper, check=True)
        subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                        "commit", "-qm", "pin"], cwd=wrapper, check=True)
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=wrapper, text=True).strip()
        (self.parent / "version-ownership.json").write_text(json.dumps({
            "sdkPath": "wrapper/hypercli", "manifests": {}, "projections": [],
        }))
        for expected, code in [(sha, 0), ("1" * 40, 1)]:
            subprocess.run(["git", "update-index", "--add", "--cacheinfo", f"160000,{expected},wrapper"],
                           cwd=self.parent, check=True)
            self.assertEqual(self.invoke(check=True)[0], code)

    def nested_owner(self):
        wrapper = self.parent / "workspace"
        app = wrapper / "app"
        app.mkdir(parents=True)
        self.sdk = self.sdk.rename(app / "hypercli")
        subprocess.run(["git", "update-index", "--force-remove", "hypercli"],
                       cwd=self.parent, check=True)
        ownership = json.loads((self.sdk / "version-ownership.json").read_text())
        for root in (self.parent, app):
            (root / "VERSION").write_text("0.8.3\n")
            (root / "version-ownership.json").write_text(json.dumps(ownership))
            shutil.copyfile(self.sdk / "package.json", root / "package.json")
        ownership.update(sdkPath="workspace/app/hypercli", projectionOwners=["workspace/app"])
        (self.parent / "version-ownership.json").write_text(json.dumps(ownership))
        sha = self.sha
        for root, child in ((app, "hypercli"), (wrapper, "app")):
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            subprocess.run(["git", "update-index", "--add", "--cacheinfo", f"160000,{sha},{child}"],
                           cwd=root, check=True)
            if root == app:
                subprocess.run(["git", "add", "package.json", "version-ownership.json"], cwd=root, check=True)
            subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                            "commit", "-qm", "pin"], cwd=root, check=True)
            sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
        subprocess.run(["git", "update-index", "--add", "--cacheinfo", f"160000,{sha},workspace"],
                       cwd=self.parent, check=True)
        return app

    def test_standalone_checks_both_mirrors_and_never_writes(self):
        app = self.nested_owner()
        self.assertEqual(self.invoke()[0], 0)
        (app / "VERSION").write_text("0.8.4\n")
        self.assertIn("app: version drift: VERSION", self.invoke()[1])
        self.assertIn("--check", self.invoke(False)[1])
        self.assertEqual((app / "VERSION").read_text(), "0.8.4\n")
        (app / "package.json").write_text('{"version":"0.8.4"}')
        self.assertIn("app: version drift: package.json", self.invoke()[1])

    def test_invalid_nested_owner_prevents_all_writes(self):
        app = self.nested_owner()
        (self.sdk / "VERSION").write_text("0.8.4\n")
        packages = [root / "package.json" for root in (self.sdk, app, self.parent)]
        before = [p.read_bytes() for p in packages]
        (app / "extra").mkdir()
        (app / "extra/package.json").write_text("{}")
        self.assertIn("unclassified manifest", self.invoke()[1])
        self.assertEqual([p.read_bytes() for p in packages], before)
        (app / "version-ownership.json").unlink()
        for check in (False, True):
            code, message = self.invoke(check)
            self.assertEqual(code, 1)
            self.assertIn("version-ownership.json", message)
            self.assertEqual([p.read_bytes() for p in packages], before)

    def test_nested_owner_requires_its_own_checkout_and_map(self):
        app = self.nested_owner()
        config = app / "version-ownership.json"
        config.unlink()
        config.symlink_to(self.sdk / "version-ownership.json")
        code, message = self.invoke(check=True)
        self.assertEqual(code, 1)
        self.assertIn("version-ownership.json", message)
        (app / ".git").rename(app / "detached-git")
        code, message = self.invoke()
        self.assertEqual(code, 1)
        self.assertIn("Expected an initialized submodule", message)

    def test_projection_owners_require_unique_strict_sdk_prefixes(self):
        app = self.nested_owner()
        config = self.parent / "version-ownership.json"
        ownership = json.loads(config.read_text())
        for invalid in ("workspace/app", None, [1], [""], ["."], [str(app)], ["workspace/../workspace/app"],
                        ["workspace/app/hypercli"], ["workspace/app2"], ["workspace/app"] * 2):
            with self.subTest(invalid=invalid):
                ownership["projectionOwners"] = invalid
                config.write_text(json.dumps(ownership))
                code, message = self.invoke()
                self.assertEqual(code, 1)
                self.assertIn("projectionOwners", message)

    def test_sdk_mirror_cannot_override_app(self):
        (self.sdk / "VERSION").write_text("0.8.4\n")
        self.assertIn("version drift: VERSION", self.invoke()[1])
        self.assertEqual((self.sdk / "package.json").read_text(), '{"version":"0.8.3"}\n')

    def test_invalid_parent_does_not_partially_update_sdk(self):
        (self.sdk / "VERSION").write_text("0.8.4\n")
        (self.parent / "package.json").write_text("{}")
        before = (self.sdk / "package.json").read_bytes()
        code, message = self.invoke()
        self.assertEqual(code, 1)
        self.assertIn("unclassified manifest", message)
        self.assertEqual((self.sdk / "package.json").read_bytes(), before)

    def test_local_sdk_source_and_lock_registration(self):
        ownership = {
            "localSdk": {"Cargo.toml": "Cargo.lock"},
            "manifests": {"Cargo.toml": "app"},
            "projections": [
                {"path": "Cargo.toml", "kind": "toml", "table": "package"},
                {"path": "Cargo.lock", "kind": "cargo-lock", "names": ["hypercli-sdk"]},
            ],
        }
        manifest = self.parent / "Cargo.toml"
        lock = self.parent / "Cargo.lock"
        config = self.parent / "version-ownership.json"
        config.write_text(json.dumps(ownership))
        local = '[package]\nversion = "0.8.3"\n[dependencies]\nhypercli-sdk = { path = "hypercli/rs-sdk" }\n'
        package = '[[package]]\nname = "hypercli-sdk"\nversion = "0.8.3"\n'
        manifest.write_text(local)
        lock.write_text(package)
        self.assertEqual(self.invoke(check=True)[0], 0)
        for wrong in ('git = "https://example.invalid/sdk"', 'path = "../other"', 'version = "0.8.3"'):
            manifest.write_text(local.replace('path = "hypercli/rs-sdk"', wrong))
            self.assertIn("must use the local", self.invoke()[1])
        manifest.write_text(local)
        lock.write_text(package + 'source = "git+https://example.invalid/sdk"\n')
        self.assertIn("expected exactly one local", self.invoke()[1])
        lock.write_text(package.replace("0.8.3", "0.7.0"))
        self.assertIn("version drift: Cargo.lock", self.invoke(check=True)[1])
        ownership["projections"][1]["names"] = []
        config.write_text(json.dumps(ownership))
        self.assertIn("register manifest and hypercli-sdk", self.invoke()[1])
        # A stale local package is also rejected if the consumer mapping is lost.
        ownership["localSdk"] = {}
        config.write_text(json.dumps(ownership))
        self.assertIn("localSdk must map", self.invoke()[1])

    def test_intentional_sdk_commit_requires_staging_parent_gitlink(self):
        (self.sdk / "README").touch()
        subprocess.run(["git", "add", "README"], cwd=self.sdk, check=True)
        subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                        "commit", "-qm", "next release"], cwd=self.sdk, check=True)
        self.assertEqual(self.invoke()[0], 1)
        subprocess.run(["git", "add", "hypercli"], cwd=self.parent, check=True)
        self.assertEqual(self.invoke()[0], 0)


if __name__ == "__main__":
    unittest.main()
