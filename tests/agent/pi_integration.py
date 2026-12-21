"""Exercise two real Pi invocations on a local, deterministic SSE provider."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading
from unittest.mock import patch

from tools.agent import pi


class Endpoint(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.prompts.append(json.dumps(body["messages"]))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, stop in [({"role": "assistant", "content": "remember-1234"}, None), ({}, "stop")]:
            event = dict(id="local", model="fixture", object="chat.completion.chunk", created=1,
                         choices=[dict(index=0, delta=delta, finish_reason=stop)])
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def main():
    with tempfile.TemporaryDirectory() as tmp, HTTPServer(("127.0.0.1", 0), Endpoint) as http:
        root = Path(tmp).resolve()
        profile = root / "profile"
        profile.mkdir()
        http.prompts = []
        model = dict(api="openai-completions", baseUrl=f"http://127.0.0.1:{http.server_port}/v1",
                     apiKey="local-only", models=[dict(id="fixture")])
        (profile / "models.json").write_text(json.dumps({"providers": {"fixture": model}}))
        threading.Thread(target=http.serve_forever, daemon=True).start()
        try:
            with patch.dict(os.environ, PI_CODING_AGENT_DIR=str(profile), NO_PROXY="127.0.0.1"):
                for index in range(2):
                    out = root / str(index)
                    out.mkdir()
                    try:
                        pi.launch(out, "fixture/fixture", "engineer", f"task-{index}",
                                  cwd=root, allowed_paths=["value.txt"], write_mode="exact",
                                  timeout=40, resume_session=root / "continuous.jsonl")
                    except Exception:
                        for path in out.glob("*.log"):
                            print(path.read_text(encoding="utf8", errors="replace")[-800:])
                        raise
                    if pi.session_metrics(out / "engineer.session.jsonl")["turns"] != 1:
                        raise AssertionError("unexpected billed turns")
            if len(http.prompts) != 2 or not all(
                    term in http.prompts[1] for term in ("task-0", "remember-1234", "task-1")):
                raise AssertionError("context did not survive CLI restart")
            print("PASS Pi resumed the engineer transcript and billed one turn per invocation")
        finally:
            http.shutdown()


if __name__ == "__main__":
    main()
