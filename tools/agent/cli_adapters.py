"""Non-interactive Codex and Claude Code adapters for controller-owned JSON edits.

The child gets an empty working directory and the supplied context on stdin.
Keep the native protocol logs separate from the Pi-compatible usage record.
"""
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import tempfile

from tools.agent import pi


def _command(runtime, model, max_cost_usd, max_turns):
    if runtime == "codex":
        return [*pi.cli_command(runtime), "exec", "--json", "--ephemeral", "--skip-git-repo-check",
                "--ignore-user-config", "--sandbox", "read-only",
                "--disable", "shell_tool", "--disable", "unified_exec",
                "--disable", "hooks", "--disable", "plugins", "--disable", "multi_agent",
                "--disable", "apps", "--disable", "skill_mcp_dependency_install",
                "-c", "web_search=disabled", "--model", model, "-"]
    if runtime == "claude-code":
        # --bare would also disable subscription login. Keep the credential store
        # available while disabling project settings, skills, tools and MCP.
        return [*pi.cli_command(runtime), "-p", "--output-format", "json", "--no-session-persistence",
                "--setting-sources", "", "--tools", "", "--strict-mcp-config",
                "--disable-slash-commands", "--no-chrome", "--permission-mode", "dontAsk",
                "--max-turns", str(max_turns), "--max-budget-usd", str(max_cost_usd),
                "--model", model]
    raise ValueError("unsupported CLI runtime: " + runtime)


@dataclass
class _Reply:
    session_id: str | None = None
    text: str = ""
    tokens: int = 0
    turns: int = 0
    cost: float | None = None
    error: str = ""
    budget_hit: bool = False
    completed: bool = False
    unexpected_tool: bool = False

    def add_usage(self, usage, cost):
        # Codex includes cached input in input_tokens. Claude reports cache
        # reads/creation separately from ordinary input tokens.
        if isinstance(usage, dict):
            for key in ("input_tokens", "output_tokens", "cache_read_input_tokens",
                        "cache_creation_input_tokens"):
                count = usage.get(key)
                if type(count) is int and count >= 0:
                    self.tokens += count
        if type(cost) in (float, int) and 0 <= cost < math.inf:
            self.cost = (self.cost or 0.0) + cost

    def save(self, out, runtime, model, role):
        with pi.session_path(out, role).open("x", encoding="utf8") as stream:
            header = dict(type="session", runtime=runtime, model=model, id=self.session_id)
            stream.write(json.dumps(header) + "\n")
            if not (self.turns or self.tokens or self.cost is not None or self.text):
                return
            usage = dict(totalTokens=self.tokens)
            if self.cost is not None:
                usage["cost"] = dict(total=self.cost)
            # Both CLIs provide aggregate usage. Charge it once, on the final
            # message only. Preserve the reported turn count for Pi consumers.
            turns = max(1, min(self.turns, 1000))
            for i in range(turns):
                message = dict(role="assistant", content=[])
                if i == turns - 1:
                    message["usage"] = usage
                    if isinstance(self.text, str) and self.text:
                        message["content"].append(dict(type="text", text=self.text))
                stream.write(json.dumps(dict(type="message", message=message)) + "\n")


def _codex(stdout, editing=False):
    reply = _Reply()
    for line in stdout.splitlines():
        if not line.strip():
            continue
        event = json.loads(line)
        if not isinstance(event, dict):
            raise ValueError("invalid Codex event")
        kind = event.get("type")
        if kind == "thread.started":
            reply.session_id = event.get("thread_id")
        elif kind in ("item.started", "item.completed"):
            item = event.get("item")
            if not isinstance(item, dict):
                raise ValueError("invalid Codex item")
            if editing and item.get("type") == "file_change":
                continue
            if item.get("type") in ("command_execution", "file_change", "mcp_tool_call",
                                    "web_search", "collab_tool_call"):
                reply.unexpected_tool = True
            elif (kind == "item.completed" and item.get("type") == "agent_message"
                  and item.get("phase") != "commentary"):
                reply.text = item.get("text", "")
        elif kind == "error":
            # Recoverable connection errors can precede a successful turn.
            reply.error = str(event.get("message") or event)
        elif kind in ("turn.failed", "turn.completed"):
            reply.turns += 1
            reply.add_usage(event.get("usage"), event.get("total_cost_usd"))
            reply.completed = kind == "turn.completed"
            if reply.completed:
                reply.error = ""
            else:
                reply.error = str(event.get("error") or reply.error or "turn.failed")
    return reply


def _claude(stdout):
    result = json.loads(stdout)
    if not isinstance(result, dict) or result.get("type") != "result":
        raise ValueError("invalid Claude Code result")
    reply = _Reply(session_id=result.get("session_id"))
    turns = result.get("num_turns", 1)
    if type(turns) is not int or turns < 0:
        raise ValueError("invalid Claude Code turn count")
    reply.turns = turns
    reply.add_usage(result.get("usage"), result.get("total_cost_usd"))
    subtype = result.get("subtype")
    reply.budget_hit = subtype in ("error_max_turns", "error_max_budget_usd")
    reply.unexpected_tool = bool(result.get("permission_denials"))
    if result.get("is_error") or subtype != "success":
        # Avoid classifying token counts and elapsed milliseconds as HTTP errors.
        reply.error = " ".join(str(result.get(key, "")) for key in (
            "api_error_status", "startup_failure_reason", "errors", "result", "subtype"))
    else:
        reply.completed = True
        reply.text = result.get("result", "")
    return reply


def ask(out: Path, runtime: str, model: str, role: str, payload: dict, *,
        timeout: float, max_cost_usd: float, max_turns: int, staging=None) -> dict:
    """Execute one call. The router owns retry, fallback and output directories."""
    if min(timeout, max_cost_usd, max_turns) <= 0:
        raise pi.BudgetExceeded(f"{role} has no remaining call budget")
    prompt = json.dumps(payload, ensure_ascii=False).encode()
    if len(prompt) > 262144:
        raise ValueError("prompt exceeds 256 KiB, split task")
    pi.session_path(out, role)  # Validate the role before constructing log paths.
    log, err = out / (role + ".log"), out / (role + ".stderr.log")
    argv = _command(runtime, model, max_cost_usd, max_turns)
    # Preserve the selected runtime's sign-in, without forwarding the other CLI's
    # provider variables or a parent Pi tool contract to this subprocess.
    excluded = ("OPTICKS_AGENT_POLICY", "OPTICKS_AGENT_SUBAGENT", "PI_CODING_AGENT_DIR")
    excluded += ("ANTHROPIC_", "CLAUDE_") if runtime == "codex" else ("OPENAI_", "CODEX_")
    env = {key: value for key, value in os.environ.items()
           if not key.upper().startswith(excluded)}
    if runtime == "claude-code":
        env["CLAUDE_CODE_SAFE_MODE"] = "1"
    if staging is not None:
        if role != "engineer":
            raise ValueError("only engineers can edit")
        if runtime == "codex":
            argv[argv.index("--sandbox") + 1] = "workspace-write"
        else:
            argv[argv.index("--tools") + 1] = "Read,Edit,Write"
            argv.extend(["--allowedTools", "Read", "Edit", "Write"])
    with tempfile.TemporaryDirectory(prefix="opticks-agent-cli-") as cwd:
        code = pi.run_process(argv, staging or Path(cwd), log, timeout, stdin=prompt,
                              env=env, stderr_log=err)

    with log.open("rb") as stream:
        raw = stream.read((8 << 20) + 1)
    if len(raw) > 8 << 20:
        raise ValueError(f"{runtime} protocol output exceeds 8 MiB")
    stdout = raw.decode("utf8", errors="replace")
    try:
        reply = _codex(stdout, editing=staging is not None) if runtime == "codex" else _claude(stdout)
    except ValueError:
        if code == 0:
            raise
        # Truncated stdout can contain arbitrary model text. Only diagnostics
        # or a structured provider failure may trigger cross-provider fallback.
        reply = _Reply()
    reply.save(out, runtime, model, role)
    if reply.budget_hit or reply.turns > max_turns or (reply.cost or 0) > max_cost_usd:
        raise pi.BudgetExceeded(f"{runtime} {role} exceeded its turn or cost budget")
    if reply.unexpected_tool:
        raise pi.CallFailed(f"unexpected tool in {runtime} JSON call, see {log}", "CLI_ERROR")
    if code is None:
        raise pi.CallFailed(f"{runtime} timed out after {timeout}s, see {log}", "TIMEOUT")
    if code != 0 or reply.error:
        with err.open("rb") as stream:
            stderr = stream.read(65536).decode("utf8", errors="replace")
        kind = pi.classify_failure(reply.error + "\n" + stderr)
        raise pi.CallFailed(f"{runtime} exit={code}, see {log} and {err}", kind)
    if not reply.completed or not isinstance(reply.text, str) or not reply.text.strip():
        raise ValueError(f"{runtime} did not return a completed text result")
    if len(reply.text.encode()) > 1 << 20:
        raise ValueError("response exceeds 1 MiB")
    if staging is not None:
        return {"summary": reply.text[:2000]}
    result = pi.json_payload(reply.text)
    if not isinstance(result, dict):
        raise ValueError(f"{runtime} response is not a JSON object")
    return result


def edit_copy(call, root, allowed, context, payload):
    """Run file tools on a disposable subset. Never copy the repository metadata."""
    from tools.agent import policy
    contract = policy.contract_of("engineer", "exact", allowed, ())
    policy.check_changes([("M", name) for name in allowed], contract)
    with tempfile.TemporaryDirectory(prefix="opticks-edits-") as folder:
        staging = Path(folder).resolve()
        original = {}
        for name in dict.fromkeys([*allowed, *context]):
            source = root / name
            if (not source.resolve().is_relative_to(root.resolve()) or
                    source.resolve() != source.absolute() or ".git" in Path(name).parts):
                raise ValueError("unsafe staging path")
            if source.is_file():
                original[name] = source.read_bytes()
                (staging / name).parent.mkdir(parents=True, exist_ok=True)
                (staging / name).write_bytes(original[name])
        payload.update(instructions="Edit only allowed_paths in the current directory. "
                       "Do not delete files. Return a short summary.")
        ask(call.out, call.runtime, call.model, "engineer", payload, staging=staging, **call.limits)
        updates = {}
        for path in staging.rglob("*"):
            if path.resolve() != path or path.is_symlink():
                raise ValueError("unexpected link in staging")
            if path.is_dir():
                continue
            if not path.is_file() or path.stat().st_nlink != 1:
                raise ValueError("invalid staged file")
            name = path.relative_to(staging).as_posix()
            content = path.read_bytes()
            if original.get(name) != content:
                updates[name] = content
        if not all((staging / name).is_file() for name in original):
            raise ValueError("deleted staged file")
        policy.check_changes([("M" if n in original else "A", n) for n in updates], contract)
        for name, content in updates.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_bytes(content)
