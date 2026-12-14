import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tools.agent.core import ordered, policy_checks
from tools.agent.orchestrator import Run
from tools.validation.cli import git, run_case


def edit(old, new, name="value.txt"):
    return {"edits": [{"path": name, "old": old, "new": new}]}


OK = {"approved": True, "findings": []}


class RunnerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / "source"
        self.root.mkdir()
        git(self.root, "init", "-q")
        (self.root / "value.txt").write_text("before")
        git(self.root, "add", ".")
        git(self.root, "-c", "user.email=test@localhost", "-c", "user.name=test",
            "commit", "--no-gpg-sign", "-qm", "fixture")
        self.base = git(self.root, "rev-parse", "HEAD")
        self.state = self.root.parent / "state"
        self.policy = {"checks": {"observable": {"steps": [["{python}", "-c",
            "from pathlib import Path;import sys;sys.exit(Path('value.txt').read_text()!='after')"]]}}}
        self.task = dict(id="A", allowed_paths=["value.txt"], context=[], objective="change",
                         dependencies=[], required_checks=["observable"], max_repairs=3)
        self.plan = dict(milestone="test", authorized=True, model="fake", review_model="fake",
                         tasks=[self.task], milestone_checks=[], base=self.base)

    def runner(self, create=True):
        run = Run(self.root, self.state, self.plan, self.policy, create)
        self.addCleanup(run.db.close)
        return run

    def test_contract(self):
        self.task["dependencies"] = ["A"]
        with self.assertRaises(ValueError):
            self.runner()
        self.task["dependencies"] = []
        for bad in ("../file", "tools/file", "tests/any", ".git/config", "AGENTS.md"):
            self.task["allowed_paths"] = [bad]
            with self.assertRaises(ValueError):
                ordered(self.plan, self.policy["checks"])
        with self.assertRaises(ValueError):
            policy_checks({"checks": {"empty": {}}})

    def test_preview(self):
        self.plan["authorized"] = False
        with self.assertRaises(ValueError):
            self.runner().run()
        self.plan["authorized"] = True
        with self.assertRaises(ValueError):
            self.runner(False)

    def test_missing_inputs(self):
        self.policy["checks"]["observable"]["requires"] = ["missing"]
        run = self.runner()
        with patch("tools.agent.pi.ask") as ask:
            self.assertFalse(run.run())
            ask.assert_not_called()
        self.assertEqual(run.row("A")["status"], "BLOCKED")

    def test_fail_repair_checkpoint_resume_tamper(self):
        run = self.runner()
        with patch("tools.agent.pi.ask", side_effect=[
                edit("before", "incorrect"), edit("incorrect", "after"), OK]) as ask:
            self.assertTrue(run.run())
            self.assertEqual(ask.call_count, 3)
        self.assertEqual(git(self.root, "rev-parse", "HEAD"), self.base)
        self.assertEqual((self.root / "value.txt").read_text(), "before")
        run.db.close()
        resumed = self.runner(False)
        with patch("tools.agent.pi.ask") as ask:
            self.assertTrue(resumed.run())
            ask.assert_not_called()
        log = self.state / resumed.row("A")["folder"] / "observable/0.log"
        log.write_text("tampered")
        with self.assertRaisesRegex(ValueError, "stale evidence"):
            resumed.verify_chain()

    def test_repeated_unauthorized(self):
        run = self.runner()
        with patch("tools.agent.pi.ask", return_value=edit("before", "after", "other")) as ask:
            self.assertFalse(run.run())
            self.assertFalse(run.run())
            self.assertEqual(ask.call_count, 2)
        self.assertEqual(run.row("A")["status"], "EXHAUSTED")

    def test_interrupted_review(self):
        run = self.runner()
        with patch("tools.agent.pi.ask", side_effect=[edit("before", "after"), KeyboardInterrupt]):
            with self.assertRaises(KeyboardInterrupt):
                run.run()
        sha = run.row("A")["sha"]
        run.db.close()
        resumed = self.runner(False)
        with patch("tools.agent.pi.ask", return_value=OK) as ask:
            self.assertTrue(resumed.run())
            self.assertEqual(ask.call_count, 1)
        self.assertEqual(sha, resumed.row("A")["sha"])

    def test_high_review(self):
        self.task["max_repairs"] = 0
        run = self.runner()
        review = {"approved": True, "findings": [{"severity": "high", "detail": "bug"}]}
        with patch("tools.agent.pi.ask", side_effect=[edit("before", "after"), review]):
            self.assertFalse(run.run())
        self.assertEqual(run.row("A")["status"], "EXHAUSTED")

    def test_timeout_and_missing_output(self):
        for i, case in enumerate([
            dict(steps=[["{python}", "-c", "import time;time.sleep(10)"]], timeout=1),
            dict(steps=[["{python}", "-V"]], outputs=["missing.png"]),
        ]):
            result = run_case("x", case, self.root, self.state / str(i), self.base)
            self.assertEqual(result["status"], "FAIL")

    def test_ordered_chain_and_pause(self):
        self.plan["tasks"].insert(0, dict(self.task, id="B", dependencies=["A"],
                                          allowed_paths=["extra.txt"]))
        run = self.runner()
        self.assertEqual([t["id"] for t in run.tasks], ["A", "B"])

        def start(*args):
            run.pause(True)
            return edit("before", "after")
        with patch("tools.agent.pi.ask", side_effect=start):
            self.assertFalse(run.run())
        with patch("tools.agent.pi.ask", side_effect=[OK, edit("", "second", "extra.txt"), OK]):
            self.assertTrue(run.run())
        self.assertEqual(run.row("A")["sha"], run.row("B")["base"])
        self.assertEqual(run.row("B")["sha"], run.row("@milestone")["sha"])
