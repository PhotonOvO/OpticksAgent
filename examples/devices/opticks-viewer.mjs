// Trusted, host-local adapter. Copy outside the source tree, set absolute paths
// here, then pin this file in the worker configuration before any execution.
import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import assert from "node:assert/strict";

const cmake = ""; // absolute path to cmake or cmake.exe
const scene = ""; // absolute path to a prepared glTF scene
const dependencies = []; // approved -DFETCHCONTENT_SOURCE_DIR_... definitions
const [stage, file] = process.argv.slice(2);
const dir = dirname(file);
const { target, revision, runId } = JSON.parse(readFileSync(file, "utf8"));
const win = process.platform === "win32";
assert(
  win || process.platform === "darwin",
  "This Viewer adapter requires Windows or macOS",
);
const program = win ? "viewer.exe" : "viewer";
const build = join(dir, "build");
const deploy = join(dir, "deploy");
if (target.mode !== "capture")
  throw Error("MGIPViewer has no independent GPU frame sampler");
assert(
  isAbsolute(cmake) &&
    isAbsolute(scene) &&
    existsSync(cmake) &&
    existsSync(scene),
  "Configure local tools and assets before pinning",
);
assert.equal(target.device, hostname());
assert.equal(target.platform, process.platform);
assert.equal(target.backend, win ? "Vulkan" : "Metal");

function command(exe, args, output = false) {
  return execFileSync(exe, args, {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    stdio: output ? ["ignore", "pipe", "inherit"] : "inherit",
    maxBuffer: 2 * 1024 * 1024,
  });
}
switch (stage) {
  case "probe":
    assert(
      existsSync("tools/viewer/Viewer.cpp") && existsSync("CMakeLists.txt"),
    );
    assert.equal(
      command("git", ["rev-parse", "--verify", "HEAD"], true).trim(),
      revision,
    );
    command(cmake, ["--version"]);
    writeFileSync(
      join(dir, "probe.json"),
      JSON.stringify({ revision, runId, target }),
      { flag: "wx" },
    );
    break;
  case "build":
    command(cmake, [
      "-S",
      ".",
      "-B",
      build,
      "-G",
      "Ninja",
      "-DCMAKE_BUILD_TYPE=Release",
      "-DFETCHCONTENT_FULLY_DISCONNECTED=ON",
      "-DDEMO_ENABLE_TRACY=OFF",
      "-DDEMO_ENABLE_D3D12=OFF",
      "-DDEMO_ENABLE_VULKAN=" + (win ? "ON" : "OFF"),
      "-DDEMO_ENABLE_METAL4=" + (win ? "OFF" : "ON"),
      ...dependencies,
    ]);
    command(cmake, ["--build", build, "--target", "MGIPViewer"]);
    copyFileSync(
      join(build, win ? "MGIPViewer.exe" : "MGIPViewer"),
      join(build, program),
    );
    break;
  case "deploy":
    mkdirSync(deploy);
    for (const entry of readdirSync(build, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        (entry.name === program || /\.(dll|dylib)$/i.test(entry.name))
      )
        copyFileSync(join(build, entry.name), join(deploy, entry.name));
    }
    break;
  case "capture": {
    const output = command(
      join(deploy, program),
      [scene, "--output", join(dir, "frame.png"), "pipeline=Mobile"],
      true,
    );
    const stats = JSON.parse(output.trim().split(/\r?\n/).at(-1));
    assert.equal(stats.backend, target.backend.toLowerCase());
    assert.equal(stats.width, 960);
    assert.equal(stats.height, 540);
    // frame_ms is wall time through readback. It must never populate gpuMs.
    writeFileSync(
      join(dir, "observed.json"),
      JSON.stringify({
        width: stats.width,
        height: stats.height,
        backend: stats.backend,
      }),
      { flag: "wx" },
    );
    break;
  }
  default:
    throw Error("Unsupported stage");
}
