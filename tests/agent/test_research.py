import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tools.agent import compare, continuity, device, experiment, mission, recapture, pi


class ResearchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()

    def test_digest(self):
        (self.root / "0.log").write_text("foo.cpp:13: error E23 token=secrettext\n")
        row = dict(commands=[dict(log="0.log", exit_code=1)])
        result = continuity.diagnostic(self.root, row)
        self.assertNotIn("secrettext", str(result))
        def fingerprint(line, error):
            return continuity.signature({"build": dict(status="FAIL", diagnostic={
                "errors": [f"foo.cpp:{line}: error {error}"]})})
        a, b = fingerprint(1, "E23"), fingerprint(1, "E24")
        self.assertEqual(a, fingerprint(2, "E23"))
        self.assertFalse(continuity.stalled([a, b, a]))
        self.assertTrue(continuity.stalled([a, b] * 3))
        self.assertTrue(continuity.stalled([a] * 3))

    def test_session_scope(self):
        def path(goal="G1", paths=("x",)):
            return continuity.session_file(self.root, "key", goal, "model", "base", paths, [])
        self.assertEqual(path(), path())
        self.assertNotEqual(path(), path("G2"))
        self.assertNotEqual(path(), path(paths=("x", "y")))

    def test_resume_usage(self):
        session = self.root / "prior.jsonl"
        line = json.dumps(dict(type="message", message=dict(role="assistant", usage={
            "totalTokens": 100, "cost": {"total": 1}}))) + "\n"
        session.write_text(line, encoding="utf8")
        def execute(argv, *args, **kwargs):
            self.assertEqual(argv[argv.index("--session")+1], str(session))
            with session.open("a", encoding="utf8") as out:
                out.write(line)
            return 0
        with patch.object(pi, "run_process", side_effect=execute), \
                patch.object(pi, "pi_command", return_value=["pi"]), \
                patch.object(pi, "no_mcp_flag", return_value=False):
            pi.launch(self.root, "m", "engineer", "work", cwd=self.root,
                      allowed_paths=["x"], write_mode="exact", resume_session=session,
                      max_turns=1, max_cost_usd=1)
        self.assertEqual(pi.session_metrics(self.root / "engineer.session.jsonl")["tokens"], 100)
        self.assertEqual(pi.session_metrics(session)["turns"], 2)

    def test_plan(self):
        profile = json.loads((Path(__file__).resolve().parents[2] /
                             "roadmap/agent/goals-mixed.example.json").read_text())
        plan = dict(steps=[dict(id="G101", objective="fix", context=["src/one.h"])])
        checks = {"runtime.resize": {}, "test.agent.cases": {}}
        doc = mission.compile_plan(profile, "preserve quality", "a"*40, plan, ["src/one.h"], checks)
        self.assertFalse(doc["authorized"])
        self.assertEqual(doc["goals"][0]["acceptance"], profile["goals"][0]["acceptance"])
        with self.assertRaises(ValueError):
            mission.compile_plan(profile, "x", "a"*40, plan, [], checks)

    def test_present(self):
        self.assertTrue(experiment.timing([1000/60]*36000)["passed"])
        self.assertFalse(experiment.timing([20]*30000)["passed"])
        with self.assertRaises(ValueError):
            experiment.timing([7]*90000, 144)

    def test_images(self):
        from PIL import Image
        a, b = self.root / "a.png", self.root / "b.png"
        Image.new("RGB", (16, 16), "white").save(a)
        Image.new("RGB", (16, 16), "black").save(b)
        def check(end):
            return experiment.quality([a, a], [a, end], [[0, 0, 5, 5]],
                                      dict(min_ssim=.98, max_local=.03, max_rgb=.03, max_flicker=.01))
        self.assertTrue(check(a)["passed"])
        self.assertFalse(check(b)["passed"])

    def test_reused_capture(self):
        row = {"capture": {"sha256": "same"}}
        with self.assertRaises(ValueError):
            recapture.verify(self.root, dict(before=row, after=row), "one", "two")

    def test_restore(self):
        d = device.Android("device", self.root)
        d.lock.write_text(json.dumps(dict(serial="device", settings={"peak_refresh_rate": "null"})))
        with patch.object(d, "adb", side_effect=OSError):
            with self.assertRaises(OSError):
                d.restore()
        self.assertTrue(d.lock.exists())
        with patch.object(d, "adb", return_value="null"):
            d.restore()
        self.assertFalse(d.lock.exists())

    def test_blind_score(self):
        rows = [dict(group=g, task=i, cluster=i, category=i//10, repeat=j, protocol="p",
                     base="sha", verified=(g != "D" or j != 0), over_budget=False,
                     violation=False, cost=1, seconds=12, interventions=0)
                for i in range(40) for j in range(3) for g in ("P", "D", "O")]
        self.assertTrue(compare.score(rows)["passed"])
        rows[0]["cost"] = None
        self.assertFalse(compare.score(rows)["passed"])
        with self.assertRaises(ValueError):
            compare.score(rows[1:])


    def test_staged_edit(self):
        from types import SimpleNamespace
        from tools.agent import cli_adapters
        call = SimpleNamespace(out=self.root, runtime="codex", model="fixture", limits={})
        target = self.root / "file.cpp"
        target.write_text("before")
        def apply(*args, staging, **kwargs):
            (staging / "file.cpp").write_text("after")
        with patch.object(cli_adapters, "ask", side_effect=apply):
            cli_adapters.edit_copy(call, self.root, ["file.cpp"], [], {})
        self.assertEqual(target.read_text(), "after")
        def invalid(*args, staging, **kwargs):
            (staging / "file.cpp").write_text("unapproved")
            (staging / "extra.cpp").write_text("invalid")
        with patch.object(cli_adapters, "ask", side_effect=invalid), self.assertRaises(ValueError):
            cli_adapters.edit_copy(call, self.root, ["file.cpp"], [], {})
        self.assertEqual(target.read_text(), "after")

    def test_paired_lab_evidence(self):
        from PIL import Image
        def file(path, data=None):
            target = self.root / path
            if data is not None:
                target.write_text(json.dumps(data))
            return dict(file=path, sha256=experiment.digest(target))
        Image.new("RGB", (4, 4), "blue").save(self.root / "test.png")
        settings = dict.fromkeys("scene_hash camera_hash resolution quality driver sdk gpu "
                                 "device seed animation exposure color_space".split(), "fixture")
        settings["build"] = "Release"
        def sample(kind, n):
            name = kind + str(n)
            binary = file(kind, kind)
            report = file(kind + ".json", dict(backend="vulkan", sha=kind, enabled=True,
                                                binary_sha256=binary["sha256"], errors=[]))
            present = file(name, dict(id=name, intervals_ms=[1000/60]*36000, source="display",
                                      refresh_hz=[60], temperature_c=[36]))
            return dict(id=name, sha=kind, settings=settings, binary=binary, validation=True,
                        capture_during_timing=False, backend="vulkan", validation_report=report,
                        present=present, frames=[file("test.png")]*2)
        spec = dict(settings=settings, base_sha="base", candidate_sha="candidate",
                    pairs=[dict(first="candidate" if i % 2 else "base", base=sample("base", i),
                                candidate=sample("candidate", i)) for i in range(3)],
                    temp_min=30, temp_max=45, regions=[[0, 0, 2, 2]], noise_fps=.5,
                    limits=dict(min_ssim=.98, max_local=.01, max_rgb=.01, max_flicker=.01))
        result = experiment.evaluate(self.root, spec, "candidate")
        self.assertTrue(result["passed"])
        self.assertFalse(result["improvement_proven"])
        (self.root / "candidate").write_text("tampered")
        with self.assertRaises(ValueError):
            experiment.evaluate(self.root, spec, "candidate")
