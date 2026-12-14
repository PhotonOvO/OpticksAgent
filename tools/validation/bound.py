"""H01. Consume only the project build sealed earlier in this attempt."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

from tools.validation.capture import capture
from tools.validation.cli import digest, git, save
from tools.validation.project import build_inventory

CHECK = "runtime.bound.metal"
SCENE = "GLTF_Sponza/sponza.gltf"
SKY = "environment/lilienstein_4k.ktx2"


def resources_root():
    return Path(os.environ.get("MGIP_RESOURCES", Path(__file__).resolve().parents[2] / "resources")).resolve()


def verify_build(root, folder, sha, seal):
    path = folder / "result.json"
    if not seal or digest(path) != seal:
        raise ValueError("unsealed or changed build.project result")
    build = json.loads(path.read_text(encoding="utf8"))
    if (build["check"] != "build.project" or build["sha"] != sha or build["status"] != "PASS"
            or build.get("dirty") or git(root, "rev-parse", "HEAD") != sha
            or git(root, "status", "--porcelain")):
        raise ValueError("candidate SHA, cleanliness or build status mismatch")
    commands = build["commands"]
    if (len(commands) != 2 or any(c["exit_code"] != 0 for c in commands)
            or commands[1]["argv"][-2:] != ["--target", "all"]
            or commands[1]["argv"][1:3] != ["--build", str(folder / "build")]):
        raise ValueError("missing successful full project build")
    config, shaders = build_inventory(root, folder)
    artifacts = build["artifacts"]
    if (config != build["configuration"] or config.get("DEMO_ENABLE_METAL4") != "ON"
            or config.get("CMAKE_BUILD_TYPE") != "Release"
            or shaders != {k: v for k, v in artifacts.items() if k.startswith("build/_autogen/")}):
        raise ValueError("configuration or shader inventory mismatch")
    for name in ("build/Demo", "build/CMakeCache.txt", "0.log", "1.log"):
        p = folder / name
        if p.resolve() != p or not p.is_file() or digest(p) != artifacts.get(name):
            raise ValueError("missing or stale build artifact: " + name)
    return artifacts["build/Demo"]


def stage_assets(root, sha, source, destination):
    """Read only assets pinned by the candidate's resources gitlink, never copy local caches."""
    link = git(root, "ls-tree", sha, "--", "resources").split()
    if len(link) != 4 or link[:2] != ["160000", "commit"]:
        raise ValueError("missing resources gitlink")
    revision = link[2]
    names = git(source, "ls-tree", "-r", "--name-only", revision, "--", "GLTF_Sponza", SKY).splitlines()
    if not {SCENE, SKY, "GLTF_Sponza/sponza.bin"} <= set(names):
        raise ValueError("incomplete pinned Sponza profile")
    files = {}
    for name in names:
        src = source / name
        if src.resolve() != src or not src.is_relative_to(source) or "Cache" in src.parts:
            raise ValueError("unexpected asset path: " + name)
        pointer = git(source, "show", revision + ":" + name)
        match = re.fullmatch(r"version https://git-lfs.github.com/spec/v1\noid sha256:([0-9a-f]{64})\nsize (\d+)", pointer)
        if not match or src.stat().st_size != int(match[2]):
            raise ValueError("missing or unresolved LFS asset: " + name)
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, target)
        if digest(target) != match[1]:
            raise ValueError("asset hash mismatch: " + name)
        files[name] = match[1]
    return revision, files


def run_bound(root, output, sha, seal, source=None):
    output.mkdir(parents=True, exist_ok=False)
    start = time.monotonic()
    result = dict(check=CHECK, platform=sys.platform, sha=sha, build_result_sha256=seal,
                  status="FAIL", commands=[], artifacts={}, reason=None)
    build = output.parent / "build.project"
    sandbox = output / "runtime"
    try:
        exe_hash = verify_build(root, build, sha, seal)
        result["status"] = "BLOCKED"
        revision, assets = stage_assets(root, sha, source or resources_root(), sandbox / "resources")
        result.update(resources_commit=revision, exe_sha256=exe_hash, status="FAIL")
        save(output / "assets.json", assets)
        captured = capture(sandbox, build / "build/Demo", output / "capture",
                           "metal", "translate", 180, exe_hash)
        result["commands"].append(dict(argv=captured["argv"], exit_code=captured.get("exit_code"),
                                       log="capture/runtime.log", cwd=str(sandbox)))
        result["shutdown"] = captured.get("shutdown")
        if captured["status"] != "PASS":
            result.update(status=captured["status"], reason=captured["reason"])
        else:
            verify_build(root, build, sha, seal)
            for name, expected in assets.items():
                if digest(sandbox / "resources" / name) != expected:
                    raise ValueError("runtime asset changed: " + name)
            result["status"] = "PASS"
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        result["reason"] = str(exc)
    for name in ["assets.json", "capture/result.json", "capture/metrics.json",
                 "capture/runtime.log", "capture/final.png"]:
        if (output / name).is_file():
            result["artifacts"][name] = digest(output / name)
    result["seconds"] = time.monotonic() - start
    save(output / "result.json", result)
    return result


def pipeline(root, output, cases, policy_hash):
    """Standalone H01 check, with the same per-attempt layout as the orchestrator."""
    from tools.agent.orchestrator import seal_attempt
    from tools.validation.cli import preflight, run_case

    if git(root, "status", "--porcelain"):
        raise ValueError("H01 requires a clean candidate checkout")
    sha = git(root, "rev-parse", "HEAD")
    output.mkdir(parents=True, exist_ok=False)
    save(output / "environment.json", dict(sha=sha, platform=sys.platform, python=sys.version,
          policy_hash=policy_hash, validator={p.name: digest(p) for p in Path(__file__).parent.glob("*.py")}))
    checks = ["build.project", CHECK]
    for name in checks:
        reason = preflight(cases[name], root, output / name)
        if reason:
            result = dict(status="BLOCKED", reason=reason, sha=sha, check=name)
            save(output / "result.json", result)
            return result
    build = output / "build.project"
    result = run_case("build.project", cases["build.project"], root, build, sha)
    if result["status"] == "PASS":
        result = run_bound(root, output / CHECK, sha, digest(build / "result.json"))
    summary = {k: result[k] for k in ("status", "reason", "sha", "check")}
    if summary["status"] == "PASS":
        summary["manifest_sha256"] = seal_attempt(output, sha, sha, checks, policy_hash, False)
    save(output / "result.json", summary)
    return summary
