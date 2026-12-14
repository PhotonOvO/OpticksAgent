"""Explicit offline integration test. Real Pi CLI, temporary profile and loopback SSE fixture."""
import json
import os
from pathlib import Path
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch

from test_runner import RunnerTest, edit, OK


class Endpoint(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        text = json.dumps(body["messages"])
        self.server.calls.append((text, body.get("tools")))
        answer = edit("before", "after") if len(self.server.calls) == 1 else OK
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, stop in [({"role": "assistant", "content": json.dumps(answer)}, None), ({}, "stop")]:
            event = dict(id="fixture", model="fixture", object="chat.completion.chunk", created=1,
                         choices=[dict(index=0, delta=delta, finish_reason=stop)])
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def main():
    fixture = RunnerTest()
    fixture.setUp()
    try:
        profile = fixture.root.parent / "pi"
        profile.mkdir()
        with HTTPServer(("127.0.0.1", 0), Endpoint) as http, patch.dict(
                os.environ, PI_CODING_AGENT_DIR=str(profile), NO_PROXY="127.0.0.1"):
            http.calls = []
            model = dict(api="openai-completions", baseUrl=f"http://127.0.0.1:{http.server_port}/v1",
                         apiKey="local-only", models=[dict(id="fixture")])
            (profile / "models.json").write_text(json.dumps({"providers": {"fixture": model}}))
            extension = Path(__file__).resolve().parents[2] / "tools/agent/mgip.ts"
            commands = subprocess.check_output(
                ["pi", "--offline", "--no-approve", "--no-extensions", "--no-session", "--no-mcp",
                 "--no-skills", "-e", str(extension), "--mode", "rpc"], cwd=fixture.root,
                input='{"type":"get_commands"}\n', text=True, timeout=20)
            fixture.assertIn("mgip", [c["name"] for c in json.loads(commands)["data"]["commands"]])
            threading.Thread(target=http.serve_forever, daemon=True).start()
            fixture.plan.update(model="fixture/fixture", review_model="fixture/fixture")
            run = fixture.runner()
            try:
                if not run.run():
                    for log in fixture.state.glob("attempt-*/*.log"):
                        print(log.name, log.read_text()[:500])
                    raise AssertionError("real CLI failed")
                fixture.assertEqual(len(http.calls), 2)
                for (prompt, tools), role in zip(http.calls, ("implement", "review")):
                    fixture.assertIn(role, prompt)
                    fixture.assertFalse(tools)
                for role in ("implement", "review"):
                    sessions = list(fixture.state.glob("attempt-*/" + role + ".session.jsonl"))
                    fixture.assertEqual(len(sessions), 1, role)
                    fixture.assertIn('"type":"session"', sessions[0].read_text())
            finally:
                http.shutdown()
    finally:
        fixture.doCleanups()


if __name__ == "__main__":
    main()
