"""Check independently collected before/after RenderDoc event evidence."""
import argparse
import json
from pathlib import Path
import subprocess

from tools.agent.experiment import artifact


def verify(folder, data, base, candidate):
    if base == candidate:
        raise ValueError("fresh candidate required")
    before, after = data["before"], data["after"]
    if before["capture"]["sha256"] == after["capture"]["sha256"]:
        raise ValueError("reused capture")
    if not before["workload"] or before["workload"] != after["workload"]:
        raise ValueError("different workload")
    for row, sha, expected in ((before, base, False), (after, candidate, True)):
        artifact(folder, row["capture"])
        artifact(folder, row["binary"])
        event = json.loads(artifact(folder, row["event"]).read_text(encoding="utf8"))
        if (event["sha"] != sha or event["binary_sha256"] != row["binary"]["sha256"]
                or event["capture_sha256"] != row["capture"]["sha256"]
                or event["workload"] != row["workload"] or event["output_ok"] is not expected
                or not event["pass"] or not event["resource"] or event["binding"] in ("", None)
                or type(event["eid"]) is not int or event["eid"] <= 0):
            raise ValueError("incomplete or unrelated event evidence")
    return {"base": base, "sha": candidate, "status": "PASS"}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("manifest", type=Path)
    p.add_argument("--base", required=True)
    p.add_argument("--root", type=Path, required=True)
    args = p.parse_args()
    current = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=args.root, text=True).strip()
    print(json.dumps(verify(args.manifest.parent, json.loads(args.manifest.read_text(encoding="utf8")),
                            args.base, current)))
