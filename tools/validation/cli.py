"""Trusted, shell-free validation runner. All paths in a case belong to its owner."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import time


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def save(path, obj):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, indent=2, ensure_ascii=False) + "\n", encoding="utf8")
    tmp.replace(path)


def git(root, *args, data=None):
    return subprocess.run(["git", "-c", "core.hooksPath=" + os.devnull, *args],
                          cwd=root, input=data, capture_output=True, check=True,
                          encoding="utf8", errors="replace").stdout.strip()


def missing_tests(root):
    cmake = root / "CMakeLists.txt"
    if not cmake.is_file():
        return []
    paths = re.findall(r"tests/[\w./-]+\.(?:cpp|py|h)\b", cmake.read_text(encoding="utf8"))
    return sorted(p for p in set(paths) if not (root / p).is_file())


def audit(root):
    return dict(sha=git(root, "rev-parse", "HEAD"), dirty=git(root, "status", "--short"),
                platform=platform.platform(), python=sys.version,
                tools={t: shutil.which(t) for t in ("pi", "git", "cmake", "ctest", "ninja",
                                                    "cl", "slangc", "dxc", "xcrun", "adb")},
                missing_test_files=missing_tests(root),
                submodules=git(root, "submodule", "status"))


def expand(value, root, output):
    return (value.replace("{root}", str(root)).replace("{out}", str(output))
            .replace("{python}", sys.executable))


def preflight(case, root, output):
    if case.get("dependency_cache"):
        src = Path(case["dependency_cache"])
        if not (src / "_deps").is_dir() or not (src / "stb_image.h").is_file():
            return "missing dependency cache: " + str(src)
    if case.get("blocked"):
        return case["blocked"]
    if case.get("platform", sys.platform) != sys.platform:
        return "requires " + case["platform"]
    if case.get("bound_capture"):
        from tools.validation.bound import resources_root, SCENE
        if not (resources_root() / SCENE).is_file():
            return "missing local Sponza LFS checkout"
        return None
    if case.get("test_inventory"):
        missing = missing_tests(root)
        if missing:
            return f"{len(missing)} missing test inputs including {missing[0]}"
    for name in case.get("requires", []):
        if not (root / expand(name, root, output)).is_file():
            return "missing input: " + name
    for step in case["steps"]:
        exe = expand(step[0], root, output)
        if not shutil.which(exe) and not exe.startswith(str(output) + os.sep):
            return "missing executable: " + exe
    return None


def execute(argv, cwd, log, timeout, *, stdin=None, env=None, shutdown=None, shutdown_timeout=30, compute=False):
    with log.open("xb") as stream:
        with subprocess.Popen(argv, cwd=cwd, env=env, stdout=stream, stderr=subprocess.STDOUT,
                              stdin=subprocess.PIPE if stdin else subprocess.DEVNULL,
                              start_new_session=os.name == "posix") as proc:
            try:
                if shutdown is not None:
                    from tools.validation.shutdown import wait_for_exit
                    return wait_for_exit(proc, log, timeout, shutdown_timeout, shutdown, compute=compute)
                proc.communicate(stdin, timeout=timeout)
                return proc.returncode
            except (subprocess.TimeoutExpired, KeyboardInterrupt) as exc:
                if os.name == "posix":
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                else:
                    proc.kill()
                proc.wait()
                if isinstance(exc, KeyboardInterrupt):
                    raise
                return None


def run_case(name, case, root, output, sha):
    output.mkdir(parents=True, exist_ok=False)
    start = time.monotonic()
    result = dict(check=name, sha=sha, platform=platform.platform(), commands=[],
                  status="BLOCKED", artifacts={})
    reason = preflight(case, root, output)
    if not reason and git(root, "rev-parse", "HEAD") != sha:
        reason = "checkout mismatch"
    if not reason and case.get("dependency_cache"):
        from tools.validation.project import seed
        try:
            seed(case["dependency_cache"], output / "build")
        except (OSError, ValueError) as exc:
            reason = str(exc)
    if not reason:
        result["status"] = "FAIL"
        for i, step in enumerate(case["steps"]):
            argv = [expand(s, root, output) for s in step]
            log = output / f"{i}.log"
            try:
                code = execute(argv, root, log, case.get("timeout", 300))
            except OSError as exc:
                reason = str(exc)
                result["status"] = "BLOCKED"
                break
            result["commands"].append(dict(argv=argv, exit_code=code, log=log.name))
            if code != 0:
                reason = "timeout" if code is None else f"exit {code}"
                break
        else:
            for file in case.get("outputs", []):
                path = output / file
                if not path.is_file() or path.is_symlink() or not path.stat().st_size:
                    reason = "missing output: " + file
                    break
            if not reason and name == "build.project":
                from tools.validation.project import build_inventory
                try:
                    result["configuration"], shaders = build_inventory(root, output)
                    result["artifacts"].update(shaders)
                    if (result["configuration"].get("DEMO_ENABLE_METAL4") == "ON"
                            and (root / "tools/harness/GPUHarness.cpp").is_file()):
                        # The harnesses are EXCLUDE_FROM_ALL ("retired experiments remain
                        # explicit targets"), so `--target all` does not build them and the
                        # default gate must not require them. When a candidate does build
                        # one, its hash is still recorded so a stale binary is visible.
                        harness = output / "build/GPUHarness"
                        if harness.is_file() and harness.resolve() == harness and os.access(harness, os.X_OK):
                            result["artifacts"]["build/GPUHarness"] = digest(harness)
                        else:
                            result["harness"] = "not built: EXCLUDE_FROM_ALL target"
                except (OSError, ValueError) as exc:
                    reason = str(exc)
            if not reason:
                result["status"] = "PASS"
    for file in [output / c["log"] for c in result["commands"]] + [
            output / f for f in case.get("outputs", [])]:
        if file.is_file() and not file.is_symlink():
            result["artifacts"][file.relative_to(output).as_posix()] = digest(file)
    result.update(seconds=time.monotonic() - start, reason=reason)
    save(output / "result.json", result)
    return result


def main():
    p = argparse.ArgumentParser()
    p.add_argument("command", choices=["audit", "check"])
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--policy", type=Path, default=Path("validation/policies/local.json"))
    p.add_argument("--case")
    p.add_argument("--candidate-root", type=Path, help="clean checkout for runtime.bound.metal")
    args = p.parse_args()
    root, out = Path.cwd(), args.output.resolve()
    if args.candidate_root:
        if args.command != "check" or args.case != "runtime.bound.metal":
            p.error("--candidate-root is only for runtime.bound.metal")
        root = args.candidate_root.resolve()
    if args.command == "audit":
        out.mkdir(parents=True, exist_ok=False)
        info = audit(root)
        save(out / "audit.json", info)
        print(info["sha"], "missing test files:", len(info["missing_test_files"]), out)
        return 0
    from tools.agent.core import policy_checks
    cases = policy_checks(json.loads(args.policy.read_text(encoding="utf8")))
    if args.case not in cases:
        p.error("unknown case")
    if args.case == "runtime.bound.metal":
        from tools.validation.bound import pipeline
        try:
            result = pipeline(root, out, cases, digest(args.policy))
        except (ValueError, OSError, subprocess.CalledProcessError) as exc:
            print("BLOCKED", exc, file=sys.stderr)
            return 2
        print(result["status"], result.get("reason") or "", out)
        return 0 if result["status"] == "PASS" else 2
    result = run_case(args.case, cases[args.case], root, out, git(root, "rev-parse", "HEAD"))
    result.update(dirty=git(root, "status", "--short"), policy_hash=digest(args.policy))
    save(out / "result.json", result)
    print(result["status"], result["reason"] or "", out)
    return 0 if result["status"] == "PASS" else 2


if __name__ == "__main__":
    sys.exit(main())
