"""Prove every gate on the candidate commit before a chain is authorized.

Two milestone failures in this repository's own history came from the gate
definitions, not from the model or the candidate: the runtime regression binaries
wrote their per-run logs into the checkout, so `clean()` saw a dirty tree, and a
literal `{out}/build.project` pointed inside the check that asked for it. Both were
only discovered after a full chain had already run, because a milestone cannot
repair itself and its FAILED state is expensive to reach.

This stage makes a gate defect cheap to find. It builds a detached worktree of the
candidate commit and runs every check the policy would require, in the same order
the orchestrator uses, with the same `run_case`. It exits non-zero on the first
check that is not PASS, and prints the reason, so a broken gate is found in minutes
instead of after a chain.

It is a smoke of the gates, not of the candidate: it says nothing about whether the
candidate is correct, and it is not a substitute for the chain's verify.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from tools.agent.core import policy_checks
from tools.validation.cli import git, preflight, run_case, save

ORDER = ("build.project",)


def ordered(cases):
    """Same precedence the orchestrator uses: the project build, then the rest."""
    names = [name for name in ORDER if name in cases]
    names += [name for name in cases if name not in names]
    return [name for name in names if not cases[name].get("blocked")]


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--policy", type=Path, default=Path("validation/policies/windows.json"))
    parser.add_argument("--base", default="HEAD")
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--only", action="append", default=[],
                        help="restrict to these checks (repeatable)")
    args = parser.parse_args(argv)
    root = Path.cwd().resolve()
    if args.state.exists():
        raise SystemExit("refusing to reuse " + str(args.state))
    cases = policy_checks(json.loads(args.policy.read_text(encoding="utf8")))
    sha = git(root, "rev-parse", args.base)
    names = [n for n in ordered(cases) if not args.only or n in args.only]
    args.state.mkdir(parents=True)
    work = args.state / "worktree"
    git(root, "worktree", "add", "--quiet", "--detach", str(work), sha)
    save(args.state / "environment.json", dict(sha=sha, platform=sys.platform,
         python=sys.version, checks=names, policy=str(args.policy)))
    results = {}
    try:
        for name in names:
            reason = preflight(cases[name], work, args.state / name)
            if reason:
                results[name] = dict(status="BLOCKED", reason=reason)
                print(f"{name:32} BLOCKED {reason}", flush=True)
                continue
            started = time.monotonic()
            result = run_case(name, cases[name], work, args.state / name, sha)
            results[name] = dict(status=result["status"], reason=result.get("reason"),
                                 seconds=result.get("seconds"))
            print(f"{name:32} {result['status']:5} {time.monotonic() - started:7.1f}s "
                  f"{result.get('reason') or ''}", flush=True)
    finally:
        save(args.state / "gates.json", results)
    failed = {n: r for n, r in results.items() if r["status"] != "PASS"}
    if failed:
        print(json.dumps(dict(failed=failed, sha=sha, worktree=str(work))))
        return 1
    print(json.dumps(dict(sha=sha, checks=len(results), worktree=str(work))))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
