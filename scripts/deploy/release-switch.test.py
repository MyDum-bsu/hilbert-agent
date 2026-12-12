"""Exercise Linux exchanges on disposable roots, with no service access."""
from pathlib import Path
import os
import runpy
import tempfile
import unittest

api = runpy.run_path(str(Path(__file__).with_name("release-switch.py")))
prepare, switch = api["prepare"], api["switch"]
SERVER, POLL, PROXY = api["UNITS"]


def directory(path, mode=0o755):
    path.mkdir(parents=True, exist_ok=True)
    path.chmod(mode)
    return path


def fixture(path, data, mode=0o644):
    if not path.parent.exists():
        directory(path.parent)
    path.write_text(data)
    path.chmod(mode)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o022))
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.slot = directory(self.root / "etc/hilbert-standby", 0o700)
        self.stage = directory(self.root / "opt/hilbert-standby")
        self.live = directory(self.root / "opt/hilbert-bot")
        self.units = directory(self.root / "etc/systemd/system")
        directory(self.root / "etc/hilbert")
        directory(self.root / "etc/hilbert-proxy")
        self.pairs, _ = api["layout"](self.root)
        for live, next_slot, is_dir, mode in self.pairs:
            if is_dir:
                for p, text in ((live, "old"), (next_slot, "new")):
                    directory(p, mode or 0o755)
                    fixture(p / "profile.conf", text)
            else:
                fixture(live, "old", mode)
                fixture(next_slot, "new", mode)
        for unit in api["UNITS"]:
            fixture(self.stage / "scripts/deploy" / unit, "new")
        for name in ("scripts/deploy/preflight.py", "scripts/iva-broker-stdio.ts",
                     "agent/lib/schedule-landlock.py", ".output/server/index.mjs",
                     "scripts/telegram-poll.mjs", "scripts/second-brain-proxy.ts"):
            fixture(self.stage / name, "sample")
        fixture(self.stage / "scripts/deploy/poll-bin/agy", "sample", 0o755)
        self.events = []

    def fake(self, *args):
        self.events.append(args)

    def assert_side(self, expected):
        for live, standby, is_dir, _ in self.pairs:
            if is_dir:
                live, standby = live / "profile.conf", standby / "profile.conf"
            self.assertEqual(live.read_text(), expected)
            self.assertNotEqual(standby.read_text(), expected)

    def test_cutover_then_rollback(self):
        prepare(self.root)
        with self.assertRaises(FileExistsError):
            prepare(self.root)
        switch(self.root, True, self.fake, self.fake)
        self.assert_side("new")
        self.assertEqual(self.events[:5], [
            ("stop", POLL, SERVER, PROXY), ("daemon-reload",),
            ("start", PROXY, SERVER), (True,), ("start", POLL)])
        switch(self.root, False, self.fake, self.fake)
        self.assert_side("old")
        self.assertEqual(self.events.count(("start", POLL)), 2)

    def test_failed_candidate_rolls_back_before_poll(self):
        prepare(self.root)

        def check(forward):
            self.fake(forward)
            if forward:
                raise TimeoutError()

        with self.assertRaises(TimeoutError):
            switch(self.root, True, self.fake, check)
        self.assert_side("old")
        self.assertEqual(self.events.count(("start", POLL)), 1)
        self.assertLess(self.events.index((False,)), self.events.index(("start", POLL)))

    def test_undo_interruption_and_detect_drift(self):
        prepare(self.root)
        for pair in self.pairs[:4]:
            api["exchange"](*pair[:2])
        switch(self.root, False, self.fake, self.fake)
        self.assert_side("old")
        self.events.clear()
        replacement = self.slot / "replacement"
        fixture(replacement, "drift")
        replacement.replace(self.slot / SERVER)
        with self.assertRaises(ValueError):
            switch(self.root, True, self.fake, self.fake)
        self.assertFalse(self.events)

    def test_unsafe_staging_input(self):
        path = self.stage / "external"
        path.symlink_to("../hilbert-bot")
        with self.assertRaises(ValueError):
            prepare(self.root)
        path.unlink()
        fixture(self.stage / ".env", "private", 0o600)
        with self.assertRaises(ValueError):
            prepare(self.root)
        self.assertFalse(self.events)


if __name__ == "__main__":
    unittest.main()
