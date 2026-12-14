"""H04 phase 1: windowless RenderHarness, explicit LDR/HDR offscreen output.

Runs the independent RenderHarness twice (rgba8unorm/srgb PNG and
rgba16sfloat/linear PFM) and asserts the no-WSI contract: no window, Surface,
Swapchain, ImGui or Editor was created, and acquire/present were never called.
"""
import argparse
import os
from pathlib import Path
import re
import struct

from tools.validation.cli import digest, execute, save


def check_png(path):
    from PIL import Image

    with Image.open(path, formats=["PNG"]) as image:
        image.load()
        if image.size != (64, 48):
            raise ValueError("unexpected PNG size")
        extrema = image.convert("RGB").getextrema()
        if not any(high for _, high in extrema):
            raise ValueError("black PNG")
        r, g, b = image.convert("RGB").getpixel((32, 24))
        if not (r < g < b):
            raise ValueError("PNG channel ordering is not R<G<B")


def check_pfm(path):
    data = path.read_bytes()
    header, _, body = data.partition(b"\n-1.0\n")
    lines = header.split(b"\n")
    if len(lines) != 2 or lines[0] != b"PF" or lines[1] != b"64 48":
        raise ValueError("bad PFM header")
    if len(body) != 64 * 48 * 3 * 4:
        raise ValueError("bad PFM payload size")
    r, g, b = struct.unpack_from("<3f", body, 0)
    if not (abs(r - 0.25) < 1e-3 and abs(g - 0.5) < 1e-3 and abs(b - 0.75) < 1e-3):
        raise ValueError("unexpected PFM pixel")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--expected", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--timeout", type=int, default=120)
    args = parser.parse_args()
    exe = args.exe.resolve()
    if args.timeout <= 0 or not exe.is_file() or digest(exe) != args.expected:
        parser.error("invalid timeout or RenderHarness hash")
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=False)
    env = dict(os.environ, MTL_DEBUG_LAYER="1", MTL_DEBUG_LAYER_ERROR_MODE="assert",
               MTL_SHADER_VALIDATION="1", MTL_SHADER_VALIDATION_REPORT_TO_STDERR="1")
    result = dict(status="FAIL", exe_sha256=args.expected, runs=[])
    configs = [
        (["--format", "rgba8unorm", "--colorspace", "srgb"], "ldr.png", check_png),
        (["--format", "rgba16sfloat", "--colorspace", "linear"], "hdr.pfm", check_pfm),
    ]
    for extra, name, check in configs:
        log = out / (name + ".log")
        image = out / name
        argv = [str(exe), "--width", "64", "--height", "48",
                "--output", str(image)] + extra
        code = execute(argv, out, log, args.timeout, env=env)
        text = log.read_text(errors="replace")
        order = ["[RenderHarness] complete", "[MGIP_SHUTDOWN] begin",
                 "[MGIP_SHUTDOWN] app-released"]
        positions = [text.find(token) for token in order]
        markers_ok = all(pos >= 0 for pos in positions) and positions == sorted(positions)
        valid = (digest(exe) == args.expected and code == 0 and markers_ok
                 and "[RenderHarness] wsi window=0 surface=0 swapchain=0 imGui=0 editor=0" in text
                 and "[RenderHarness] present acquire=0 present=0" in text
                 and "Metal API Validation Enabled" in text
                 and "Metal GPU Validation Enabled" in text
                 and not re.search(r"validation error|failed assertion|GPU fault|device lost", text, re.I))
        if image.is_file() and image.resolve() == image:
            try:
                check(image)
            except (OSError, ValueError) as exc:
                valid = False
                result.setdefault("issues", []).append(f"{name}: {exc}")
        else:
            valid = False
        result["runs"].append(dict(argv=argv, exit_code=code,
                                   image_sha256=digest(image) if image.is_file() else None,
                                   log_hash=digest(log)))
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
