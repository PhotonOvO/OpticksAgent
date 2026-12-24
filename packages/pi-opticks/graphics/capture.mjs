import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, realpath } from "node:fs/promises";
import { dirname, join, isAbsolute, extname } from "node:path";
import { invoke } from "./renderdoc.mjs";

const digest = (text) => createHash("sha256").update(text).digest("hex");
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
    if (
      ![p.exe, p.cwd].every(
        (x) => typeof x === "string" && /^[a-z]:[\\/]/i.test(x),
      ) ||
      extname(p.exe).toLowerCase() !== ".exe" ||
      !Array.isArray(p.args) ||
      !p.args.every((x) => typeof x === "string") ||
      !Number.isInteger(p.frame) ||
      p.frame < 1 ||
      p.frame > 1000000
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
export async function grab(spec, root, id, run = invoke) {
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
      throw Error("RDC_CAPTURE_INTERRUPTED");
    }
  }
  let output;
  try {
    output = await run(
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
