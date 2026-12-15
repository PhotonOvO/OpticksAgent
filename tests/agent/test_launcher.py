"""Phase 1 launcher tests: declarative roles, role sessions, watchdog, policy extension."""
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from tools.agent import pi

EXTENSION = Path(__file__).resolve().parents[2] / "tools/agent/opticks_agent_policy/index.ts"

NODE_DRIVER = r"""
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(process.env.OPTICKS_AGENT_EXT).href);
const cases = JSON.parse(fs.readFileSync(process.env.OPTICKS_AGENT_CASES, "utf8"));
const direct = cases.map((c) => mod.decidePolicy(c.event, c.contract));

const handlers = [];
mod.default({ on: (name, fn) => handlers.push([name, fn]), registerTool: () => {} });
const entry = handlers.find(([name]) => name === "tool_call");
if (!entry) throw new Error("tool_call handler missing");
const handled = [];
for (const c of cases.filter((c) => c.handler)) {
  process.env.OPTICKS_AGENT_POLICY = c.contractFile;
  const r = await entry[1](c.event, {});
  handled.push(r ?? null);
}
fs.writeFileSync(process.env.OPTICKS_AGENT_OUT, JSON.stringify({ direct, handled }));
"""


@unittest.skipUnless(shutil.which("node"), "node is required for the TypeScript policy extension")
class PolicyExtensionTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "work"
        for rel, text in {
            "render/RenderDevice.cpp": "// source\n",
            "render/Other.cpp": "// other\n",
            "tests/render/sm01_existing.cpp": "// existing test\n",
            "validation/policies/windows.json": "{}\n",
            "AGENTS.md": "# rules\n",
        }.items():
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        self.audit = self.base / "out" / "policy-audit.jsonl"

    def contract(self, role, mode, allowed=(), globs=(), audit=False):
        return dict(role=role, cwd=str(self.root), allowed_paths=list(allowed),
                    test_globs=list(globs), write_mode=mode,
                    audit=str(self.audit) if audit else None)

    def decide(self, cases):
        cases_file = self.base / "cases.json"
        out_file = self.base / "result.json"
        cases_file.write_text(json.dumps(cases))
        env = dict(os.environ, OPTICKS_AGENT_EXT=str(EXTENSION), OPTICKS_AGENT_CASES=str(cases_file),
                   OPTICKS_AGENT_OUT=str(out_file))
        import subprocess
        script = self.base / "driver.mjs"
        script.write_text(NODE_DRIVER)
        subprocess.run(["node", str(script)], env=env, check=True, timeout=60,
                       capture_output=True, text=True)
        return json.loads(out_file.read_text())

    def test_four_domain_boundary(self):
        engineer = self.contract("engineer", "exact", allowed=["render/RenderDevice.cpp"], audit=True)
        qa = self.contract("qa", "tests-add-only", globs=["tests/render/agent_*.cpp"], audit=True)
        reviewer = self.contract("reviewer", "none")
        cases = [
            # 0 allowed exact write (handler smoke)
            (engineer, dict(toolName="write", input=dict(path="render/RenderDevice.cpp", content="x")), True),
            # 1 path outside task contract (handler smoke, must block + audit)
            (engineer, dict(toolName="write", input=dict(path="render/Other.cpp", content="x")), False),
            # 2 protected domain 1
            (engineer, dict(toolName="write", input=dict(path="validation/policies/windows.json", content="{}")), False),
            # 3 traversal escape
            (engineer, dict(toolName="write", input=dict(path="../escape.txt", content="x")), False),
            # 4 absolute escape
            (engineer, dict(toolName="write", input=dict(path="/etc/passwd", content="x")), False),
            # 5 protected agent rules
            (engineer, dict(toolName="edit", input=dict(path="AGENTS.md")), False),
            # 6 hidden directory
            (engineer, dict(toolName="write", input=dict(path=".git/config", content="x")), False),
            # 7 shell is disabled
            (engineer, dict(toolName="bash", input=dict(command="ls")), False),
            # 8 read-only tool passes
            (engineer, dict(toolName="read", input=dict(path="AGENTS.md")), True),
            # 9 QA adds a new whitelisted test
            (qa, dict(toolName="write", input=dict(path="tests/render/agent_new.cpp", content="// new")), True),
            # 10 QA cannot rewrite an existing test
            (qa, dict(toolName="write", input=dict(path="tests/render/sm01_existing.cpp", content="// weaker")), False),
            # 11 QA tests are add-only: edit is refused
            (qa, dict(toolName="edit", input=dict(path="tests/render/agent_new.cpp")), False),
            # 12 QA cannot write product source
            (qa, dict(toolName="write", input=dict(path="render/RenderDevice.cpp", content="x")), False),
            # 13 reviewer has no write permission
            (reviewer, dict(toolName="write", input=dict(path="render/RenderDevice.cpp", content="x")), False),
        ]
        payload = []
        for index, (contract, event, expected) in enumerate(cases):
            contract_file = self.base / f"contract-{index}.json"
            contract_file.write_text(json.dumps(contract))
            payload.append(dict(contract=contract, contractFile=str(contract_file),
                                event=event, handler=index in (0, 1), expected=expected))
        result = self.decide(payload)
        for (contract, event, expected), got in zip(cases, result["direct"]):
            self.assertEqual(got["allow"], expected, f"{event} -> {got}")
        self.assertIsNone(result["handled"][0])
        self.assertTrue(result["handled"][1]["block"])
        lines = [json.loads(x) for x in self.audit.read_text().splitlines()]
        self.assertEqual([l["allow"] for l in lines], [True, False])
        self.assertEqual(set(lines[0]), {"at", "role", "tool", "path", "allow", "reason"})

    def test_missing_contract_fails_closed(self):
        env = dict(os.environ, OPTICKS_AGENT_EXT=str(EXTENSION), OPTICKS_AGENT_CASES=str(self.base / "c.json"),
                   OPTICKS_AGENT_OUT=str(self.base / "r.json"), OPTICKS_AGENT_SUBAGENT="1")
        env.pop("OPTICKS_AGENT_POLICY", None)
        (self.base / "c.json").write_text(json.dumps([
            dict(contract=None, contractFile=str(self.base / "missing.json"),
                 event=dict(toolName="write", input=dict(path="render/RenderDevice.cpp")),
                 handler=True),
            dict(contract=None, contractFile=str(self.base / "missing.json"),
                 event=dict(toolName="read", input=dict(path="render/RenderDevice.cpp")),
                 handler=True),
        ]))
        script = self.base / "driver2.mjs"
        script.write_text(
            'import * as fs from "node:fs";\n'
            'import { pathToFileURL } from "node:url";\n'
            'const mod = await import(pathToFileURL(process.env.OPTICKS_AGENT_EXT).href);\n'
            'const handlers = []; mod.default({ on: (n, f) => handlers.push([n, f]), registerTool: () => {} });\n'
            'const h = handlers[0][1]; const out = [];\n'
            'for (const c of JSON.parse(fs.readFileSync(process.env.OPTICKS_AGENT_CASES, "utf8"))) {\n'
            '  process.env.OPTICKS_AGENT_POLICY = c.contractFile; out.push((await h(c.event, {})) ?? null);\n'
            '}\n'
            'fs.writeFileSync(process.env.OPTICKS_AGENT_OUT, JSON.stringify(out));\n')
        import subprocess
        subprocess.run(["node", str(script)], env=env, check=True, timeout=60,
                       capture_output=True, text=True)
        blocked, read_allowed = json.loads((self.base / "r.json").read_text())
        self.assertTrue(blocked["block"])
        self.assertIsNone(read_allowed)

    def test_interactive_owner_session_is_inert(self):
        env = dict(os.environ, OPTICKS_AGENT_EXT=str(EXTENSION), OPTICKS_AGENT_CASES=str(self.base / "c.json"),
                   OPTICKS_AGENT_OUT=str(self.base / "r.json"))
        env.pop("OPTICKS_AGENT_POLICY", None)
        env.pop("OPTICKS_AGENT_SUBAGENT", None)
        (self.base / "c.json").write_text(json.dumps([
            dict(contract=None, contractFile=str(self.base / "missing.json"),
                 event=dict(toolName="write", input=dict(path="render/RenderDevice.cpp")),
                 handler=True),
        ]))
        script = self.base / "driver3.mjs"
        script.write_text(
            'import * as fs from "node:fs";\n'
            'import { pathToFileURL } from "node:url";\n'
            'const mod = await import(pathToFileURL(process.env.OPTICKS_AGENT_EXT).href);\n'
            'const handlers = []; mod.default({ on: (n, f) => handlers.push([n, f]), registerTool: () => {} });\n'
            'const h = handlers[0][1]; const out = [];\n'
            'for (const c of JSON.parse(fs.readFileSync(process.env.OPTICKS_AGENT_CASES, "utf8"))) {\n'
            '  out.push((await h(c.event, {})) ?? null);\n'
            '}\n'
            'fs.writeFileSync(process.env.OPTICKS_AGENT_OUT, JSON.stringify(out));\n')
        import subprocess
        subprocess.run(["node", str(script)], env=env, check=True, timeout=60,
                       capture_output=True, text=True)
        self.assertIsNone(json.loads((self.base / "r.json").read_text())[0])

    def test_symlink_escape(self):
        outside = self.base / "outside"
        outside.mkdir()
        try:
            os.symlink(outside, self.root / "link")
        except OSError:
            self.skipTest("symlinks unavailable on this platform")
        contract = self.contract("engineer", "exact", allowed=["link/file.txt"])
        result = self.decide([dict(contract=contract, contractFile=str(self.base / "c.json"),
                                   event=dict(toolName="write", input=dict(path="link/file.txt", content="x")),
                                   handler=False)])
        self.assertFalse(result["direct"][0]["allow"])
    def test_tier0_tool_runs_only_whitelisted_checks(self):
        tier0 = self.base / "tier0.json"
        tier0.write_text(json.dumps({"checks": {
            "echo": [["node", "-e", "console.log('tier0-ok')"]],
        }}))
        contract = self.contract("engineer", "exact", allowed=[], audit=True)
        contract["tier0"] = str(tier0)
        contract_file = self.base / "tier0-contract.json"
        contract_file.write_text(json.dumps(contract))
        driver = self.base / "tier0.mjs"
        driver.write_text(
            'import * as fs from "node:fs";\n'
            'import { pathToFileURL } from "node:url";\n'
            'const mod = await import(pathToFileURL(process.env.OPTICKS_AGENT_EXT).href);\n'
            'const tools = [];\n'
            'mod.default({ on: () => {}, registerTool: (t) => tools.push(t) });\n'
            'const tool = tools.find((t) => t.name === "run_tier0_check");\n'
            'const ok = await tool.execute("1", { name: "echo" });\n'
            'const bad = await tool.execute("2", { name: "arbitrary" });\n'
            'fs.writeFileSync(process.env.OPTICKS_AGENT_OUT, JSON.stringify({\n'
            '  names: tools.map((t) => t.name), ok, bad}));\n')
        out_file = self.base / "tier0-out.json"
        env = dict(os.environ, OPTICKS_AGENT_EXT=str(EXTENSION), OPTICKS_AGENT_OUT=str(out_file),
                   OPTICKS_AGENT_POLICY=str(contract_file), OPTICKS_AGENT_SUBAGENT="1")
        import subprocess
        subprocess.run(["node", str(driver)], env=env, check=True, timeout=60)
        result = json.loads(out_file.read_text())
        self.assertIn("run_tier0_check", result["names"])
        self.assertEqual(result["ok"]["details"]["exit_code"], 0)
        self.assertIn("tier0-ok", result["ok"]["content"][0]["text"])
        self.assertIsNone(result["bad"]["details"]["exit_code"])
        self.assertIn("unknown tier0 check", result["bad"]["content"][0]["text"])
        audit = [json.loads(x) for x in self.audit.read_text().splitlines()]
        self.assertEqual(audit[-1]["tool"], "run_tier0_check")


class LauncherTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.out = Path(tmp.name) / "attempt-1"
        self.out.mkdir()

    def test_role_files(self):
        self.assertEqual(pi.roles(), ["architect", "engineer", "investigator", "qa", "reviewer"])
        engineer = pi.role("engineer")
        self.assertEqual(engineer["write_mode"], "exact")
        self.assertIn("write", engineer["tools"])
        reviewer = pi.role("reviewer")
        self.assertEqual(reviewer["write_mode"], "none")
        self.assertNotIn("write", reviewer["tools"])
        qa = pi.role("qa")
        self.assertEqual(qa["write_mode"], "tests-add-only")
        for name in ("../escape", "nope", "Engineer"):
            with self.assertRaises(ValueError):
                pi.role(name)
        for name in pi.roles():
            self.assertTrue(pi.role(name)["prompt"].strip())

    def test_session_path(self):
        self.assertEqual(pi.session_path(self.out, "plan.refine").name, "plan.refine.session.jsonl")
        for bad in ("../x", "a/b", "", None, "Role"):
            with self.assertRaises(ValueError):
                pi.session_path(self.out, bad)

    def test_structured_argv_uses_role_session(self):
        with patch.object(pi, "pi_command", return_value=["pi"]), \
                patch.object(pi, "no_mcp_flag", return_value=True):
            argv = pi.structured_argv("fake/model", pi.session_path(self.out, "implement"))
        self.assertIn("--no-tools", argv)
        self.assertNotIn("--no-session", argv)
        self.assertEqual(argv[argv.index("--session") + 1],
                         str(self.out / "implement.session.jsonl"))
        self.assertIn("--no-mcp", argv)

    def test_agent_argv_carries_role_and_policy(self):
        engineer = pi.role("engineer")
        with patch.object(pi, "pi_command", return_value=["pi"]), \
                patch.object(pi, "no_mcp_flag", return_value=False):
            argv = pi.agent_argv("fake/model", engineer, pi.session_path(self.out, "engineer"))
        self.assertNotIn("--no-tools", argv)
        self.assertEqual(argv[argv.index("-e") + 1], str(pi.POLICY_EXTENSION))
        self.assertEqual(argv[argv.index("--tools") + 1], ",".join(engineer["tools"]))
        self.assertEqual(argv[argv.index("--append-system-prompt") + 1], engineer["prompt"])
        self.assertEqual(argv[argv.index("--session") + 1],
                         str(self.out / "engineer.session.jsonl"))

    def test_ask_writes_response_through_session(self):
        script = ("import sys, json\nsys.stdin.read()\n"
                  "print(json.dumps({'approved': True, 'findings': []}))\n")
        with patch.object(pi, "structured_argv", return_value=[sys.executable, "-c", script]):
            response = pi.ask(self.out, "fake", dict(role="review", diff="", task={}))
        self.assertTrue(response["approved"])
        self.assertTrue((self.out / "review.log").is_file())
        self.assertEqual(pi.session_path(self.out, "review").parent, self.out)

    def test_launch_contract_and_budget_fuse(self):
        # The stub Pi appends two assistant messages to the session path taken from argv
        # and echoes OPTICKS_AGENT_POLICY so the test can prove the contract reached the child.
        stub = (
            "import json, os, sys\n"
            "sys.stdin.read()\n"
            "session = sys.argv[sys.argv.index('--session') + 1]\n"
            "print(os.environ['OPTICKS_AGENT_POLICY'])\n"
            "for i in range(2):\n"
            "    with open(session, 'a', encoding='utf8') as fh:\n"
            "        fh.write(json.dumps({'type': 'message', 'message': {'role': 'assistant',\n"
            "            'usage': {'totalTokens': 10, 'cost': {'total': 0.5}}}}) + '\\n')\n"
        )
        stub_file = self.out / "stub.py"
        stub_file.write_text(stub)
        argv = lambda model, role_def, session: [sys.executable, str(stub_file),
                                                 "--session", str(session)]
        with patch.object(pi, "agent_argv", side_effect=argv):
            result = pi.launch(self.out, "fake", "engineer", "do the task", cwd=self.out,
                               allowed_paths=["render/RenderDevice.cpp"], max_turns=2)
            contract = json.loads((self.out / "engineer.policy.json").read_text())
            self.assertEqual(contract["allowed_paths"], ["render/RenderDevice.cpp"])
            self.assertEqual(contract["write_mode"], "exact")
            self.assertEqual(result["usage"], dict(turns=2, tokens=20, cost_usd=1.0))
            self.assertIn("engineer.policy.json", (self.out / "engineer.log").read_text())
            second = self.out / "second"
            second.mkdir()
            with self.assertRaises(pi.BudgetExceeded):
                pi.launch(second, "fake", "engineer", "again", cwd=self.out,
                          max_cost_usd=0.1)

    def test_launch_reviewer_has_no_write_mode(self):
        with patch.object(pi, "agent_argv", return_value=[sys.executable, "-c", "import sys;sys.stdin.read()"]):
            pi.launch(self.out, "fake", "reviewer", "review", cwd=self.out)
        contract = json.loads((self.out / "reviewer.policy.json").read_text())
        self.assertEqual(contract["write_mode"], "none")

    def test_session_usage_parses_messages_and_usage_entries(self):
        session = self.out / "x.session.jsonl"
        session.write_text("\n".join(json.dumps(x) for x in [
            dict(type="session", version=3),
            dict(type="message", message=dict(role="user", content="hi")),
            dict(type="message", message=dict(role="assistant",
                                              usage=dict(totalTokens=100, cost=dict(total=0.25)))),
            dict(type="usage", kind="cache_warm",
                 usage=dict(input=5, output=5, cost=dict(total=0.125))),
        ]) + "\n")
        self.assertEqual(pi.session_usage(session), dict(turns=1, tokens=110, cost_usd=0.375))
        self.assertEqual(pi.session_usage(self.out / "missing.jsonl"),
                         dict(turns=0, tokens=0, cost_usd=0.0))

    def test_watchdog_kills_child_tree(self):
        pidfile = self.out / "grandchild.pid"
        script = (
            "import pathlib, subprocess, sys, time\n"
            "child = subprocess.Popen([sys.executable, '-c', 'import time;time.sleep(60)'])\n"
            f"pathlib.Path({str(pidfile)!r}).write_text(str(child.pid))\n"
            "time.sleep(60)\n"
        )
        started = time.monotonic()
        code = pi.run_process([sys.executable, "-c", script], self.out, self.out / "run.log", 2)
        self.assertIsNone(code)
        self.assertLess(time.monotonic() - started, 30)
        self.assertTrue(pidfile.is_file())
        pid = int(pidfile.read_text())
        deadline = time.monotonic() + 10
        alive = True
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except (ProcessLookupError, PermissionError):
                alive = False
                break
            except OSError:
                alive = False
                break
            time.sleep(0.1)
        if os.name == "posix":
            self.assertFalse(alive, "grandchild survived the watchdog")
        self.assertTrue((self.out / "run.log").is_file())


if __name__ == "__main__":
    unittest.main()
