"""Draft one unattended contract with the planner model, then validate it.

The orchestrator executes a contract that a human wrote. This stage closes the other
half: the planner reads a bounded digest of the repository and proposes the next
batch, and every proposal is validated with the same rules the orchestrator enforces
before it can be run.

The planner is deliberately not trusted:

  * it answers in the JSON schema that validation/schemas/plan.json defines;
  * core.ordered() rejects any allowed path under tests/, tools/, roadmap/,
    validation/ or resources/, any protected agent file, unknown checks, duplicate
    ids or a dependency cycle;
  * policy_checks() rejects a policy whose checks do not fit the schema;
  * this stage additionally requires authorized=false, the pinned base it was given,
    at most two tasks, and no blocked check;
  * nothing is written unless all of that passes, so a bad proposal cannot become a
    runnable contract.

Usage:
  python -m tools.agent.planner --base <40-hex> --output out/plan-draft.json \
      --model deepseek/deepseek-v4-flash-responses [--hint "one sentence of focus"]
"""
import argparse
import json
import os
import re
from pathlib import Path
import subprocess
import sys

from tools.agent import pi
from tools.agent.core import ordered, policy_checks
from tools.validation.cli import git, save

MAX_TASKS = 2
MAX_FILES = 600
INVENTORY_ROOTS = ("app", "render", "rhi", "common", "scene", "loader", "shaders", "docs")
PROTECTED = ("tests/", "tools/", "roadmap/", "validation/", "resources/")


def inventory(root):
    """List candidate files without reading them: the planner chooses, it does not explore."""
    entries = []
    for name in INVENTORY_ROOTS:
        base = root / name
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            if path.suffix not in {".h", ".hpp", ".cpp", ".slang", ".md", ".json"}:
                continue
            if any(part in {"build", "out", "_deps", "node_modules"} for part in path.parts):
                continue
            entries.append(path.relative_to(root).as_posix())
            if len(entries) >= MAX_FILES:
                return entries
    return entries


def catalogue(cases):
    """Describe what each check can prove, so the planner cannot assume more."""
    described = {}
    for name, case in sorted(cases.items()):
        if case.get("blocked"):
            described[name] = "blocked: " + str(case["blocked"])
        elif case.get("project_build"):
            described[name] = "builds the whole project (Ninja all target) and fingerprints it"
        elif "regress" in name:
            described[name] = "builds and/or runs the SM01 runtime regression executables"
        elif "image" in name:
            described[name] = ("captures the fixed hidden-window frame and compares it against an "
                               "approved reference with zero tolerance")
        else:
            described[name] = "static contract: source-level rules only, no runtime behaviour"
    return described


def phase_record(root):
    path = root / "roadmap/phase1/README.md"
    return path.read_text(encoding="utf8") if path.is_file() else ""


BUDGET = 120_000
IDENTIFIER = re.compile(r"`([A-Za-z_][A-Za-z0-9_:<>*&.]*)`")


def read_selected(root, names):
    """Read the files a draft named, within a fixed budget, refusing escapes."""
    chunks, used = {}, 0
    for name in dict.fromkeys(names):
        path = root / name
        if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(root):
            chunks[name] = "[missing]"
            continue
        data = path.read_text(encoding="utf8", errors="replace")
        if used + len(data) > BUDGET:
            data = data[: max(0, BUDGET - used)] + "\n[... truncated for the planner budget]"
        used += len(data)
        chunks[name] = data
    return chunks


def selected(proposal):
    names = []
    for task in proposal.get("tasks", []):
        if not isinstance(task, dict):
            continue
        for key in ("allowed_paths", "context"):
            for name in task.get(key) or []:
                if isinstance(name, str):
                    names.append(name)
    return names


def invented_identifiers(proposal, contents):
    """Reject a draft whose backticked symbols do not exist in the files it named.

    The planner never sees the repository while it chooses, so it can invent API
    names. Every identifier it writes in backticks must appear in the material it
    asked us to read; otherwise the implementer would be sent to edit text that does
    not exist.
    """
    corpus = "\n".join(str(v) for v in contents.values())
    missing = []
    for task in proposal["tasks"]:
        for token in IDENTIFIER.findall(task["objective"]):
            if token not in corpus:
                missing.append((task["id"], token))
    return missing


def draft(root, model, base, policy, hint, out):
    cases = policy_checks(policy)
    payload = dict(
        base=base,
        focus=hint or "",
        checks=catalogue(cases),
        recent_commits=git(root, "log", "--oneline", "-12").splitlines(),
        phase_record=phase_record(root)[:12000],
        files=inventory(root),
        rules=dict(max_tasks=MAX_TASKS, protected_prefixes=list(PROTECTED),
                   exact_edit_only=True, authorized_must_be_false=True),
    )
    out.mkdir(parents=True, exist_ok=True)
    first = pi.plan(out, model, dict(payload, stage="choose"))
    contents = read_selected(root, selected(first))
    refined = pi.plan(out, model, dict(payload, stage="refine", previous_draft=first,
                                       contents=contents,
                                       instructions_extra=(
                                           "The draft below was written without reading the files. Rewrite "
                                           "it against the real contents: use only identifiers that appear "
                                           "there, keep every path inside the inventory, and replace a task "
                                           "whose premise does not hold instead of weakening it.")))
    refined.update(base=base, authorized=False)
    refined.setdefault("model", model)
    refined.setdefault("review_model", model)
    return refined, cases, contents


def validate(proposal, cases, base):
    if proposal.get("base") != base:
        raise ValueError("planner changed the pinned base")
    if proposal.get("authorized") is not False:
        raise ValueError("a draft must stay unauthorized")
    if len(proposal.get("tasks", [])) > MAX_TASKS:
        raise ValueError("too many tasks for one batch")
    ordered(proposal, cases)
    blocked = [name for name in
               [c for task in proposal["tasks"] for c in task["required_checks"]]
               + list(proposal["milestone_checks"]) if cases[name].get("blocked")]
    if blocked:
        raise ValueError("blocked checks in the draft: " + ", ".join(sorted(set(blocked))))
    return proposal


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--policy", type=Path, default=Path("validation/policies/windows.json"))
    parser.add_argument("--model", default="deepseek/deepseek-v4-flash-responses")
    parser.add_argument("--hint", default="")
    parser.add_argument("--state", type=Path, help="scratch directory for the model logs")
    args = parser.parse_args(argv)
    root = Path.cwd().resolve()
    if len(args.base) != 40 or any(c not in "0123456789abcdef" for c in args.base):
        raise SystemExit("--base must be a pinned 40-hex commit")
    if args.output.exists():
        raise SystemExit("refusing to overwrite " + str(args.output))
    policy = json.loads(args.policy.read_text(encoding="utf8"))
    scratch = args.state or args.output.with_suffix(".logs")
    proposal, cases, contents = draft(root, args.model, args.base, policy, args.hint, scratch)
    try:
        validate(proposal, cases, args.base)
        missing = invented_identifiers(proposal, contents)
        if missing:
            raise ValueError("identifiers absent from the named files: " + repr(missing[:6]))
    except ValueError as exc:
        (scratch / "rejected.json").write_text(json.dumps(proposal, indent=2, ensure_ascii=False))
        raise SystemExit("draft rejected: " + str(exc))
    save(args.output, proposal)
    summary = dict(milestone=proposal["milestone"], base=args.base,
                   tasks=[dict(id=t["id"], paths=t["allowed_paths"],
                               checks=t["required_checks"]) for t in proposal["tasks"]],
                   milestone_checks=proposal["milestone_checks"],
                   logs=str(scratch))
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
