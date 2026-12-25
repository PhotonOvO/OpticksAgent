import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, realpath, stat } from "node:fs/promises";
import { dirname, join, isAbsolute, extname } from "node:path";
import { promisify } from "node:util";
import { invoke } from "./renderdoc.mjs";

const exec = promisify(execFile);
const digest = (text) => createHash("sha256").update(text).digest("hex");

const safeMacEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|HOME|TMPDIR|TEMP|TMP|USER|LOGNAME|LANG|LC_ALL|DEVELOPER_DIR)$/i.test(
        name,
      ),
    ),
  );

export async function invokeGpuCapture(args, cwd) {
  const exe = process.env.OPTICKS_GPUCAPTURE_EXE ?? "/usr/bin/gpucapture";
  if (
    process.platform !== "darwin" ||
    !isAbsolute(exe) ||
    !/\/gpucapture$/i.test(exe) ||
    !existsSync(exe)
  )
    throw Error("GPUCAPTURE_NOT_CONFIGURED");
  const { stdout, stderr } = await exec(exe, args, {
    cwd,
    env: safeMacEnv(),
    timeout: 90_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return (stdout ?? "") + (stderr ?? "");
}

// Only a user-selected local preset, never an executable or argv supplied by a model.
async function preset(name) {
  try {
    const file = process.env.OPTICKS_CAPTURE_PRESETS;
    if (!file || !isAbsolute(file) || !/^[a-zA-Z0-9_-]{1,48}$/.test(name))
      throw Error();
    const config = JSON.parse(
      (await readFile(file, "utf8")).replace(/^\uFEFF/, ""),
    );
    if (!Object.hasOwn(config, name)) throw Error();
    const p = config[name];
    if (!Number.isInteger(p.frame) || p.frame < 1 || p.frame > 1000000)
      throw Error();

    if (p.tool === "gpucapture") {
      const hasExe = typeof p.exe === "string";
      const hasProcess = typeof p.process === "string";
      if (hasExe === hasProcess) throw Error();
      if (hasExe) {
        if (
          !isAbsolute(p.exe) ||
          typeof p.cwd !== "string" ||
          !isAbsolute(p.cwd) ||
          !Array.isArray(p.args) ||
          !p.args.every((x) => typeof x === "string")
        )
          throw Error();
      } else if (!/^[a-zA-Z0-9_.\- ]{1,80}$/.test(p.process)) {
        throw Error();
      }
      if (
        p.boundary !== undefined &&
        (typeof p.boundary !== "string" ||
          !/^[a-zA-Z0-9_-]{1,32}$/.test(p.boundary))
      )
        throw Error();
      if (p.validation !== undefined && typeof p.validation !== "boolean")
        throw Error();
      return p;
    }

    if (
      ![p.exe, p.cwd].every(
        (x) => typeof x === "string" && /^[a-z]:[\\/]/i.test(x),
      ) ||
      extname(p.exe).toLowerCase() !== ".exe" ||
      !Array.isArray(p.args) ||
      !p.args.every((x) => typeof x === "string")
    )
      throw Error();
    return p;
  } catch {
    throw Error("BAD_PRESET");
  }
}
export async function approvePreset(name) {
  const p = await preset(name);
  return { name, hash: digest(JSON.stringify(p)) };
}

function findPidInCaptureList(output, processName) {
  const needle = processName.toLowerCase();
  const matches = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    if (m[2].toLowerCase().includes(needle)) matches.push(Number(m[1]));
  }
  if (matches.length !== 1) throw Error("GPUCAPTURE_PROCESS_NOT_FOUND");
  return matches[0];
}

export async function grab(spec, root, id, run) {
  const p = await preset(spec.name);
  if (digest(JSON.stringify(p)) !== spec.hash)
    throw Error("RDC_PRESET_CHANGED");
  const dir = join(root, id);
  await mkdir(root, { recursive: true, mode: 0o700 });
  // Creating this private directory is the launch fence. Never relaunch after
  // a crash between starting an application and publishing its capture path.
  const manifest = join(dir, "completed.json");
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try {
      return JSON.parse(await readFile(manifest, "utf8")).file;
    } catch {
      throw Error(
        p.tool === "gpucapture"
          ? "GPUCAPTURE_INTERRUPTED"
          : "RDC_CAPTURE_INTERRUPTED",
      );
    }
  }

  if (p.tool === "gpucapture") {
    const runCap = run ?? invokeGpuCapture;
    const outPath = join(dir, "frame.gputrace");
    let child = null;
    try {
      let pid;
      if (p.exe) {
        // Follow using-gpucapture (+ optional using-metal-validation): launch
        // with MTL_CAPTURE_ENABLED=1 and MTLCAPTURE_WAIT_FOR_SIGNAL=1 so
        // short-lived apps pause until attach.
        child = spawn(p.exe, p.args, {
          cwd: p.cwd,
          env: {
            ...safeMacEnv(),
            MTL_CAPTURE_ENABLED: "1",
            MTLCAPTURE_WAIT_FOR_SIGNAL: "1",
            ...(p.validation
              ? {
                  MTL_DEBUG_LAYER: "1",
                  MTL_SHADER_VALIDATION: "1",
                  MTL_SHADER_VALIDATION_REPORT_TO_STDERR: "1",
                }
              : {}),
          },
          stdio: "ignore",
        });
        pid = child.pid;
        if (!pid) throw Error("GPUCAPTURE_LAUNCH_FAILED");
        await new Promise((r) => setTimeout(r, 300));
      } else {
        const listOut = await runCap(["list"], dir);
        pid = findPidInCaptureList(listOut, p.process);
      }
      const capArgs = [
        "start",
        "--pid",
        String(pid),
        "--count",
        String(p.frame),
        "--output",
        outPath,
        ...(p.boundary ? ["--boundary", p.boundary] : []),
      ];
      await runCap(capArgs, p.cwd ?? dir);
      const file = await realpath(outPath);
      const st = await stat(file);
      if (
        dirname(file) !== (await realpath(dir)) ||
        extname(file).toLowerCase() !== ".gputrace" ||
        (!st.isDirectory() && !st.isFile())
      )
        throw Error();
      await writeFile(manifest, JSON.stringify({ file }), { flag: "wx" });
      return file;
    } catch (e) {
      if (
        e.message === "GPUCAPTURE_NOT_CONFIGURED" ||
        e.message === "GPUCAPTURE_PROCESS_NOT_FOUND"
      )
        throw e;
      throw Error("GPUCAPTURE_FAILED");
    } finally {
      if (child && child.exitCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }
    }
  }

  const runRdc = run ?? invoke;
  let output;
  try {
    output = await runRdc(
      [
        "capture",
        "--frame",
        String(p.frame),
        "--timeout",
        "60",
        "--json",
        "-o",
        join(dir, "frame.rdc"),
        "--",
        p.exe,
        ...p.args,
      ],
      p.cwd,
    );
    const result = JSON.parse(output.trim().split(/\r?\n/).at(-1));
    if (!result.success || !result.local) throw Error();
    const file = await realpath(result.path);
    if (
      dirname(file) !== (await realpath(dir)) ||
      extname(file).toLowerCase() !== ".rdc"
    )
      throw Error();
    await writeFile(manifest, JSON.stringify({ file }), { flag: "wx" });
    return file;
  } catch {
    throw Error("RDC_CAPTURE_FAILED");
  }
}

export function compare(a, b) {
  if (a.api !== b.api || a.adapter !== b.adapter) throw Error("INCOMPATIBLE");
  const lines = [
    a.api + " · " + a.sha256.slice(0, 12) + " → " + b.sha256.slice(0, 12),
    "Events " + a.events + " → " + b.events,
    "Passes " + a.passCount + " → " + b.passCount,
    "Draws " + a.drawCalls + " → " + b.drawCalls,
  ];
  const shape = (p) => (p ? [p.name, p.draws, p.dispatches].join(" / ") : "—");
  for (let i = 0; i < Math.max(a.passes.length, b.passes.length); i++) {
    const left = shape(a.passes[i]),
      right = shape(b.passes[i]);
    if (left !== right) lines.push("#" + (i + 1) + " " + left + " → " + right);
  }
  if (lines.length === 4) lines.push("已记录的 Pass 名称、绘制和派发数量一致");
  if ([a, b].some((f) => f.passCount > f.passes.length))
    lines.push("只比较已记录的 Pass 前缀");
  for (const f of [a, b]) {
    const top = f.duration?.top[0];
    lines.push(
      top
        ? "E" +
            top.eid +
            " " +
            (top.name ?? "") +
            " " +
            (top.value * 1e6).toFixed(3) +
            " µs"
        : "GPU Duration unavailable",
    );
  }
  return lines
    .concat(
      "按顺序比较结构。两次回放的峰值事件独立列出，不能据此判定帧性能回归。",
    )
    .join("\n");
}
