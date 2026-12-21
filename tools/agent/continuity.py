"""Bounded diagnostic evidence, repair checkpoints and session partitioning."""
import hashlib
import json
from pathlib import Path
import re
import subprocess


def key(*parts):
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()


def scrub(text):
    text = re.sub(r"(?i)(bearer|password|token|secret|api[_-]?key)[\s:=]+[^\s,;]+",
                  r"\1 [redacted]", text)
    return re.sub(r"\b(?:sk-|hf_|ghp_)[\w-]{12,}", "[redacted]", text)


def diagnostic(folder, result):
    for step in reversed(result.get("commands", [])):
        if step.get("exit_code") == 0:
            continue
        name = step.get("log", "")
        path = folder / name
        if not name or path.is_symlink() or not path.is_file() or path.resolve().parent != folder.resolve():
            continue
        with path.open("rb") as stream:
            data = stream.read(512 * 1024)
            if stream.read(1):
                stream.seek(-65536, 2)
                data += b"\n[...]\n" + stream.read()
        lines = scrub(data.decode("utf8", "replace")).splitlines()
        errors = [line[:400] for line in lines if re.search(
            r"error|failed|exception|assertion|VUID-|fatal|traceback", line, re.I)]
        return dict(log=name, exit_code=step.get("exit_code"),
                    command=scrub(str(step.get("argv", [])))[:400],
                    errors=errors[:40], tail=lines[-1][:350] if lines else "")
    return {}


def signature(checks):
    def normalize(s):
        return re.sub(r"\(\d+(?:,\d+)?\)|:\d+(?::\d+)?|0x[\da-fA-F]+", "#", s.strip())
    parts = {}
    for name, result in checks.items():
        evidence = result.get("diagnostic", {})
        errors = evidence.get("errors") or [result.get("reason", ""), evidence.get("tail", "")]
        metrics = result.get("graphics_metrics", {})
        parts[name] = [result["status"], metrics.get("quality"),
                       round(metrics.get("minimum_fps", 0), 1), sorted(set(map(normalize, errors)))]
    return key(parts)[:20]


def stalled(history):
    return ((len(history) >= 3 and len(set(history[-3:])) == 1) or
            (len(history) >= 6 and history[-6:-3] != history[-3:] and
             history[-6:] == history[-2:] * 3))


def context(root, sha, files, git):
    """Only explicitly listed files from the immutable input tree are instructions."""
    output = {}
    remaining = 16000
    for name in dict.fromkeys(["AGENTS.md", *files]):
        try:
            content = git(root, "show", f"{sha}:{name}")
        except subprocess.CalledProcessError:
            continue
        limit = min(remaining, 6000)
        output[name] = dict(text=content[:limit], digest=key(content), truncated=len(content) > limit)
        remaining -= len(content[:limit])
        if remaining <= 0:
            break
    return output


def session_file(state, contract, gid, model, base, allowed, tests):
    folder = Path(state) / "sessions"
    folder.mkdir(exist_ok=True)
    return folder / (key(contract, gid, "engineer", model, base, sorted(allowed), tests) + ".jsonl")
