import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const safeEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|HOME|TMPDIR|TEMP|TMP|USER|LOGNAME|LANG|LC_ALL|DEVELOPER_DIR)$/i.test(
        name,
      ),
    ),
  );

// Never inherit model credentials or project cwd.
export async function invoke(args, cwd, timeout = 60_000) {
  if (process.platform !== "darwin")
    throw Error("METALPERFTRACE_NOT_CONFIGURED");
  const custom = process.env.OPTICKS_METALPERFTRACE_EXE;
  const exe = custom ?? "/usr/bin/metalperftrace";
  if (!isAbsolute(exe) || !/\/metalperftrace$/i.test(exe) || !existsSync(exe))
    throw Error("METALPERFTRACE_NOT_CONFIGURED");
  const { stdout } = await exec(exe, args, {
    cwd,
    env: safeEnv(),
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout ?? "";
}

const label = (s) => {
  const text = String(s ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .trim();
  if (
    /^([a-z]:\\|\/(?:Users|Applications|System|Library|Volumes|var|tmp|private)\/)/i.test(
      text,
    )
  )
    return "[redacted]";
  return text.slice(0, 120);
};

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const round2 = (n) => Math.round(n * 100) / 100;
const round3 = (n) => Math.round(n * 1000) / 1000;

function formatStat(stat) {
  if (!stat || typeof stat !== "object") return null;
  const avg = num(stat["Average (ms)"] ?? stat.Average);
  const min = num(stat["Min (ms)"] ?? stat.Min);
  const max = num(stat["Max (ms)"] ?? stat.Max);
  const sd = num(stat["StdDev (ms)"] ?? stat.StdDev);
  if (avg === null) return null;
  return {
    avg,
    min: min ?? 0,
    max: max ?? avg,
    sd: sd ?? 0,
    count: num(stat.Count) ?? 0,
    text: `avg=${round2(avg)} min=${round2(min ?? 0)} max=${round2(max ?? avg)} sd=${round2(sd ?? 0)}`,
  };
}

export async function replay(
  file,
  _id,
  run = invoke,
  detail,
  _root,
  timingRuns = 1,
) {
  let stage = "OVERVIEW";
  try {
    const out = await run([
      "overview",
      "--json",
      "--include-state-transitions",
      file,
    ]);
    const sessions = JSON.parse(out);
    if (!Array.isArray(sessions) || sessions.length === 0)
      throw Error("EMPTY_OVERVIEW");

    const entries = [];
    let eid = 1;
    let totalFrames = 0;
    let totalCmdBufs = 0;
    let maxDurationSec = 0;
    const warnings = [];
    const invocations = [];
    const durationTop = [];

    for (const proc of sessions) {
      const procName = label(proc.Process || "Process");
      const pid = num(proc.PID);
      const ru = proc["Resource Usage"] ?? {};

      // Process-level resource counters (record once for the primary/first few processes)
      const phys = num(ru["Physical Footprint (MiB)"]);
      const peak = num(ru["Peak Physical Footprint (MiB)"]);
      const metalMem = num(ru["Metal Device Allocated Size (MiB)"]);
      const headroom = num(ru["Memory Limit Headroom (MiB)"]);
      if (phys !== null)
        invocations.push({
          counter: `${procName}.Memory`,
          value: `cur=${round2(phys)} peak=${round2(peak ?? phys)} metal=${round2(metalMem ?? 0)} headroom=${round2(headroom ?? 0)}`,
          unit: "MiB",
        });

      const userCpu = num(ru["CPU User Time (Seconds)"]);
      const sysCpu = num(ru["CPU Sys Time (Seconds)"]);
      const pInst = num(ru["Total P-Core Instruction Count"]);
      const totInst = num(ru["Total Instruction Count"]);
      const totCyc = num(ru["CPU Cycle Count"]);
      if (userCpu !== null || sysCpu !== null) {
        const totCpu = (userCpu ?? 0) + (sysCpu ?? 0);
        const pPct =
          pInst !== null && totInst && totInst > 0
            ? round2((pInst / totInst) * 100)
            : null;
        const ipc =
          totInst && totCyc && totCyc > 0 ? round2(totInst / totCyc) : null;
        invocations.push({
          counter: `${procName}.CPU`,
          value:
            `total=${round2(totCpu)}s user=${round2(userCpu ?? 0)}s sys=${round2(sysCpu ?? 0)}s` +
            (pPct !== null ? ` P-core=${pPct}%` : "") +
            (ipc !== null ? ` IPC=${ipc}` : ""),
          unit: "",
        });
      }

      const diskR = num(ru["Disk Reads (MiB)"]);
      const diskW = num(ru["Disk Writes (MiB)"]);
      if (diskR !== null || diskW !== null)
        invocations.push({
          counter: `${procName}.DiskIO`,
          value: `read=${round2(diskR ?? 0)} write=${round2(diskW ?? 0)}`,
          unit: "MiB",
        });

      const layers = Array.isArray(proc.Layers) ? proc.Layers : [];
      if (layers.length === 0) {
        entries.push({
          eid: eid++,
          procName,
          pid,
          layerName: "(no Metal layers)",
          config: {},
          stats: {},
          resourceUsage: ru,
          states: proc.States ?? {},
          frames: 0,
          cmdBufs: 0,
        });
        continue;
      }

      for (const layer of layers) {
        const cfg = layer.Configuration ?? {};
        const totalStats = layer["Total Session Stats"] ?? {};
        const presented = totalStats["Presented Frame Stats"] ?? {};
        const skipped = totalStats["Skipped Frame Stats"] ?? {};
        const w = num(cfg["Width (pixels)"]);
        const h = num(cfg["Height (pixels)"]);
        const fmt = label(cfg["MTL Pixel Format Name"] || "");
        const layerName = label(cfg.Name || `Layer ${layer["Layer ID"] ?? ""}`);
        const dim = w && h ? ` (${w}x${h}${fmt ? " " + fmt : ""})` : "";
        const passName = label(`${procName} · ${layerName}${dim}`);

        const frames = num(presented["Frame Count"]) ?? 0;
        const cmdBufs = num(presented["Command Buffer Count"]) ?? 0;
        const durSec = num(totalStats["Total Duration (sec)"]) ?? 0;
        totalFrames += frames;
        totalCmdBufs += cmdBufs;
        if (durSec > maxDurationSec) maxDurationSec = durSec;

        const curEid = eid++;
        entries.push({
          eid: curEid,
          procName,
          pid,
          layerName: passName,
          config: cfg,
          stats: totalStats,
          resourceUsage: ru,
          states: proc.States ?? {},
          frames,
          cmdBufs,
        });

        const fps = num(presented.FPS);
        const skippedFrames = num(skipped["Frame Count"]) ?? 0;
        const detached = num(presented["Detach Count"]) ?? 0;
        if (fps !== null)
          invocations.push({
            counter: `${layerName}.FPS`,
            value: `${round2(fps)} (${frames} frames, ${skippedFrames} skipped, ${detached} detached)`,
            unit: "FPS",
          });
        if (skippedFrames > 0) warnings.push(`SKIPPED_FRAMES_${skippedFrames}`);

        const metricDefs = [
          ["FrameInterval", totalStats["Frame-On-Glass Interval Stats"]],
          ["OnGPU", presented["On-GPU Walltime Stats"]],
          ["CPU_BeginToPresent", presented["End-to-end Walltime Stats (CPU)"]],
          ["GPU_EndToEnd", presented["End-to-end Walltime Stats (GPU)"]],
          ["NextDrawableWait", presented["Next Drawable Wait Walltime Stats"]],
          ["PresentLateness", totalStats["On-Glass Present Lateness Stats"]],
        ];
        for (const [mKey, rawStat] of metricDefs) {
          const st = formatStat(rawStat);
          if (!st) continue;
          invocations.push({
            counter: `${layerName}.${mKey}`,
            value: st.text,
            unit: "ms",
          });
          durationTop.push({
            eid: curEid,
            value: st.avg / 1000,
            type: mKey,
            name: `${layerName} · ${mKey} (${st.text} ms)`,
          });
          if (mKey === "FrameInterval" && st.max > 50)
            warnings.push(`MAX_FRAME_SPIKE_${round2(st.max)}MS`);
        }

        const sc = presented["Shader Compiler"] ?? {};
        const compCount = num(sc["Total Shader Compilations"]) ?? 0;
        const cachedCount = num(sc["Total Cached Shader Compilations"]) ?? 0;
        const psoCount = num(sc["Total Pipeline States"]) ?? 0;
        const compTime = num(sc["Total Shader Compilation Time"]) ?? 0;
        if (psoCount > 0 || compCount > 0 || cachedCount > 0) {
          invocations.push({
            counter: `${layerName}.ShaderCompiler`,
            value: `time=${round3(compTime)}s new=${compCount} cached=${cachedCount} psos=${psoCount}`,
            unit: "",
          });
          if (compCount > 0) warnings.push(`SHADER_COMPILATIONS_${compCount}`);
        }

        const mfxFrames = num(presented["MetalFX Enabled Frames"]) ?? 0;
        if (mfxFrames > 0) {
          const temporal =
            num(presented["Metal FX Temporal Scaling Frames"]) ?? 0;
          const spatial =
            num(presented["Metal FX Spatial Scaling Frames"]) ?? 0;
          const interp =
            num(presented["MetalFX Frame Interpolator Enabled Frames"]) ?? 0;
          const ratio = formatStat(presented["Metal FX Scaling Ratio Stats"]);
          invocations.push({
            counter: `${layerName}.MetalFX`,
            value:
              `frames=${mfxFrames} temporal=${temporal} spatial=${spatial} interp=${interp}` +
              (ratio ? ` ratio=${round2(ratio.avg)}` : ""),
            unit: "",
          });
        }
      }
    }

    const passes = entries.slice(0, 128).map((e) => ({
      name: e.layerName,
      begin: e.eid,
      end: e.eid,
      draws: e.frames,
      dispatches: e.cmdBufs,
    }));

    const frame = {
      adapter: "metalperftrace",
      api: "Metal / PerfTrace",
      events: totalFrames || entries.length,
      drawCalls: `${totalFrames} frames, ${totalCmdBufs} cmdbufs (${round2(maxDurationSec)}s)`,
      passCount: entries.length,
      passes,
      draws: entries.slice(0, 64).map((e) => ({
        eid: e.eid,
        type: "MetalLayer",
        pass: e.layerName,
      })),
      invocations: invocations.slice(0, 24),
      warnings,
    };

    if (durationTop.length) {
      frame.duration = {
        source: "metalperftrace overview",
        unit: "Seconds",
        samples: durationTop.length,
        top: durationTop.sort((a, b) => b.value - a.value).slice(0, 10),
      };
    }

    if (!detail && timingRuns === 3) {
      frame.signals = {
        edges: [],
        resources: entries
          .map((e) => `${e.procName}:${e.layerName}`)
          .slice(0, 16),
        usage: [],
        samples: [],
      };
    }

    // Single EID drill-down (/gpu-event or capture_investigate)
    if (detail) {
      stage = "EVENT";
      const target = entries.find((e) => e.eid === detail.eid);
      if (!target) throw Error("METALPERFTRACE_UNKNOWN_EVENT");

      frame.event = {
        eid: target.eid,
        name: target.layerName,
        type: "MetalLayer",
      };

      const rows = [];
      const pushRow = (kind, name, val) => {
        if (val === undefined || val === null || val === "") return;
        rows.push({
          stage: "overview",
          kind,
          set: 0,
          slot: rows.length,
          name: label(`${name}=${val}`),
        });
      };

      const cfg = target.config ?? {};
      pushRow(
        "config",
        "Resolution",
        `${cfg["Width (pixels)"] ?? "?"}x${cfg["Height (pixels)"] ?? "?"}`,
      );
      pushRow("config", "PixelFormat", cfg["MTL Pixel Format Name"]);
      pushRow(
        "config",
        "DurationSec",
        round2(num(target.stats?.["Total Duration (sec)"]) ?? 0),
      );

      const presented = target.stats?.["Presented Frame Stats"] ?? {};
      const skipped = target.stats?.["Skipped Frame Stats"] ?? {};
      pushRow("presented", "FPS", round2(num(presented.FPS) ?? 0));
      pushRow("presented", "Frames", presented["Frame Count"]);
      pushRow("presented", "Detached", presented["Detach Count"]);
      pushRow("presented", "Skipped", skipped["Frame Count"]);
      pushRow(
        "presented",
        "CmdBufsPerSec",
        round2(num(presented["Command Buffers Per Second"]) ?? 0),
      );

      for (const [k, v] of [
        ["FrameIntervalMs", target.stats?.["Frame-On-Glass Interval Stats"]],
        ["OnGPUMs", presented["On-GPU Walltime Stats"]],
        ["CPUBeginToPresentMs", presented["End-to-end Walltime Stats (CPU)"]],
        ["GPUEndToEndMs", presented["End-to-end Walltime Stats (GPU)"]],
        ["EndToEndTotalMs", presented["End-to-end Walltime Stats (Total)"]],
        [
          "GPUDoneToCompleteMs",
          presented["GPU Done-to-Completion Walltime Stats"],
        ],
        ["NextDrawableWaitMs", presented["Next Drawable Wait Walltime Stats"]],
        [
          "PresentLatenessMs",
          target.stats?.["On-Glass Present Lateness Stats"],
        ],
      ]) {
        const st = formatStat(v);
        if (st) pushRow("timing", k, st.text);
      }

      for (const [k, v] of Object.entries(target.resourceUsage ?? {})) {
        if (rows.length >= 32) break;
        if (typeof v === "number") pushRow("resource", k, round2(v));
      }

      const states = target.states ?? {};
      for (const [domain, items] of Object.entries(states)) {
        if (rows.length >= 32) break;
        pushRow(
          "state",
          domain,
          Array.isArray(items) ? `${items.length} transitions` : String(items),
        );
      }

      frame.bindings = { total: rows.length, rows: rows.slice(0, 32) };
      frame.invocations = rows.slice(0, 24).map((r) => ({
        counter: `${r.kind}.${r.slot}`,
        value: r.name,
        unit: "",
      }));
    }

    return frame;
  } catch (e) {
    if (
      e.message === "METALPERFTRACE_NOT_CONFIGURED" ||
      e.message === "METALPERFTRACE_UNKNOWN_EVENT"
    )
      throw e;
    throw Error("METALPERFTRACE_" + stage + "_FAILED");
  }
}
