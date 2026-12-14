"""Read-only HTML progress panel (V2 Phase 2)."""
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from urllib.request import urlopen

from tools.agent import dashboard
from tools.validation.cli import save


def session_lines(role_tool="read", path="render/RenderDevice.cpp", usage=True):
    rows = [dict(type="session", version=3, id="x", timestamp="2026-01-01T00:00:00Z")]
    rows.append(dict(type="message", timestamp="2026-01-01T00:00:01Z",
                     message=dict(role="user", content="do it")))
    content = [dict(type="toolCall", id="c1", name=role_tool, arguments=dict(path=path, content="x")),
               dict(type="text", text="finished the task")]
    rows.append(dict(type="message", timestamp="2026-01-01T00:00:02Z",
                     message=dict(role="assistant", content=content,
                                  usage=dict(totalTokens=120, cost=dict(total=0.5)))))
    return "\n".join(json.dumps(r) for r in rows) + "\n"


class DashboardTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name) / "run-1"
        self.state.mkdir()
        save(self.state / "contract.json", dict(
            base="a" * 40,
            goals=dict(milestone="M1", budget=dict(max_tasks=4, max_cost_usd=3, max_seconds=100),
                       goals=[dict(id="A201", title="split targets", spec="split")])))
        save(self.state / "ledger.json", dict(
            milestone="M1", status="RUNNING", base="a" * 40, integration_head="b" * 40,
            accumulated_cost_usd=0.5, elapsed_seconds=12,
            goals={"A201": dict(status="IN_PROGRESS", reason="waiting on review",
                                test_sha="c" * 40, revisions=1,
                                evidence={"test.agent.cases": dict(status="FAIL",
                                                                   reason="exit 1")})}))
        attempt = self.state / "A201-attempt-1"
        attempt.mkdir()
        (attempt / "engineer.session.jsonl").write_text(session_lines("edit", "render/RenderDevice.cpp"))
        (attempt / "review.session.jsonl").write_text(session_lines("read", "render/RenderDevice.cpp"))
        (attempt / "policy-audit.jsonl").write_text("\n".join(json.dumps(x) for x in [
            dict(at="t1", role="engineer", tool="write", path="render/RenderDevice.cpp",
                 allow=True, reason="allowed"),
            dict(at="t2", role="engineer", tool="write", path="validation/policies/windows.json",
                 allow=False, reason="protected domain 1"),
        ]) + "\n")
        check = attempt / "test.agent.cases"
        check.mkdir()
        save(check / "result.json", dict(check="test.agent.cases", status="FAIL",
                                         reason="exit 1", seconds=3.5, sha="b" * 40))
        db = sqlite3.connect(self.state / "state.sqlite")
        db.executescript("""
            CREATE TABLE config(key,base,paused);
            CREATE TABLE tasks(id PRIMARY KEY,status,base,sha,attempts,folder,seal,reason);
            CREATE TABLE events(seq INTEGER PRIMARY KEY,at DEFAULT CURRENT_TIMESTAMP,
                                task,status,sha,folder,reason);
            INSERT INTO tasks VALUES('A201','IN_PROGRESS','aaaaaaaa','bbbbbbbb',1,'A201-attempt-1',NULL,'');
            INSERT INTO events(task,status,sha,folder,reason) VALUES('A201','VALIDATING','b','x','');
        """)
        db.commit()
        db.close()

    def test_collect_and_render(self):
        data = dashboard.collect(self.state)
        self.assertEqual(data["milestone"], "M1")
        self.assertEqual(data["status"], "RUNNING")
        self.assertEqual(data["goals"][0]["id"], "A201")
        self.assertEqual(data["goals"][0]["status"], "IN_PROGRESS")
        roles = sorted(a["role"] for a in data["agents"])
        self.assertEqual(roles, ["engineer", "review"])
        engineer = [a for a in data["agents"] if a["role"] == "engineer"][0]
        self.assertEqual(engineer["turns"], 1)
        self.assertEqual(engineer["tokens"], 120)
        self.assertEqual(engineer["cost_usd"], 0.5)
        self.assertEqual(engineer["calls"][0]["name"], "edit")
        self.assertEqual(engineer["calls"][0]["brief"], "render/RenderDevice.cpp")
        self.assertEqual(data["policy"]["blocked"], 1)
        self.assertEqual(data["gates"][0]["check"], "test.agent.cases")
        page = dashboard.render_html(data)
        for text in ("M1", "A201", "IN_PROGRESS", "engineer", "edit", "render/RenderDevice.cpp",
                     "test.agent.cases", "protected domain 1", "block"):
            self.assertIn(text, page)
        self.assertNotIn('http-equiv="refresh"', page)
        self.assertIn('http-equiv="refresh"', dashboard.render_html(data, live=True))

    def test_static_snapshot_and_cli(self):
        out = self.state / "dashboard.html"
        self.assertEqual(dashboard.main(["--state", str(self.state), "--once", str(out)]), 0)
        self.assertIn("A201", out.read_text(encoding="utf8"))
        self.assertTrue(dashboard.write_snapshot(self.state).is_file())

    def test_live_handler(self):
        handler = type("H", (dashboard._Handler,), dict(state=self.state, interval=2.0))
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            body = urlopen(f"http://127.0.0.1:{server.server_port}/", timeout=10).read().decode()
            self.assertIn("A201", body)
            self.assertIn('http-equiv="refresh"', body)
        finally:
            server.shutdown()
            server.server_close()

    def test_empty_state_is_readable(self):
        empty = self.state.parent / "empty"
        empty.mkdir()
        data = dashboard.collect(empty)
        self.assertEqual(data["goals"], [])
        self.assertIn("no agent sessions yet", dashboard.render_html(data))


if __name__ == "__main__":
    unittest.main()
