"""Exercise Linux exchanges on disposable roots, with no service access."""
from pathlib import Path
import os
import runpy
import secrets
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
                     "scripts/telegram-poll.mjs", "scripts/second-brain-proxy.ts",
                     "prompts/hilbert-soul.md", "src/hilbert/knowledge-packs.json"):
            fixture(self.stage / name, "sample")
        fixture(self.stage / "scripts/deploy/poll-bin/agy", "sample", 0o755)
        self.offset = directory(self.root / "var/lib/hilbert/data", 0o700) / "telegram-offset.json"
        fixture(self.offset, '{"offset":18}', 0o600)
        self.config = ("OWNER_USER_ID=11\nTELEGRAM_ALLOWED_USER_IDS=11\n"
                       + "".join(key + "=" + secrets.token_hex(24) + "\n" for key in
                                 ("TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET_TOKEN",
                                  "ASSISTANT_BEARER")))
        self.old_config = self.config.replace("OWNER_USER_ID=11\n", "")
        for name in ("bot.env", "poll.env"):
            fixture(self.slot / name, self.config, 0o600)
            fixture(self.root / "etc/hilbert" / name, self.old_config, 0o600)
        self.events = []

    def fake(self, *args):
        self.events.append(args)

    def assert_side(self, expected):
        for live, standby, is_dir, _ in self.pairs:
            if is_dir:
                live, standby = live / "profile.conf", standby / "profile.conf"
            want = expected
            if live.name in ("bot.env", "poll.env"):
                want = self.config if expected == "new" else self.old_config
            self.assertEqual(live.read_text(), want)
            self.assertNotEqual(standby.read_text(), want)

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

    def test_interrupted_stop_restores_the_previous_stack(self):
        prepare(self.root)

        def partial(*args):
            self.fake(*args)
            if len(self.events) == 1:
                raise TimeoutError("poller stopped before the other units")

        with self.assertRaises(TimeoutError):
            switch(self.root, True, partial, self.fake)
        self.assert_side("old")
        self.assertNotIn((True,), self.events)
        self.assertIn((False,), self.events)
        self.assertIn(("start", POLL), self.events)
        self.assertLess(self.events.index((False,)), self.events.index(("start", POLL)))

    def test_missing_persona_cannot_be_prepared(self):
        (self.stage / "prompts/hilbert-soul.md").unlink()
        with self.assertRaises((OSError, ValueError)):
            prepare(self.root)
        self.assertFalse((self.slot / "switch.json").exists())

    def test_nested_change_after_prepare_prevents_stop_but_never_prevents_rollback(self):
        prepare(self.root)
        name = "prompts/hilbert-soul.md"
        file = self.stage / name
        original = file.stat()
        file.write_text("edited")
        os.utime(file, ns=(original.st_atime_ns, original.st_mtime_ns))
        with self.assertRaises(ValueError):
            switch(self.root, True, self.fake, self.fake)
        self.assertFalse(self.events)
        file.write_text("sample")
        switch(self.root, True, self.fake, self.fake)
        (self.live / name).write_text("edited")
        switch(self.root, False, self.fake, self.fake)
        self.assert_side("old")

    def test_candidate_clients_must_agree_on_private_memory_scope(self):
        for left, right in (("", "foreign"), ("all", "all"), ("A", "A"),
                            ("peer_chat", "peer_chat"), ("private", "private"),
                            ("private_notes", "private_notes")):
            for name, value in (("bot.env", left), ("poll.env", right)):
                fixture(self.slot / name, self.config + f"SECOND_BRAIN_MCP_PROJECT={value}\n", 0o600)
            with self.assertRaises(ValueError):
                prepare(self.root)
            self.assertFalse((self.slot / "switch.json").exists())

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

    def test_cursor_must_be_private_valid_and_unaliased_before_stop(self):
        prepare(self.root)
        for bad in ('[]', '{}', '{"offset":-1}', '{"offset":true}', '{"offset":9007199254740992}'):
            fixture(self.offset, bad, 0o600)
            with self.assertRaises(ValueError):
                switch(self.root, True, self.fake, self.fake)
        fixture(self.offset, '{"offset":0}', 0o600)
        other = self.offset.with_suffix(".alias")
        os.link(self.offset, other)
        with self.assertRaises(ValueError):
            switch(self.root, True, self.fake, self.fake)
        self.offset.unlink()
        with self.assertRaises(FileNotFoundError):
            switch(self.root, True, self.fake, self.fake)
        self.offset.symlink_to(other.name)
        with self.assertRaises(OSError):
            switch(self.root, True, self.fake, self.fake)
        self.assertFalse(self.events)

    def test_ambiguous_mcp_transport_is_rejected_on_both_clients(self):
        for name in ("bot.env", "poll.env"):
            fixture(self.slot / name, self.config + "SECOND_BRAIN_MCP_URL=https://example.org/mcp\n"
                    "SECOND_BRAIN_MCP_COMMAND=/usr/local/bin/sb-mcp\n", 0o600)
        with self.assertRaises(ValueError):
            prepare(self.root)
        self.assertFalse((self.slot / "switch.json").exists())

    def test_client_mismatch_fails_before_receipt(self):
        for bad in ("", self.config.replace("11", "12"), self.config +
                    "HILBERT_PRIVATE_TERMS=isolated\n", self.config + "OWNER_USER_ID=11\n"):
            fixture(self.slot / "poll.env", bad, 0o600)
            with self.assertRaises(ValueError):
                prepare(self.root)
            self.assertFalse((self.slot / "switch.json").exists())

    def test_different_bot_or_owner_cannot_inherit_the_cursor_and_vault(self):
        for name in ("bot.env", "poll.env"):
            active = self.root / "etc/hilbert" / name
            for bad in (self.old_config.replace("TOKEN=", "TOKEN=changed"),
                        self.old_config.replace("IDS=11", "IDS=22"),
                        self.old_config.replace("IDS=11", "IDS=11,22"),
                        self.old_config + "OWNER_USER_ID=22\n"):
                fixture(active, bad, 0o600)
                with self.assertRaises(ValueError):
                    prepare(self.root)
                self.assertFalse((self.slot / "switch.json").exists())
            fixture(active, self.old_config, 0o600)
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
