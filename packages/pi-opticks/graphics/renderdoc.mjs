import { signals } from "./context.mjs";
import { eventDetail } from "./event.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
const exec = promisify(execFile);

// Never inherit model credentials, user-provided CLI flags or a project cwd.
export async function invoke(args, cwd) {
  const exe = process.env.OPTICKS_RDC_EXE;
  if (
    process.platform !== "win32" ||
    !exe ||
    !isAbsolute(exe) ||
    !/^[a-z]:[\\/].*[\\/]rdc\.exe$/i.test(exe)
  )
    throw Error("RDC_NOT_CONFIGURED");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|USERPROFILE|TEMP|TMP|SystemRoot|windir|APPDATA|LOCALAPPDATA|RENDERDOC_PYTHON_PATH|ProgramFiles|ProgramFiles\(x86\))$/i.test(
        name,
      ),
    ),
  );
  const { stdout } = await exec(exe, args, {
    cwd,
    env: { ...env, PYTHONUTF8: "1" },
    windowsHide: true,
    timeout: 90000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const label = (s) =>
  (/[\\/]/.test(s) ? "[redacted]" : String(s ?? ""))
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .slice(0, 100);
export function rankDurations(runs) {
  const samples = runs.map(
    (rows) =>
      new Map(
        rows
          .filter(
            (r) =>
              r.counter === "GPU Duration" &&
              r.unit === "Seconds" &&
              count(r.eid) &&
              Number.isFinite(r.value) &&
              r.value >= 0,
          )
          .map((r) => [r.eid, r.value]),
      ),
  );
  const ranked = [];
  const spikes = [];
  for (const eid of samples[0].keys()) {
    const values = samples.map((s) => s.get(eid));
    if (values.includes(undefined)) continue;
    values.sort((a, b) => a - b);
    const value = values[Math.floor(values.length / 2)];
    const row = { eid, value };
    if (values.length === 3) {
      row.min = values[0];
      row.max = values[2];
      if (row.max > 2 * value) spikes.push(row);
    }
    ranked.push(row);
  }
  if (!ranked.length) throw Error("NO_TIMINGS");
  const result = {
    source: "RenderDoc replay",
    unit: "Seconds",
    samples: ranked.length,
    top: ranked.sort((a, b) => b.value - a.value).slice(0, 10),
  };
  if (runs.length === 3)
    Object.assign(result, {
      runs: 3,
      statistic: "median",
      spikes: spikes.sort((a, b) => b.max - a.max).slice(0, 5),
    });
  return result;
}
export async function replay(
  file,
  id,
  run = invoke,
  detail,
  root,
  timingRuns = 1,
) {
  const call = (...args) => run(["--session", "oa-" + id, ...args]);
  const json = async (...args) => JSON.parse(await call(...args, "--json"));
  let stage = "OPEN";
  // After a Host crash an rdc daemon with this task UUID may still own the GPU.
  // Never touch the default session or a different task.
  await call("close").catch(() => {});
  let opened = false;
  try {
    await call("open", file, "--timeout", "75");
    opened = true;
    stage = "INFO";
    const info = await json("info");
    if (!info.API || !count(info.Events)) throw Error();
    stage = "PASSES";
    const { passes } = await json("passes");
    if (
      !Array.isArray(passes) ||
      !passes.every(
        (p) =>
          count(p.begin_eid) &&
          count(p.end_eid) &&
          count(p.draws) &&
          count(p.dispatches),
      )
    )
      throw Error();
    const frame = {
      adapter: "renderdoc",
      api: label(info.API),
      events: info.Events,
      drawCalls: label(info["Draw Calls"]),
      passCount: passes.length,
      passes: passes.slice(0, 128).map((p) => ({
        name: label(p.name),
        begin: p.begin_eid,
        end: p.end_eid,
        draws: p.draws,
        dispatches: p.dispatches,
      })),
      warnings: [],
    };
    try {
      const draws = await json("draws", "--limit", "64");
      if (!Array.isArray(draws) || !draws.every((d) => count(d.eid)))
        throw Error();
      frame.draws = draws
        .slice(0, 64)
        .map((d) => ({ eid: d.eid, type: label(d.type), pass: label(d.pass) }));
    } catch {
      frame.warnings.push("DRAWS_UNAVAILABLE");
    }
    try {
      const eid = detail?.eid ?? frame.draws?.[0]?.eid;
      if (eid !== undefined) {
        const p = await json("pipeline", String(eid));
        if (p.eid !== eid || !p.topology) throw Error();
        frame.pipeline = {
          eid,
          topology: label(p.topology),
          graphics: label(p.graphics_pipeline),
          compute: label(p.compute_pipeline),
        };
      }
    } catch {
      frame.warnings.push("PIPELINE_UNAVAILABLE");
    }
    try {
      const { counters } = await json("counters", "--list");
      if (
        !counters.some((c) => c.name === "GPU Duration" && c.unit === "Seconds")
      )
        throw Error();
      const sample = async () =>
        (await json("counters", "--name", "GPU Duration")).rows;
      const first = await sample();
      frame.duration = rankDurations([first]);
      if (timingRuns === 3) {
        try {
          frame.duration = rankDurations([
            first,
            await sample(),
            await sample(),
          ]);
        } catch {
          frame.warnings.push("TIMING_REPEATS_UNAVAILABLE");
        }
      }
    } catch {
      frame.warnings.push("GPU_DURATION_UNAVAILABLE");
    }
    if (frame.duration) {
      try {
        const events = await json("events");
        const byId = new Map(events.map((e) => [e.eid, e]));
        for (const sample of frame.duration.top) {
          const event = byId.get(sample.eid);
          if (event) {
            sample.type = label(event.type);
            sample.name = label(event.name);
          }
        }
      } catch {
        frame.warnings.push("EVENT_NAMES_UNAVAILABLE");
      }
    }
    if (!detail && timingRuns === 3)
      frame.signals = await signals(frame, json, label);
    if (detail) {
      stage = "EVENT";
      await eventDetail(detail, root, call, json, frame);
    }
    return frame;
  } catch (e) {
    throw Error(
      e.message === "RDC_NOT_CONFIGURED" || e.message === "RDC_UNKNOWN_EVENT"
        ? e.message
        : "RDC_" + stage + "_FAILED",
    );
  } finally {
    try {
      await call("close");
    } catch {
      if (opened) throw Error("RDC_CLOSE_FAILED");
    }
  }
}
