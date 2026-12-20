"""Offline tests for the usage-meters recipes: python3 -m unittest recipes/usage-meters/test_usage_meters.py"""

import importlib.util
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path

HERE = Path(__file__).parent
NOW = datetime(2026, 12, 3, 1, 0, tzinfo=UTC)


def load(name: str):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


claude = load("claude-usage-meters")
kimi = load("kimi-usage-meters")

CLAUDE_TEXT = """Current session: 12.5% used · resets Dec 3, 4am (UTC)
Current week (all models): 40% used · resets Dec 6, 1am (UTC)
Current week (Opus): 70% used · resets Dec 6, 1am (UTC)
"""


class ClaudeTests(unittest.TestCase):
    def test_meters_from_usage_text(self):
        out = claude.meters(CLAUDE_TEXT, NOW)["meters"]
        self.assertEqual([m["id"] for m in out], ["5h", "7d", "7d-opus"])
        self.assertEqual([m["value"] for m in out], [12.5, 40.0, 70.0])
        self.assertEqual(out[1]["resetsAt"], "2026-12-06T01:00:00Z")
        self.assertEqual([m.get("primary") for m in out], [None, True, None], "the weekly limit is the one on the chip")

    def test_projection_is_the_used_share_scaled_to_the_whole_window(self):
        week = claude.meters(CLAUDE_TEXT, NOW)["meters"][1]
        # 3 of 7 days remain, so 4 have passed: 40% * 7 / 4
        self.assertEqual(week["projected"], 70.0)

    def test_reset_without_a_year_picks_the_nearest_one(self):
        late = datetime(2026, 12, 30, 12, 0, tzinfo=UTC)
        self.assertEqual(claude.parse_reset("Jan 2, 3am", late), datetime(2027, 1, 2, 3, 0, tzinfo=UTC))
        early = datetime(2027, 1, 1, 0, 30, tzinfo=UTC)
        self.assertEqual(claude.parse_reset("Dec 31, 11pm", early), datetime(2026, 12, 31, 23, 0, tzinfo=UTC), "just passed, in the old year")
        self.assertIsNone(claude.parse_reset("someday", NOW))

    def test_missing_weekly_limit_is_an_error_not_a_guess(self):
        with self.assertRaises(SystemExit):
            claude.meters("Current session: 5% used", NOW)

    def test_a_limit_without_a_reset_time_still_shows(self):
        out = claude.meters("Current week (all models): 10% used", NOW)["meters"]
        self.assertEqual(out[0]["value"], 10.0)
        self.assertNotIn("resetsAt", out[0])
        self.assertNotIn("projected", out[0])

    def test_input_file_prints_json(self):
        path = HERE / "_claude_sample.txt"
        path.write_text(CLAUDE_TEXT)
        try:
            done = subprocess.run([sys.executable, str(HERE / "claude-usage-meters.py"), "--input", str(path)], capture_output=True, text=True, check=True)
        finally:
            path.unlink()
        self.assertEqual(len(json.loads(done.stdout)["meters"]), 3)


class ClaudeIsolationTests(unittest.TestCase):
    def run_usage(self, config: Path, inspect):
        seen = {}

        def fake_run(command, **kwargs):
            seen["command"], seen["env"] = command, kwargs["env"]
            seen["during"] = inspect(Path(kwargs["env"]["CLAUDE_CONFIG_DIR"])) if "CLAUDE_CONFIG_DIR" in kwargs["env"] else None
            return subprocess.CompletedProcess(command, 0, stdout=CLAUDE_TEXT)

        env = {"CLAUDE_CONFIG_DIR": str(config), "ANTHROPIC_API_KEY": "kept-out-by-main"}
        return claude.usage_text(env, fake_run), seen

    def test_only_the_login_is_linked_and_the_directory_is_removed(self):
        with tempfile.TemporaryDirectory() as root:
            config = Path(root)
            (config / ".credentials.json").write_text("not-read")
            (config / "projects").mkdir()
            (config / "projects" / "session.jsonl").write_text("not-linked")
            text, seen = self.run_usage(config, lambda d: ([p.name for p in d.iterdir()], (d / ".credentials.json").readlink()))
            scratch = Path(seen["env"]["CLAUDE_CONFIG_DIR"])
            self.assertEqual(text, CLAUDE_TEXT)
            self.assertEqual(seen["command"], ["claude", "-p", "/usage", "--no-session-persistence"])
            self.assertEqual(seen["during"], ([".credentials.json"], config / ".credentials.json"))
            self.assertNotEqual(scratch, config)
            self.assertFalse(scratch.exists())
            self.assertEqual((config / ".credentials.json").read_text(), "not-read")

    def test_a_replaced_login_link_warns_and_an_untouched_one_does_not(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / ".credentials.json").write_text("not-read")

            def replace(command, **kwargs):
                link = Path(kwargs["env"]["CLAUDE_CONFIG_DIR"]) / ".credentials.json"
                link.unlink()
                link.write_text("renewed")
                return subprocess.CompletedProcess(command, 0, stdout=CLAUDE_TEXT)

            def keep(command, **kwargs):
                return subprocess.CompletedProcess(command, 0, stdout=CLAUDE_TEXT)

            for run, warned in ((replace, True), (keep, False)):
                err = io.StringIO()
                with contextlib.redirect_stderr(err):
                    claude.usage_text({"CLAUDE_CONFIG_DIR": root}, run)
                self.assertEqual("was renewed" in err.getvalue(), warned)
            self.assertEqual((Path(root) / ".credentials.json").read_text(), "not-read")

    def test_without_a_credentials_file_the_normal_directory_is_used(self):
        with tempfile.TemporaryDirectory() as root:
            _, seen = self.run_usage(Path(root), lambda d: None)
            self.assertEqual(seen["env"]["CLAUDE_CONFIG_DIR"], root)
            self.assertEqual(list(Path(root).iterdir()), [])


KIMI_JSON = {"usages": {"limit_5h": {"used_ratio": 0.25, "reset_time": "2026-12-03T03:30:00Z"}, "limit_7d": {"used_ratio": 0.5, "reset_time": "2026-12-06T01:00:00Z"}}}


class KimiTests(unittest.TestCase):
    def test_meters_from_api_answer(self):
        out = kimi.meters(KIMI_JSON, NOW)["meters"]
        self.assertEqual([(m["id"], m["value"]) for m in out], [("5h", 25.0), ("7d", 50.0)])
        self.assertEqual([m.get("primary") for m in out], [None, True])
        self.assertEqual(out[1]["projected"], 87.5)  # 3 of 7 days remain: 50% * 7 / 4

    def test_only_the_limits_present_are_shown(self):
        out = kimi.meters({"usages": {"limit_5h": {"used_ratio": 0.1}}}, NOW)["meters"]
        self.assertEqual([m["id"] for m in out], ["5h"])
        self.assertTrue(out[0]["primary"], "with no weekly limit the first one is primary")
        self.assertNotIn("resetsAt", out[0])

    def test_an_answer_without_limits_is_an_error(self):
        with self.assertRaises(SystemExit):
            kimi.meters({"usages": {}}, NOW)

    def test_the_kimi_key_is_taken_from_the_omp_credential_export(self):
        export = {
            "version": 1,
            "credentials": [
                {"provider": "openrouter", "credential": {"type": "api_key", "key": "other"}},
                {"provider": "kimi-coding", "credential": {"type": "api_key", "key": "kimi-secret"}},
            ],
        }
        self.assertEqual(kimi.kimi_key(export), "kimi-secret")

    def test_a_missing_kimi_key_fails_without_echoing_credentials(self):
        export = {"credentials": [{"provider": "openrouter", "credential": {"type": "api_key", "key": "other-secret"}}]}
        with self.assertRaises(SystemExit) as raised:
            kimi.kimi_key(export)
        self.assertNotIn("other-secret", str(raised.exception.code))


if __name__ == "__main__":
    unittest.main()
