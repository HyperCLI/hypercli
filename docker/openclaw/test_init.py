import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest


class ClientPrivacyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.state = self.home / "custom-state"
        self.state.mkdir()
        (self.state / "openclaw.json").write_text("{}")
        self.client = self.state / "client"
        self.db = self.client / "credentials.sqlite"

    def init(self, *, reject=False, state=None):
        result = subprocess.run(
            ["bash", Path(__file__).with_name("init.sh")],
            env={
                "HOME": str(self.home),
                "OPENCLAW_STATE_DIR": str(state or self.state),
                "OPENCLAW_CONFIG_TEMPLATE": str(self.state / "openclaw.json"),
            },
            capture_output=True, text=True, timeout=5,
        )
        self.assertEqual(result.returncode == 0, not reject, result.stderr)

    def test_existing_store_on_every_init(self):
        self.client.mkdir()
        self.db.write_bytes(b"synthetic")
        before = self.db.stat()
        for _ in range(2):
            self.client.chmod(0o755)
            self.db.chmod(0o644)
            self.init()
            self.assertEqual(stat.S_IMODE(self.client.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(self.db.stat().st_mode), 0o600)
            self.assertEqual(self.db.stat().st_ino, before.st_ino)
            self.assertEqual(self.db.read_bytes(), b"synthetic")

    def test_missing_store_stays_missing(self):
        fresh = self.home / "fresh"
        self.init(state=fresh)
        self.assertTrue((fresh / "workspace").is_dir())
        self.assertFalse((fresh / "client").exists())
        self.init()
        self.assertFalse(self.client.exists())
        self.client.mkdir()
        self.client.chmod(0o755)
        self.init()
        self.assertEqual(stat.S_IMODE(self.client.stat().st_mode), 0o700)
        self.assertFalse(self.db.exists())

    def test_state_alias_without_client_still_initializes_workspace(self):
        alias = self.home / "alias"
        alias.symlink_to(self.state)
        for path in (f"{alias}/", alias / ".." / self.state.name):
            with self.subTest(path=path):
                self.init(state=path)
                self.assertTrue((self.state / "workspace").is_dir())
                self.assertFalse(self.client.exists())
                (self.state / "workspace").rmdir()

    def test_rejects_state_alias_before_writes(self):
        alias = self.home / "alias"
        alias.symlink_to(self.state)
        parent = self.home / "parent"
        parent.symlink_to(self.home)
        self.state.chmod(0o755)
        self.client.mkdir()
        self.client.chmod(0o755)
        for path in (
            alias, f"{alias}/", f"{alias}/.", parent / self.state.name,
            parent / ".." / self.home.name / self.state.name,
            self.home / "missing" / ".." / "alias",
        ):
            with self.subTest(path=path):
                self.init(state=path, reject=True)
                self.assertFalse((self.state / "workspace").exists())
                self.assertEqual(stat.S_IMODE(self.state.stat().st_mode), 0o755)
                self.assertEqual(stat.S_IMODE(self.client.stat().st_mode), 0o755)

    def test_never_grants_owner_rights_or_replaces_native_group_repair(self):
        self.client.mkdir()
        self.db.touch()
        for directory, file, expected in (
            (0o500, 0o400, (0o500, 0o400)),
            (0o555, 0o444, (0o500, 0o400)),
            (0o2770, 0o660, (0o2770, 0o660)),
        ):
            with self.subTest(directory=directory, file=file):
                self.client.chmod(directory)
                self.db.chmod(file)
                self.init()
                self.assertEqual(
                    tuple(stat.S_IMODE(p.stat().st_mode) for p in (self.client, self.db)),
                    expected,
                )

    def test_rejects_world_writable_credentials(self):
        self.client.mkdir()
        self.db.touch()
        for path in (self.client, self.db):
            with self.subTest(path=path):
                self.client.chmod(0o700)
                path.chmod(0o777)
                self.init(reject=True)
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o777)

    def test_refuses_aliases_and_special_files(self):
        other = self.home / "other"
        other.mkdir()
        other.chmod(0o755)
        self.client.symlink_to(other)
        self.init(reject=True)
        self.assertEqual(stat.S_IMODE(other.stat().st_mode), 0o755)
        self.client.unlink()
        self.client.mkdir()
        target = other / "file"
        target.touch()
        target.chmod(0o644)
        self.db.symlink_to(target)
        self.init(reject=True)
        self.db.unlink()
        os.link(target, self.db)
        self.init(reject=True)
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o644)
        self.db.unlink()
        os.mkfifo(self.db)
        self.init(reject=True)

    @unittest.skipUnless(os.getuid() == 0, "needs chown in a disposable container")
    def test_refuses_foreign_owner(self):
        self.client.mkdir()
        os.chown(self.client, 1000, 1000)
        self.init(reject=True)
        os.chown(self.client, 0, 0)
        self.db.touch()
        os.chown(self.db, 1000, 1000)
        self.init(reject=True)


if __name__ == "__main__":
    unittest.main()
