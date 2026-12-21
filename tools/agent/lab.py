"""Preflight a lab and randomize paired task order without starting a model."""
import argparse
import json
from pathlib import Path
import random
import shutil
import subprocess

from tools.agent.continuity import key


def inspect(root):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=root, text=True).strip()
    validators = {}
    for name in ("cli", "bound", "project"):
        import importlib.util
        try:
            spec = importlib.util.find_spec("tools.validation." + name)
            validators[name] = spec.origin if spec else None
        except ModuleNotFoundError:
            validators[name] = None
    report = dict(project=key(str(root.resolve())), sha=git("rev-parse", "HEAD"),
                  clean=not git("status", "--porcelain"), validators=validators,
                  cmake_project=(root / "CMakeLists.txt").is_file(),
                  executables={cmd: shutil.which(cmd) for cmd in (
                      "pi", "codex", "claude", "adb", "cmake", "ninja", "slangc", "xcodebuild")})
    report["missing"] = [k for k, v in validators.items() if not v]
    if not report["cmake_project"]:
        report["missing"].append("engine CMakeLists.txt")
    if report["executables"]["adb"]:
        report["devices"] = subprocess.check_output(["adb", "devices"], text=True, timeout=15)
    return report


def schedule(tasks, repeats, seed):
    if repeats < 3 or not tasks or len(set(t["task"] for t in tasks)) != len(tasks):
        raise ValueError("need distinct tasks and at least three repetitions")
    rng = random.Random(seed)
    order = []
    for rep in range(repeats):
        for task in rng.sample(tasks, len(tasks)):
            if not all(task[k] for k in ("category", "cluster", "base", "protocol", "task")):
                raise ValueError("incomplete task")
            for group in rng.sample(["D", "O", "P"], 3):
                order.append(dict(task, group=group, repeat=rep,
                                  trial=key(seed, task["task"], rep, group)[:20]))
    return order


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="action", required=True)
    sub.add_parser("inspect").add_argument("root", type=Path)
    plan = sub.add_parser("schedule")
    plan.add_argument("tasks", type=Path)
    plan.add_argument("--seed", type=int, required=True)
    plan.add_argument("--repeats", type=int, default=3)
    args = p.parse_args()
    if args.action == "inspect":
        result = inspect(args.root)
        print(json.dumps(result, indent=2))
        raise SystemExit(2 if result["missing"] else 0)
    for item in schedule(json.loads(args.tasks.read_text(encoding="utf8")), args.repeats, args.seed):
        print(json.dumps(item))
