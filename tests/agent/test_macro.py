"""V2 macro-loop tests: QA-driven goal convergence with deterministic stubs."""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from tools.agent import macro as macro_mod
from tools.agent import pi
from tools.validation.cli import git, save

OK_REVIEW = {"approved": True, "findings": []}


def qa_fix(objective="make value fixed", paths=("value.txt",)):
    return dict(action="FIX", objective=objective, allowed_paths=list(paths), reason="check fails")


class MacroTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / "source"
        self.root.mkdir()
        git(self.root, "init", "-q")
        (self.root / "value.txt").write_text("before")
        (self.root / "tests/agent_cases").mkdir(parents=True)
        (self.root / "tests/agent_cases/test_seed.py").write_text(
            "import unittest\nclass T(unittest.TestCase):\n"
            "    def test_seed(self):\n        self.assertTrue(True)\n")
        git(self.root, "add", ".")
        git(self.root, "-c", "user.email=t@localhost", "-c", "user.name=t",
            "commit", "--no-gpg-sign", "-qm", "fixture")
        self.base = git(self.root, "rev-parse", "HEAD")
        self.state = self.root.parent / "state"
        self.policy = {"checks": {
            "obs": {"steps": [["{python}", "-c",
                "from pathlib import Path;import sys;sys.exit(Path('value.txt').read_text()!='fixed')"]]},
            "obs-after": {"steps": [["{python}", "-c",
                "from pathlib import Path;import sys;sys.exit(Path('value.txt').read_text()!='after')"]]},
            "test.agent.cases": {"steps": [["{python}", "-B", "-m", "unittest",
                                            "discover", "-s", "tests/agent_cases"]]},
            "dirty": {"steps": [["{python}", "-c",
                "from pathlib import Path;Path('dirty.txt').write_text('x')"]]},
            "blocked.metal": {"blocked": "requires Apple SDK"},
            "failing": {"steps": [["{python}", "-c", "import sys;sys.exit(1)"]]},
        }}

    def goals(self, **overrides):
        goal = dict(id="A1", title="make value fixed", spec="value.txt must read fixed",
                    acceptance=["obs"], dependencies=[], allowed_paths=["value.txt"],
                    context=[], test_globs=["tests/agent_cases/test_*.py"], checks=[],
                    priority=1, max_repairs=1, max_test_revisions=1)
        goal.update(overrides.pop("goal", {}))
        doc = dict(milestone="M1", authorized=True, base=self.base, model="fake",
                   review_model="fake", engineer_mode="fast", goals=[goal],
                   milestone_checks=[],
                   budget=dict(max_seconds=3600, max_tasks=20, max_cost_usd=5,
                               max_no_progress=3, min_free_gb=0))
        doc.update(overrides)
        return doc

    def make(self, doc, create=True):
        m = macro_mod.Macro(self.root, self.state, doc, self.policy, create)
        self.addCleanup(m.db.close)
        return m

    def fake_implement(self, value):
        def implement(work, out, model, task, feedback):
            (Path(work) / "value.txt").write_text(value)
            git(work, "add", "value.txt")
            git(work, "-c", "user.email=agent@localhost", "-c", "user.name=agent",
                "commit", "--no-gpg-sign", "-qm", task["id"])
            return git(work, "rev-parse", "HEAD")
        return implement

    def route_ask(self, qa_responses, review=OK_REVIEW, investigator=None):
        queue = qa_responses if isinstance(qa_responses, list) else None

        def ask(out, model, payload):
            role = payload.get("role")
            if role == "qa":
                if queue is not None:
                    return queue.pop(0)
                return qa_responses() if callable(qa_responses) else dict(qa_responses)
            if role == "review":
                return dict(review)
            if role == "investigator" and investigator is not None:
                return dict(investigator)
            raise AssertionError("unexpected role " + str(role))
        return ask

    def test_continuous_candidate_survives_repair(self):
        doc = self.goals(continuous=True, goal={"checks": ["obs"]})
        run = self.make(doc)
        seen = []
        def implement(work, out, model, task, feedback):
            seen.append((Path(work) / "value.txt").read_text())
            value = "partial" if len(seen) == 1 else "fixed"
            return self.fake_implement(value)(work, out, model, task, feedback)
        with patch.object(pi, "ask", side_effect=self.route_ask([qa_fix()])), \
                patch.object(pi, "implement", side_effect=implement):
            self.assertEqual(run.run(), "CONVERGED", run.ledger)
        self.assertTrue(run.verify())
        sealed = run.ledger["final_checks"]["obs"]
        (self.state / sealed["folder"] / "result.json").write_text("{}")
        with self.assertRaises(ValueError):
            run.verify()
        self.assertEqual(seen, ["before", "partial"])
        self.assertEqual((self.root / "value.txt").read_text(), "before")

    def test_resume_after_candidate_commit(self):
        doc = self.goals(continuous=True, goal={"checks": ["obs"]})
        run = self.make(doc)
        def interrupted(*args):
            raise KeyboardInterrupt()
        with patch.object(pi, "ask", side_effect=self.route_ask([qa_fix()])), \
                patch.object(pi, "implement", side_effect=self.fake_implement("fixed")), \
                patch.object(run, "review", side_effect=interrupted):
            with self.assertRaises(KeyboardInterrupt):
                run.run()
        candidate = run.ledger["goals"]["A1"]["checkpoint"]["candidate"]
        resumed = self.make(doc, create=False)
        with patch.object(pi, "ask", side_effect=self.route_ask([])), \
                patch.object(pi, "implement", side_effect=AssertionError("implemented twice")):
            self.assertEqual(resumed.run(), "CONVERGED", resumed.ledger)
        self.assertEqual(resumed.head, candidate)
        self.assertTrue(resumed.verify())

    def test_resume_after_ref_before_ledger(self):
        doc = self.goals(continuous=True)
        run = self.make(doc)
        original = run.advance_integration
        def crash(sha):
            original(sha)
            raise KeyboardInterrupt()
        with patch.object(pi, "ask", side_effect=self.route_ask([qa_fix()])), \
                patch.object(pi, "implement", side_effect=self.fake_implement("fixed")), \
                patch.object(run, "advance_integration", side_effect=crash):
            with self.assertRaises(KeyboardInterrupt):
                run.run()
        resumed = self.make(doc, create=False)
        with patch.object(pi, "ask", side_effect=AssertionError("unexpected model call")):
            self.assertEqual(resumed.run(), "CONVERGED", resumed.ledger)
        self.assertTrue(resumed.verify())

    def test_fix_fast_flow_converges(self):
        doc = self.goals()
        self.make(doc)
        run = self.make(doc, create=False)
        with patch.object(pi, "ask", side_effect=self.route_ask([qa_fix()])), \
                patch.object(pi, "implement", side_effect=self.fake_implement("fixed")):
            self.assertEqual(run.run(), "CONVERGED")
        entry = run.ledger["goals"]["A1"]
        self.assertEqual(entry["status"], "SATISFIED")
        self.assertEqual(entry["evidence"]["obs"]["status"], "PASS")
        new_head = git(self.state / "repo", "rev-parse", "refs/agent/M1")
        self.assertNotEqual(new_head, self.base)
        self.assertEqual(run.ledger["integration_head"], new_head)
        self.assertTrue(run.verify())
        self.assertIn("A1", (self.state / "dashboard.html").read_text(encoding="utf8"))

    def test_test_add_red_then_implement_green(self):
        doc = self.goals(engineer_mode="tools",
                         goal=dict(acceptance=["obs-after"], checks=["test.agent.cases"]))
        self.make(doc)
        run = self.make(doc, create=False)
        launches = []

        def fake_launch(out, model, role, prompt, **kwargs):
            launches.append(role)
            work = Path(kwargs["cwd"])
            if role == "qa":
                (work / "tests/agent_cases/test_gap.py").write_text(
                    "import unittest\nfrom pathlib import Path\n"
                    "class T(unittest.TestCase):\n"
                    "    def test_gap(self):\n"
                    "        self.assertEqual(Path('value.txt').read_text(), 'after')\n")
            elif role == "engineer":
                (work / "value.txt").write_text("after")
            else:
                raise AssertionError("unexpected role " + role)
            return dict(role=role, usage=dict(turns=1, tokens=1, cost_usd=0.0))

        qa_flow = [dict(action="TEST_ADD", objective="add red test",
                        test_globs=["tests/agent_cases/test_*.py"], reason="no test")]
        with patch.object(pi, "ask", side_effect=self.route_ask(qa_flow)), \
                patch.object(pi, "launch", side_effect=fake_launch):
            self.assertEqual(run.run(), "CONVERGED")
        self.assertEqual(launches, ["qa", "engineer"])
        entry = run.ledger["goals"]["A1"]
        self.assertEqual(entry["status"], "SATISFIED")
        self.assertEqual(entry["test_files"], ["tests/agent_cases/test_gap.py"])
        head = git(self.state / "repo", "rev-parse", "refs/agent/M1")
        files = git(self.state / "repo", "ls-tree", "-r", "--name-only", head).splitlines()
        self.assertIn("tests/agent_cases/test_gap.py", files)
        self.assertTrue(run.verify())

    def test_contest_test_returns_test_to_qa(self):
        doc = self.goals(engineer_mode="tools",
                         goal=dict(acceptance=["obs-after"], checks=["test.agent.cases"]))
        self.make(doc)
        run = self.make(doc, create=False)

        def fake_launch(out, model, role, prompt, **kwargs):
            work = Path(kwargs["cwd"])
            if role == "qa":
                (work / "tests/agent_cases/test_gap.py").write_text(
                    "import unittest\nfrom pathlib import Path\n"
                    "class T(unittest.TestCase):\n"
                    "    def test_gap(self):\n"
                    "        self.assertEqual(Path('value.txt').read_text(), 'after')\n")
                return dict(role=role, usage=dict(turns=1, tokens=1, cost_usd=0.0))
            if role == "engineer":
                log = Path(out) / "engineer.log"
                log.write_text("CONTEST_TEST: locked test contradicts the contract\n")
                return dict(role=role, log=str(log),
                            usage=dict(turns=1, tokens=1, cost_usd=0.0))
            raise AssertionError("unexpected role " + role)

        qa_flow = [
            dict(action="TEST_ADD", objective="add red test",
                 test_globs=["tests/agent_cases/test_*.py"], reason="no test"),
            dict(action="GATE_PROPOSAL", reason="owner must decide the contract"),
        ]
        with patch.object(pi, "ask", side_effect=self.route_ask(
                    qa_flow, investigator=dict(test_fault=True,
                                               detail="test asserts a contract-invalid value"))), \
                patch.object(pi, "launch", side_effect=fake_launch):
            self.assertEqual(run.run(), "PARTIAL_DEFERRED")
        entry = run.ledger["goals"]["A1"]
        self.assertEqual(entry["status"], "WAITING_OWNER_GATE")
        self.assertEqual(entry["revisions"], 1)
        self.assertIsNone(entry["test_sha"])
        events = [r["status"] for r in run.db.execute("SELECT status FROM events")]
        self.assertIn("TEST_RETURNED", events)

    def test_blocked_acceptance_defers_goal(self):
        doc = self.goals(goal=dict(acceptance=["blocked.metal"]))
        self.make(doc)
        run = self.make(doc, create=False)
        with patch.object(pi, "ask", side_effect=AssertionError("QA must not run")):
            self.assertEqual(run.run(), "PARTIAL_DEFERRED")
        entry = run.ledger["goals"]["A1"]
        self.assertEqual(entry["status"], "DEFERRED_EXTERNAL")
        self.assertIn("blocked", entry["reason"])
        self.assertTrue(run.verify())

    def test_dirty_check_halts_as_gate_defect(self):
        doc = self.goals(goal=dict(acceptance=["dirty"]))
        self.make(doc)
        run = self.make(doc, create=False)
        with patch.object(pi, "ask", side_effect=AssertionError("QA must not run")):
            self.assertEqual(run.run(), "HALTED")
        self.assertEqual(run.ledger["status"], "HALTED")
        self.assertIn("gate defect", run.ledger["reason"])

    def test_budget_max_seconds_halts(self):
        doc = self.goals(budget=dict(max_seconds=10, max_tasks=20, max_cost_usd=5,
                                     max_no_progress=3, min_free_gb=0))
        self.make(doc)
        ledger_path = self.state / "ledger.json"
        ledger = json.loads(ledger_path.read_text())
        ledger["started_at"] = time.time() - 100
        save(ledger_path, ledger)
        run = self.make(doc, create=False)
        self.assertEqual(run.run(), "HALTED")
        self.assertIn("max_seconds", run.ledger["reason"])

    def test_low_disk_pauses(self):
        doc = self.goals(budget=dict(max_seconds=3600, max_tasks=20, max_cost_usd=5,
                                     max_no_progress=3, min_free_gb=1))
        self.make(doc)
        run = self.make(doc, create=False)
        with patch.object(macro_mod.shutil, "disk_usage",
                          return_value=SimpleNamespace(free=0)):
            self.assertEqual(run.run(), "PAUSED_LOW_DISK")

    def test_oscillation_exhausts_goal(self):
        doc = self.goals(goal=dict(acceptance=["failing"], checks=["failing"], max_repairs=3))
        self.make(doc)
        run = self.make(doc, create=False)
        with patch.object(pi, "ask", side_effect=self.route_ask(lambda: qa_fix())), \
                patch.object(pi, "implement", side_effect=self.fake_implement("fixed")):
            self.assertEqual(run.run(), "HALTED")
        entry = run.ledger["goals"]["A1"]
        self.assertEqual(entry["status"], "EXHAUSTED")
        self.assertIn("oscillation", entry["reason"])
        self.assertLessEqual(entry["attempts"], 8)


if __name__ == "__main__":
    unittest.main()
