"""Offline H01 evidence check. Pin the manifest digest outside the evidence directory."""
import argparse
import json
from pathlib import Path
import sys

from tools.agent.orchestrator import verify
from tools.validation.bound import CHECK
from tools.validation.cli import digest


def verify_h01(folder, sha, seal, policy_hash):
    verify(folder, seal, sha, sha, policy_hash, ["build.project", CHECK], False)
    build = json.loads((folder / "build.project/result.json").read_text(encoding="utf8"))
    runtime = folder / CHECK
    result = json.loads((runtime / "result.json").read_text(encoding="utf8"))
    capture = json.loads((runtime / "capture/result.json").read_text(encoding="utf8"))
    assets = json.loads((runtime / "assets.json").read_text(encoding="utf8"))
    exe = build["artifacts"]["build/Demo"]
    if (result["exe_sha256"] != exe or capture["exe_sha256"] != exe
            or capture["backend"] != "metal" or capture["status"] != "PASS"
            or capture["exit_code"] != 0 or capture["shutdown"]["status"] != "PASS"
            or not assets or assets["GLTF_Sponza/sponza.gltf"] != capture["scene_gltf_sha256"]):
        raise ValueError("inconsistent H01 capture")
    for name, expected in assets.items():
        asset = runtime / "runtime/resources" / name
        if asset.resolve() != asset or digest(asset) != expected:
            raise ValueError("stale runtime asset: " + name)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--sha", required=True)
    p.add_argument("--expected", required=True)
    p.add_argument("--policy", type=Path, default=Path("validation/policies/local.json"))
    args = p.parse_args()
    try:
        verify_h01(args.output.resolve(), args.sha, args.expected, digest(args.policy))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print("FAIL", exc, file=sys.stderr)
        return 1
    print("PASS", args.sha, args.expected)
    return 0


if __name__ == "__main__":
    sys.exit(main())
