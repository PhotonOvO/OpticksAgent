"""Process-outside four-domain final check on the real git diff.

The opticks_agent_policy extension blocks a bad tool call inside the sub-Pi process, but
an extension cannot prove what a run actually changed: a process could be killed
mid-edit, a file could be replaced through a path the hook never saw, or the
model could never call a tool at all. The controller therefore re-validates the
real worktree diff before it commits anything:

  domain 1  validation/, tools/, roadmap/, resources/, .pi/, .git/, out/,
            AGENTS.md, AGENT.md                          never writable
  domain 2  test globs (default tests/agent_cases/test_*.py) QA only, add-only
  domain 3  product source                                   Engineer, exact paths
  domain 4  sealed evidence                                  never writable
"""
import os
from pathlib import Path
import re

from tools.validation.cli import git

PROTECTED_PREFIXES = ("validation/", "tools/", "roadmap/", "resources/",
                      ".pi/", ".git/", "out/")
PROTECTED_NAMES = {"agents.md", "agent.md"}
DEFAULT_TEST_GLOBS = ("tests/render/agent_*.cpp", "tests/agent_cases/test_*.py")
SAFE_PATH = re.compile(r"[a-zA-Z0-9_. /+-]+")


def glob_regex(glob):
    """Translate a whitelist glob such as tests/agent_cases/test_*.py."""
    out = []
    for ch in glob:
        if ch == "*":
            out.append("[^/]*")
        else:
            out.append(re.escape(ch))
    return re.compile("^" + "".join(out) + "$")


def unsafe_path(name):
    """Reject empty names, backslashes, hidden segments and traversal."""
    if not isinstance(name, str) or not name or "\\" in name or "\0" in name:
        return "invalid path"
    if not SAFE_PATH.fullmatch(name):
        return "invalid path characters"
    parts = name.split("/")
    if any(p in ("", ".", "..") or p.endswith((" ", ".")) or p.startswith(".") for p in parts):
        return "unsafe path segment"
    return None


def contract_of(role="engineer", write_mode="exact", allowed_paths=(), test_globs=()):
    return dict(role=role, write_mode=write_mode, allowed_paths=list(allowed_paths),
                test_globs=list(test_globs))


def check_changes(changes, contract):
    """Validate [(status, path)] against one four-domain contract.

    `status` is the git name-status letter for a committed diff, or A/M/D for a
    worktree diff. Returns the changed paths in stable order and raises
    ValueError on the first violation.
    """
    mode = contract.get("write_mode", "none")
    allowed = set(contract.get("allowed_paths") or [])
    globs = [glob_regex(g) for g in (contract.get("test_globs") or [])]
    paths = []
    for status, name in changes:
        bad = unsafe_path(name)
        if bad:
            raise ValueError(f"policy: {bad}: {name}")
        low = name.lower()
        base = low.split("/")[-1]
        if any(low == p[:-1] or low.startswith(p) for p in PROTECTED_PREFIXES) \
                or base in PROTECTED_NAMES:
            raise ValueError("policy: protected domain 1 path: " + name)
        if mode == "none":
            raise ValueError(f"policy: role {contract.get('role')} has no write permission: {name}")
        if mode == "exact":
            if name not in allowed:
                raise ValueError("policy: path outside task contract: " + name)
        elif mode == "tests-add-only":
            if status != "A":
                raise ValueError(f"policy: tests are add-only ({status}): {name}")
            if not globs or not any(regex.match(name) for regex in globs):
                raise ValueError("policy: not a whitelisted test path: " + name)
        else:
            raise ValueError("policy: unknown write mode " + str(mode))
        paths.append(name)
    return paths


def _symlink(root, name):
    path = Path(root) / name
    try:
        return path.is_symlink()
    except OSError:
        return False


def diff_changes(root, base, target):
    output = git(root, "diff", "--name-status", "--no-renames", base, target)
    changes = []
    for line in output.splitlines():
        if not line.strip():
            continue
        status, _, name = line.partition("\t")
        if not name:
            raise ValueError("policy: unparseable diff line: " + line)
        changes.append((status[:1], name))
    return changes


def verify_diff(root, base, target, contract):
    """Final check of a committed candidate diff (base..target)."""
    changes = diff_changes(root, base, target)
    for status, name in changes:
        if _symlink(root, name):
            raise ValueError("policy: symlink rejected: " + name)
    paths = check_changes(changes, contract)
    if contract.get("write_mode") != "tests-add-only" and not paths:
        raise ValueError("policy: empty diff")
    return paths


def worktree_changes(root, base):
    """Uncommitted worktree changes against base, tracked and untracked alike.

    Sub-agents never commit; the controller reads this after the sub-Pi exits and
    only then creates the commit itself.
    """
    changes = []
    output = git(root, "diff", "--name-status", "--no-renames", base)
    for line in output.splitlines():
        if not line.strip():
            continue
        status, _, name = line.partition("\t")
        if not name:
            raise ValueError("policy: unparseable diff line: " + line)
        changes.append((status[:1], name))
    untracked = git(root, "ls-files", "--others", "--exclude-standard")
    for name in untracked.splitlines():
        if name.strip():
            changes.append(("A", name))
    return changes


def verify_worktree(root, base, contract):
    """Validate the real worktree after a sub-Pi run; returns changed paths."""
    changes = worktree_changes(root, base)
    for status, name in changes:
        if _symlink(root, name):
            raise ValueError("policy: symlink rejected: " + name)
        path = Path(root) / name
        if not path.exists() and status != "D":
            raise ValueError("policy: changed path missing: " + name)
    paths = check_changes(changes, contract)
    if not paths:
        raise ValueError("policy: no changes produced")
    return paths


def commit_changes(root, paths, message):
    """Commit exactly the verified paths; returns the new HEAD sha."""
    if not paths:
        raise ValueError("policy: nothing to commit")
    git(root, "add", "--", *paths)
    git(root, "diff", "--cached", "--check")
    git(root, "-c", "user.name=OpticksAgent", "-c", "user.email=agent@localhost",
        "commit", "--no-gpg-sign", "-m", message)
    return git(root, "rev-parse", "HEAD")
