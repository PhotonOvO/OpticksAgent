"""H02 Metal compute/readback, including a deliberate CPU-side mismatch."""
import argparse
import os
from pathlib import Path
import re

from tools.validation.cli import digest, execute, save


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--expected", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--timeout", type=int, default=60)
    args = parser.parse_args()
    exe = args.exe.resolve()
    if args.timeout <= 0 or not exe.is_file() or digest(exe) != args.expected:
        parser.error("invalid timeout or GPUHarness hash")
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=False)
    env = dict(os.environ, MTL_DEBUG_LAYER="1", MTL_DEBUG_LAYER_ERROR_MODE="assert",
               MTL_SHADER_VALIDATION="1", MTL_SHADER_VALIDATION_REPORT_TO_STDERR="1")
    result = dict(status="FAIL", exe_sha256=args.expected, runs=[])
    for negative in (False, True):
        log = out / ("negative.log" if negative else "compute.log")
        argv = [str(exe)] + (["--inject-mismatch"] if negative else [])
        shutdown = {}
        code = execute(argv, out, log, args.timeout, env=env, shutdown=shutdown, compute=True)
        text = log.read_text(errors="replace")
        tokens = re.findall(r"\[GPUHarness\] submitted round=(\d+) token=(\d+)", text)
        checked = re.findall(r"\[GPUHarness\] verified round=(\d+) pairs=128", text)
        present = re.search(
            r"\[GPUHarness\] present-failure token=(\d+) status=rebuild", text)
        retired = re.search(
            r"\[GPUHarness\] retire-in-flight reclaimed token=(\d+)", text)
        graphics = re.search(
            r"\[GPUHarness\] graphics submitted token=(\d+) draw=fullscreen-triangle", text)
        graphics_verified = re.search(
            r"\[GPUHarness\] graphics verified pixels=(\d+) token=(\d+)", text)
        upload = re.search(
            r"\[GPUHarness\] upload-manager staged-bytes=(\d+) token=(\d+) verified", text)
        frame_context = re.search(
            r"\[GPUHarness\] frame-context index=(\d+) valid=1", text)
        transient = re.search(
            r"\[GPUHarness\] transient-allocator capacity=(\d+) reuse-offset=0 verified", text)
        transient_growth = re.search(
            r"\[GPUHarness\] transient-allocator growth-from=(\d+) to=4096 verified", text)
        valid = (digest(exe) == args.expected and [r for r, _ in tokens] == ["0", "1"]
                 and text.count("[GPUHarness] abandoned slot=0") == 1
                 and "[GPUHarness] device=" in text and "owns-device=1" in text
                 and "Metal API Validation Enabled" in text and "Metal GPU Validation Enabled" in text
                 and 0 < int(tokens[0][1]) < int(tokens[1][1])
                 and not re.search(r"validation error|failed assertion|GPU fault|device lost", text, re.I))
        if negative:
            valid = (valid and code == 1 and checked == ["0"] and "mismatch round=1 index=0" in text
                     and "[GPUHarness] failed: CPU/GPU mismatch" in text)
        else:
            valid = (valid and code == 0 and checked == ["0", "1"] and shutdown["status"] == "PASS"
                     and present is not None and retired is not None
                     and present.group(1) == retired.group(1)
                     and int(present.group(1)) > int(tokens[1][1])
                     and graphics is not None and graphics_verified is not None
                     and graphics_verified.group(1) == "256"
                     and graphics_verified.group(2) == graphics.group(1)
                     and int(graphics.group(1)) == int(present.group(1)) + 1
                     and upload is not None and upload.group(1) == "128"
                     and frame_context is not None and frame_context.group(1) == "0"
                     and transient is not None and transient.group(1) == "4096"
                     and transient_growth is not None)
        result["runs"].append(dict(argv=argv, exit_code=code, tokens=tokens, verified=checked,
                                   expected_failure=negative, shutdown=shutdown, log_hash=digest(log)))
        if not valid:
            save(out / "result.json", result)
            print("FAIL", log)
            return 1
    result["status"] = "PASS"
    save(out / "result.json", result)
    print("PASS", out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
