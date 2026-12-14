"""Serial checkpoint chain. The owner checkout and its Git refs are read-only."""
import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import uuid

from tools.agent import pi
from tools.validation.bound import CHECK, run_bound
from tools.agent.core import SCHEMAS, ordered, policy_checks
from tools.validation.cli import digest, git, preflight, run_case, save

# A failing milestone keeps its evidence and stays retryable, but only this many times.
MILESTONE_RETRIES = 3


def clean(root, sha):
    if git(root, "rev-parse", "HEAD") != sha or git(root, "status", "--porcelain"):
        raise ValueError("unexpected changes in " + str(root))


def scope(root, base, sha, allowed):
    files = git(root, "diff", "--name-only", "--no-renames", base, sha).splitlines()
    if not files or set(files) - set(allowed):
        raise ValueError("unexpected diff scope")
    return files


def approved(review):
    return review["approved"] is True and not any(
        f["severity"] in ("critical", "high") for f in review["findings"])


def verify(folder, seal, sha, base, key, required, needs_review=True):
    path = folder / "manifest.json"
    if digest(path) != seal:
        raise ValueError("manifest hash mismatch")
    manifest = json.loads(path.read_text())
    if (manifest["sha"] != sha or manifest["base"] != base or manifest["contract"] != key
            or set(manifest["checks"]) != set(required)):
        raise ValueError("wrong candidate or missing checks")
    for file, h in manifest["files"].items():
        target = folder / file
        if target.resolve() != target or digest(target) != h:
            raise ValueError("stale evidence " + file)
    for name in required:
        result = json.loads((folder / name / "result.json").read_text())
        if name == CHECK and result.get("build_result_sha256") != manifest["files"]["build.project/result.json"]:
            raise ValueError("runtime not bound to sealed project build")
        if (result["sha"] != sha or result["check"] != name or result["status"] != "PASS"
                or not result["commands"] or any(c["exit_code"] != 0 for c in result["commands"])):
            raise ValueError("invalid check " + name)
    if needs_review and not approved(json.loads((folder / "review.json").read_text())):
        raise ValueError("blocking review")


def seal_attempt(folder, sha, base, checks, key, review):
    files = {"environment.json": digest(folder / "environment.json")}
    for name in checks:
        path = folder / name / "result.json"
        files[name + "/result.json"] = digest(path)
        for file, h in json.loads(path.read_text())["artifacts"].items():
            files[name + "/" + file] = h
    if review:
        files["review.json"] = digest(folder / "review.json")
    manifest = folder / "manifest.json"
    save(manifest, dict(sha=sha, base=base, contract=key, files=files, checks=checks))
    seal = digest(manifest)
    verify(folder, seal, sha, base, key, checks, review)
    return seal


class Run:
    def __init__(self, root, state, plan, policy, create):
        self.root, self.state, self.plan = root, state, plan
        self.cases = policy_checks(policy)
        self.tasks = ordered(plan, self.cases)
        self.project = (root / "CMakeLists.txt").is_file() or bool(
            git(root, "ls-tree", plan["base"], "--", "CMakeLists.txt"))
        if self.project and "build.project" not in self.cases:
            raise ValueError("CMake projects require the built-in build.project policy")
        self.repo = state / "repo"
        inputs = [plan, policy, self.cases, self.project, sys.platform, sys.version, {p.name: digest(p) for p in
                  [Path(__file__), Path(pi.__file__), Path(__file__).with_name("core.py"),
                   *Path(run_case.__code__.co_filename).resolve().parent.glob("*.py"), *SCHEMAS.glob("*.json")]}]
        self.key = hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()
        dbfile = state / "state.sqlite"
        if create:
            base = git(root, "rev-parse", "--verify", plan["base"] + "^{commit}")
            state.mkdir(parents=True, exist_ok=False)
        elif not dbfile.is_file():
            raise ValueError("plan first")
        self.db = sqlite3.connect(dbfile, timeout=1)
        self.db.row_factory = sqlite3.Row
        if create:
            self.db.executescript("""
                CREATE TABLE config(key,base,paused);
                CREATE TABLE tasks(id PRIMARY KEY,status,base,sha,attempts,folder,seal,reason);
                CREATE TABLE events(seq INTEGER PRIMARY KEY,at DEFAULT CURRENT_TIMESTAMP,
                                    task,status,sha,folder,reason);
            """)
            self.db.execute("INSERT INTO config VALUES(?,?,0)", (self.key, base))
            for task in self.tasks + [{"id": "@milestone"}]:
                self.db.execute("INSERT INTO tasks(id,status,attempts) VALUES(?,'READY',0)", (task["id"],))
            self.db.commit()
            save(state / "contract.json", dict(plan=plan, policy=policy, key=self.key, base=base))
        key, self.base, _ = self.db.execute("SELECT * FROM config").fetchone()
        if key != self.key:
            self.db.close()
            raise ValueError("contract, platform or runner changed; use fresh state")

    def row(self, name):
        return self.db.execute("SELECT * FROM tasks WHERE id=?", (name,)).fetchone()

    def mark(self, name, status, base, sha, attempt, folder, reason="", seal=None):
        with self.db:
            self.db.execute("UPDATE tasks SET status=?,base=?,sha=?,attempts=?,folder=?,seal=?,reason=? WHERE id=?",
                            (status, base, sha, attempt, folder, seal, reason, name))
            self.db.execute("INSERT INTO events(task,status,sha,folder,reason) VALUES(?,?,?,?,?)",
                            (name, status, sha, folder, reason))
        print(name, status, sha, reason[:300], flush=True)

    def pause(self, flag):
        with self.db:
            self.db.execute("UPDATE config SET paused=?", (int(flag),))

    def report(self):
        rows = [dict(r) for r in self.db.execute("SELECT * FROM tasks ORDER BY rowid")]
        data = dict(milestone=self.plan["milestone"], base=self.base, contract=self.key,
                    paused=bool(self.db.execute("SELECT paused FROM config").fetchone()[0]),
                    authorized=self.plan["authorized"], tasks=rows)
        if not self.plan["authorized"]:
            data["preflight"] = {c: reason for c in self.requirements(None)
                                 if (reason := preflight(self.cases[c], self.root, self.state / c))}
        text = [f"# {data['milestone']}", "", f"Base \x60{self.base}\x60", "",
                f"Authorized {data['authorized']} · Paused {data['paused']}", ""]
        for r in rows:
            text.append(f"- {r['id']} **{r['status']}** {r['sha'] or ''} {r['folder'] or ''} {r['reason'] or ''}")
        for check, reason in data.get("preflight", {}).items():
            text.append(f"- {check} BLOCKED {reason}")
        print("\n".join(text))
        data["events"] = [dict(r) for r in self.db.execute("SELECT * FROM events ORDER BY seq")]
        save(self.state / "report.json", data)
        (self.state / "report.md").write_text("\n".join(text) + "\n", encoding="utf8")

    def requirements(self, task):
        checks = (task["required_checks"] if task else
                  [c for t in self.tasks for c in t["required_checks"]] + self.plan["milestone_checks"])
        if self.project and "architecture.runtime_boundary" in self.cases:
            checks = [*checks, "architecture.runtime_boundary"]
        # Capture the same Demo built for this candidate, including milestone replays.
        if self.project and sys.platform == "darwin" and CHECK in self.cases:
            checks = [*checks, CHECK]
        if self.project or CHECK in checks:
            checks = ["build.project", *checks]
        return list(dict.fromkeys(checks))

    def verify_chain(self):
        base = self.base
        for task in self.tasks + [None]:
            row = self.row(task["id"] if task else "@milestone")
            if row["status"] != "CHECKPOINTED":
                return False
            if row["base"] != base or not task and row["sha"] != base:
                raise ValueError("checkpoint chain mismatch")
            verify(self.state / row["folder"], row["seal"], row["sha"], base, self.key,
                   self.requirements(task), task is not None)
            if task:
                if git(self.repo, "rev-parse", "refs/agent-checkpoints/" + task["id"]) != row["sha"]:
                    raise ValueError("checkpoint ref changed")
            base = row["sha"]
        return True

    def run(self):
        if not self.plan["authorized"]:
            raise ValueError("preview cannot run")
        lock = sqlite3.connect(self.state / "runner.lock", timeout=0)
        try:
            lock.execute("BEGIN EXCLUSIVE")
            self.pause(False)
            if self.verify_chain():
                return True
            if not self.repo.exists():
                git(self.root, "clone", "--no-local", "--no-checkout", "--quiet",
                    str(self.root), str(self.repo))
            base = self.base
            for task in self.tasks + [None]:
                name = task["id"] if task else "@milestone"
                if self.row(name)["status"] != "CHECKPOINTED" and not self.advance(task, base):
                    return False
                base = self.row(name)["sha"]
            return self.verify_chain()
        finally:
            lock.close()

    def advance(self, task, base):
        name = task["id"] if task else "@milestone"
        checks = self.requirements(task)
        while True:
            if self.db.execute("SELECT paused FROM config").fetchone()[0]:
                return False
            row = self.row(name)
            if row["status"] == "EXHAUSTED":
                return False
            # A failing milestone is not the candidate's fault to repair: the failing
            # check may be a gate defect, a fixture drift or an environment change the
            # implementer cannot touch. Keep it retryable so an owner who fixes the gate
            # can resume, but bound the retries so an unchanged contract cannot loop.
            if row["status"] == "FAILED":
                if task:
                    return False
                retries = self.db.execute(
                    "SELECT count(*) FROM events WHERE task='@milestone' AND status='FAILED'"
                ).fetchone()[0]
                if retries >= MILESTONE_RETRIES:
                    return False
            attempt = row["attempts"]
            sha = row["sha"] or base
            folder = "attempt-" + uuid.uuid4().hex
            out = self.state / folder
            out.mkdir()
            work = out / "work"
            git(self.repo, "worktree", "add", "--quiet", "--detach", str(work), sha)
            clean(work, sha)

            def mark(status, reason="", seal=None):
                self.mark(name, status, base, sha, attempt, folder, reason, seal)

            save(out / "environment.json", dict(start_sha=sha, platform=sys.platform, python=sys.version))
            problems = [f"{c}: {reason}" for c in checks
                        if (reason := preflight(self.cases[c], work, out / c))]
            if problems:
                mark("WAITING" if row["status"] in ("WAITING", "REVIEWING", "VALIDATING") else "BLOCKED",
                     "\n".join(problems))
                return False
            try:
                if task and row["status"] not in ("VALIDATING", "REVIEWING", "WAITING"):
                    if attempt >= task["max_repairs"] + 1:
                        mark("EXHAUSTED", row["reason"] or "attempt budget reached")
                        return False
                    attempt += 1
                    mark("IMPLEMENTING", row["reason"] or "")
                    sha = pi.implement(work, out, self.plan["model"], task, row["reason"])
                    scope(work, base, sha, task["allowed_paths"])
                mark("VALIDATING")
                build_seal = None
                for c in checks:
                    if c == CHECK:
                        result = run_bound(work, out / c, sha, build_seal)
                    else:
                        result = run_case(c, self.cases[c], work, out / c, sha)
                    if c == "build.project":
                        build_seal = digest(out / c / "result.json")
                    clean(work, sha)
                    if result["status"] == "BLOCKED":
                        mark("WAITING", c + ": " + result["reason"])
                        return False
                    if result["status"] != "PASS":
                        last = result["commands"][-1]["log"] if result["commands"] else "result.json"
                        with (out / c / last).open("rb") as stream:
                            stream.seek(max(0, stream.seek(0, 2) - 4096))
                            tail = stream.read().decode(errors="replace")
                        raise ValueError(c + ": " + result["reason"] + "\n" + tail)
                if self.db.execute("SELECT paused FROM config").fetchone()[0]:
                    return False
                if task:
                    mark("REVIEWING")
                    review = pi.review(work, out, self.plan["review_model"], task, base, sha)
                    save(out / "review.json", review)
                    if not approved(review):
                        raise ValueError("review rejected " + json.dumps(review["findings"])[:4096])
                clean(work, sha)
                seal = seal_attempt(out, sha, base, checks, self.key, task is not None)
                if task:
                    git(self.repo, "update-ref", "refs/agent-checkpoints/" + name, sha)
                mark("CHECKPOINTED", seal=seal)
                return True
            except RuntimeError as exc:
                mark("WAITING" if self.row(name)["status"] == "REVIEWING" else "BLOCKED", str(exc))
                return False
            except (ValueError, subprocess.CalledProcessError) as exc:
                reason = (getattr(exc, "stderr", None) or str(exc))[:5000]
                if not task:
                    mark("FAILED", reason)
                    return False
                repeated = self.db.execute(
                    "SELECT count(*) FROM events WHERE task=? AND status='REPAIRING' AND reason=?",
                    (name, reason)).fetchone()[0]
                if repeated or attempt >= task["max_repairs"] + 1:
                    mark("EXHAUSTED", reason)
                    return False
                mark("REPAIRING", reason)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["plan", "status", "run", "pause", "resume", "report", "verify"])
    parser.add_argument("--plan", type=Path, default=Path("roadmap/agent/pilot.json"))
    parser.add_argument("--policy", type=Path, default=Path("validation/policies/local.json"))
    parser.add_argument("--state", type=Path, required=True)
    args = parser.parse_args()
    try:
        run = Run(Path.cwd(), args.state.resolve(), json.loads(args.plan.read_text(encoding="utf8")),
                  json.loads(args.policy.read_text(encoding="utf8")), args.command == "plan")
        try:
            ok = True
            if args.command in ("run", "resume"):
                ok = run.run()
            elif args.command == "pause":
                run.pause(True)
            elif args.command == "verify":
                ok = run.verify_chain()
            if args.command in ("status", "report"):
                run.verify_chain()
            run.report()
            return 0 if ok else 2
        finally:
            run.db.close()
    except (ValueError, OSError, sqlite3.Error, subprocess.CalledProcessError) as exc:
        print(getattr(exc, "stderr", None) or str(exc), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
