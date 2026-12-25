import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const UNIT_SEC = { ns: 1e-9, µs: 1e-6, us: 1e-6, ms: 1e-3, s: 1 };
const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
const IDENT_RE = /[a-zA-Z_]\w{5,95}/g;

const safeEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|HOME|TMPDIR|TEMP|TMP|USER|LOGNAME|LANG|LC_ALL|DEVELOPER_DIR)$/i.test(
        name,
      ),
    ),
  );

// Never inherit model credentials, user-provided CLI flags, or a project cwd.
export async function invoke(args, cwd, timeout = 300_000) {
  const custom = process.env.OPTICKS_GPUDEBUG_EXE;
  const exe = custom ?? "/usr/bin/gpudebug";
  if (
    process.platform !== "darwin" ||
    !isAbsolute(exe) ||
    !/\/gpudebug$/i.test(exe) ||
    !existsSync(exe)
  )
    throw Error("GPUDEBUG_NOT_CONFIGURED");
  const { stdout, stderr } = await exec(exe, args, {
    cwd,
    env: safeEnv(),
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  return (stdout ?? "") + (stderr ?? "");
}

const label = (s) => {
  const text = String(s ?? "")
    .replace(/^"|"$/g, "")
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

const raw = (node, idx = 0) => {
  const v = node?.values?.[idx];
  return v && typeof v === "object" ? v.value : undefined;
};

export function parseSeconds(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v / 1e9;
  if (typeof v !== "string") return 0;
  const m = /^\s*([\d.]+)\s*(\S+)/.exec(v);
  return m ? Number(m[1]) * (UNIT_SEC[m[2]] ?? 0) : 0;
}

const parsePct = (v) => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string") return null;
  const m = /^\s*([\d.]+)\s*%/.exec(v);
  return m ? Number(m[1]) : null;
};

const parseNum = (v) => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string") return null;
  const t = v.replace(/,/g, "").trim();
  return /^[\d.]+$/.test(t) ? Number(t) : null;
};

function lastChildren(out) {
  const lines = String(out ?? "")
    .trim()
    .split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const data = JSON.parse(line);
      if (Array.isArray(data.children)) return data.children;
    } catch {
      /* ignore non-JSON lines */
    }
  }
  return null;
}

function parseSummaryCounts(summary) {
  const get = (re) => {
    const m = re.exec(summary ?? "");
    return m ? Number(m[1]) : 0;
  };
  return {
    commandBuffers: get(/(\d+)\s+command buffers?/i),
    encoders: get(/(\d+)\s+encoders?/i),
    draws: get(/(\d+)\s+draw(?:\s+calls?|s)?/i),
    dispatches: get(/(\d+)\s+dispatch(?:es)?/i),
    blits: get(/(\d+)\s+blits?/i),
  };
}

function parseTextureRef(summary) {
  const m = /@tex(\d+)(?:\s+(\d+x\d+))?(?:\s+(\S+))?/.exec(summary ?? "");
  if (!m) return null;
  return {
    id: Number(m[1]),
    dimensions: m[2] ?? "",
    format: m[3] ?? "",
  };
}

function extractIdentifiers(...texts) {
  const out = [];
  const seen = new Set();
  for (const t of texts) {
    for (const m of String(t ?? "").matchAll(IDENT_RE)) {
      const id = m[0];
      if (
        /^(MTL|xlatMtlMain|ScratchBuffer|UnityEditor|CommandEncoder)/.test(id)
      )
        continue;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function parsePipelineInfo(text) {
  const get = (re) => re.exec(text ?? "")?.[1]?.trim() ?? "";
  const blend = [get(/^\s*RGB:\s*(.+)$/m), get(/^\s*Alpha:\s*(.+)$/m)]
    .filter(Boolean)
    .join(" ; ");
  return {
    label: label(get(/^label:\s*(.+)$/m)),
    name: label(get(/^name:\s*(.+)$/m)),
    vertexEntry: label(get(/^vertex:\s*(\S+)/m)),
    fragmentEntry: label(get(/^fragment:\s*(\S+)/m)),
    computeEntry: label(get(/^(?:compute|kernel):\s*(\S+)/m)),
    color0: label(get(/^\s*color0:\s*(.+)$/m)),
    blend: blend ? label(blend) : "",
    sampleCount: parseNum(get(/^sampleCount:\s*(\d+)/m)),
  };
}

function parseAttachmentInfo(text) {
  const get = (re) => re.exec(text ?? "")?.[1]?.trim() ?? "";
  return {
    loadAction: label(get(/^loadAction:\s*(.+)$/m)),
    storeAction: label(get(/^storeAction:\s*(.+)$/m)),
    pixelFormat: label(get(/^pixelFormat:\s*(.+)$/m)),
    dimensions: label(get(/^dimensions:\s*(.+)$/m)),
    storageMode: label(get(/^storageMode:\s*(.+)$/m)),
    usage: label(get(/^usage:\s*(.+)$/m)),
  };
}

function parseDrawStateInfo(text) {
  const get = (re) => re.exec(text ?? "")?.[1]?.trim() ?? "";
  const out = {};
  const viewport = get(/viewport[s]?:\s*(.+)$/im);
  const cull = get(/cull(?:Mode)?:\s*(.+)$/im);
  const winding = get(/(?:frontFacing)?Winding:\s*(.+)$/im);
  const depthCompare = get(/depthCompare(?:Function)?:\s*(.+)$/im);
  const depthWrite = get(/depthWrite(?:Enabled)?:\s*(.+)$/im);
  if (viewport) out.viewport = label(viewport);
  if (cull) out.cullMode = label(cull);
  if (winding) out.winding = label(winding);
  if (depthCompare) out.depthCompare = label(depthCompare);
  if (depthWrite) out.depthWrite = label(depthWrite);
  return out;
}

function pickPassName(groups, encLabel, fallback) {
  const meaningful = (groups ?? []).filter(
    (g) => g && !/^(UnityEditor\.GameView|WaitForRenderJobs)$/i.test(g),
  );
  if (
    encLabel &&
    !/^MTL(Render|Compute|Blit)CommandEncoder\s+\d+$/i.test(encLabel)
  )
    return encLabel;
  if (meaningful.length) return meaningful.slice(-2).join(" / ");
  return encLabel || fallback;
}

export async function replay(
  file,
  id,
  run = invoke,
  detail,
  root,
  timingRuns = 1,
  workflow,
) {
  let stage = "OPEN";
  let sid = null;
  const tcall = (cmds, timeout) =>
    run(
      ["-s", String(sid), "-q", ...cmds.flatMap((c) => ["-c", c])],
      undefined,
      timeout,
    );
  const jcall = async (path, listCmd = "list --all") => {
    try {
      return lastChildren(
        await run([
          "-s",
          String(sid),
          "--json",
          "-q",
          "-c",
          "go /",
          "-c",
          "go " + path,
          "-c",
          listCmd,
        ]),
      );
    } catch {
      return null;
    }
  };
  const readCounters = async (enc, group) => {
    const nodes = await jcall(`performance/encoders/${enc}/counters/${group}`);
    const out = {};
    for (const n of nodes ?? []) {
      const v = raw(n, 0);
      if (v !== undefined && v !== null) out[n.name] = v;
    }
    return out;
  };

  // Walk the static Metal command hierarchy (commands/cb*/grp*/re*|ce*|be*) so
  // the full rendering pipeline (passes, draws, attachments, bindings, shader
  // entries) is available even without GPU profiling counters.
  const walkCommandTree = async (maxEncoders = 192) => {
    const cbs = ((await jcall("commands")) ?? []).filter(
      (cb) => !/^0\s+encoders?/i.test(label(raw(cb, 0))),
    );
    const stack = cbs
      .map((cb, idx) => ({
        path: `commands/${cb.name}`,
        order: [idx],
        groups: [],
      }))
      .reverse();
    const encoders = [];
    let visited = 0;
    while (stack.length && encoders.length < maxEncoders && visited < 400) {
      const cur = stack.pop();
      visited++;
      const children = (await jcall(cur.path)) ?? [];
      for (let i = children.length - 1; i >= 0; i--) {
        const ch = children[i];
        const name = ch.name;
        const lbl = label(raw(ch, 0));
        const summ = label(raw(ch, 1));
        if (name.startsWith("grp")) {
          // Prune empty debug groups that contain no draw/dispatch/blit work.
          if (!summ) continue;
          stack.push({
            path: `${cur.path}/${name}`,
            order: [...cur.order, i],
            groups: lbl ? [...cur.groups, lbl] : cur.groups,
          });
        } else if (/^(re|ce|be)\d+$/.test(name)) {
          const c = parseSummaryCounts(summ);
          const kind = name.startsWith("re")
            ? "Render"
            : name.startsWith("ce")
              ? "Compute"
              : "Blit";
          encoders.push({
            debugPath: `${cur.path}/${name}`,
            shortName: name,
            kind,
            groups: cur.groups,
            label: lbl,
            name: pickPassName(cur.groups, lbl, name),
            draws: c.draws,
            dispatches: c.dispatches,
            blits: c.blits,
            summary: summ,
            order: [...cur.order, i],
          });
        }
      }
    }
    encoders.sort((a, b) => {
      const len = Math.min(a.order.length, b.order.length);
      for (let i = 0; i < len; i++)
        if (a.order[i] !== b.order[i]) return a.order[i] - b.order[i];
      return a.order.length - b.order.length;
    });
    return encoders;
  };

  try {
    const openOut = await run([
      "-t",
      file,
      "-q",
      "--timeout",
      "600",
      "-c",
      "status",
    ]);
    const sm = /Session\s+(\d+)\s+created/.exec(openOut);
    if (!sm) throw Error("OPEN_NO_SESSION");
    sid = sm[1];

    let device = "Apple GPU";
    let summaryText = "";
    for (const line of openOut.split(/\r?\n/)) {
      if (line.startsWith("Device:")) device = label(line.slice(7));
      if (line.startsWith("Summary:")) summaryText = label(line.slice(8));
    }
    const counts = parseSummaryCounts(summaryText);
    const warnings = [];

    // 1) Static rendering pipeline tree (works immediately without profiler).
    stage = "PASSES";
    const staticEncoders = await walkCommandTree(192);

    // 2) Optional GPU profiling counters (load embedded first, else live run).
    stage = "PROFILE";
    let hasProfile = false;
    let profileMode = "none";
    let frameSec = null;
    let commandCount = counts.draws + counts.dispatches;
    const perfByIndex = [];
    const perfByName = new Map();

    try {
      const loadOut = await tcall(["profile load"], 90_000);
      if (/collected|loaded/i.test(loadOut)) {
        hasProfile = true;
        profileMode = "loaded";
      }
    } catch {
      /* no embedded profiling session — try live profile run */
    }
    if (!hasProfile) {
      if (workflow === "visual") {
        // Visual bug investigations prioritize static render state, attachments,
        // and bindings instead of blocking ~50s on live hardware counter replay.
        warnings.push("PROFILE_SKIPPED_VISUAL_WORKFLOW");
      } else {
        try {
          const runOut = await tcall(["profile run"], 300_000);
          if (/collected|loaded/i.test(runOut)) {
            hasProfile = true;
            profileMode = "run";
          } else {
            warnings.push("GPU_DURATION_UNAVAILABLE");
          }
        } catch {
          warnings.push("GPU_DURATION_UNAVAILABLE");
        }
      }
    }

    if (hasProfile) {
      try {
        const tlInfo = await tcall(["go /", "go performance/timeline", "info"]);
        const gm = /GPU time\s+([\d.]+)\s*ms/i.exec(tlInfo);
        if (gm) frameSec = Number(gm[1]) / 1000;
        const cm = /Commands\s+(\d+)/i.exec(tlInfo);
        if (cm) commandCount = Number(cm[1]);

        const perfEncs = (await jcall("performance/encoders")) ?? [];
        const tlEncs = (await jcall("performance/timeline/encoders")) ?? [];
        const spans = new Map();
        for (const t of tlEncs) {
          spans.set(t.name, {
            begin: parseSeconds(raw(t, 1)),
            end: parseSeconds(raw(t, 2)),
            span: parseSeconds(raw(t, 3)),
          });
        }
        const orderedNames = tlEncs.length
          ? tlEncs.map((t) => t.name)
          : perfEncs.map((e) => e.name);
        const rawMap = new Map();
        for (const e of perfEncs) {
          const vs = parseSeconds(raw(e, 2));
          const fs = parseSeconds(raw(e, 3));
          const cs = parseSeconds(raw(e, 4));
          const sp = spans.get(e.name);
          rawMap.set(e.name, {
            perfEncoder: e.name,
            name: label(raw(e, 0)) || e.name,
            vs,
            fs,
            cs,
            stage: vs + fs + cs,
            span: sp?.span ?? 0,
          });
        }
        for (const name of orderedNames) {
          const row = rawMap.get(name);
          if (row) {
            perfByIndex.push(row);
            perfByName.set(name, row);
          }
        }
      } catch {
        warnings.push("GPU_DURATION_UNAVAILABLE");
        hasProfile = false;
      }
    }

    // Build unified ordered pass list: prefer static command tree (complete
    // rendering pipeline with debug paths & draw counts), or fall back to
    // performance timeline when static walk returned no encoders.
    const unified = [];
    if (staticEncoders.length > 0) {
      let nextEid = 1;
      for (let i = 0; i < staticEncoders.length; i++) {
        const se = staticEncoders[i];
        const pe = perfByIndex[i];
        const work = Math.max(1, se.draws + se.dispatches + se.blits);
        const begin = nextEid;
        const end = nextEid + work - 1;
        nextEid = end + 1;
        unified.push({
          eid: begin,
          begin,
          end,
          name: se.name,
          kind: se.kind,
          debugPath: se.debugPath,
          perfEncoder: pe?.perfEncoder ?? null,
          draws: se.draws,
          dispatches: se.dispatches,
          vs: pe?.vs ?? 0,
          fs: pe?.fs ?? 0,
          cs: pe?.cs ?? 0,
          stage: pe?.stage ?? 0,
          span: pe?.span ?? 0,
        });
      }
    } else {
      for (let i = 0; i < perfByIndex.length; i++) {
        const pe = perfByIndex[i];
        const kind = pe.perfEncoder.startsWith("re")
          ? "Render"
          : pe.perfEncoder.startsWith("ce")
            ? "Compute"
            : "Blit";
        unified.push({
          eid: i + 1,
          begin: i + 1,
          end: i + 1,
          name: pe.name,
          kind,
          debugPath: null,
          perfEncoder: pe.perfEncoder,
          draws: kind === "Render" ? 1 : 0,
          dispatches: kind === "Compute" ? 1 : 0,
          vs: pe.vs,
          fs: pe.fs,
          cs: pe.cs,
          stage: pe.stage,
          span: pe.span,
        });
      }
    }

    const passes = unified.slice(0, 128).map((u) => ({
      name: u.name,
      begin: u.begin,
      end: u.end,
      draws: u.draws,
      dispatches: u.dispatches,
    }));

    const drawsList = unified
      .filter((u) => u.draws > 0 || u.dispatches > 0)
      .slice(0, 64)
      .map((u) => ({
        eid: u.eid,
        type: u.kind === "Compute" ? "Dispatch" : "Draw",
        pass: u.name,
      }));

    const frame = {
      adapter: "gpudebug",
      api: "Metal",
      device,
      events: commandCount || unified.length,
      drawCalls: `${counts.draws} draws, ${counts.dispatches} dispatches`,
      passCount: unified.length,
      passes,
      draws: drawsList,
      warnings,
    };
    if (frameSec !== null)
      frame.frameTimeMs = Math.round(frameSec * 1e6) / 1000;

    // 3) First draw pipeline snapshot (matches renderdoc.mjs frame.pipeline)
    const firstRender = unified.find((u) => u.debugPath && u.draws > 0);
    if (!detail && firstRender) {
      try {
        const encKids = (await jcall(firstRender.debugPath)) ?? [];
        const firstDraw = encKids.find((k) => k.name.startsWith("draw"));
        if (firstDraw) {
          const pInfo = parsePipelineInfo(
            await tcall([
              "go /",
              `go ${firstRender.debugPath}/${firstDraw.name}`,
              "info pipeline",
            ]),
          );
          frame.pipeline = {
            eid: firstRender.eid,
            topology: "Triangle",
            graphics: pInfo.label || pInfo.name || firstRender.name,
            compute: null,
          };
        }
      } catch {
        warnings.push("PIPELINE_UNAVAILABLE");
      }
    }

    // 4) Profiler duration ranking & frame-level counters (objective metrics,
    //    leaving root-cause diagnosis to the model + api-metal skill).
    if (hasProfile && perfByIndex.length > 0) {
      const perfRanked = [...perfByIndex]
        .map((pe, idx) => ({
          ...pe,
          eid: unified[idx]?.eid ?? idx + 1,
          type: pe.perfEncoder.startsWith("ce")
            ? "Dispatch"
            : pe.perfEncoder.startsWith("re")
              ? "Draw"
              : "Blit",
        }))
        .sort((a, b) => b.stage - a.stage || b.span - a.span);

      frame.duration = {
        source: `gpudebug profile (${profileMode})`,
        unit: "Seconds",
        samples: perfByIndex.length,
        top: perfRanked.slice(0, 10).map((r) => ({
          eid: r.eid,
          value: r.stage > 0 ? r.stage : r.span,
          type: r.type,
          name: `${r.perfEncoder} ${r.name}`,
        })),
      };

      const invocations = [];
      if (frameSec !== null)
        invocations.push({
          counter: "GPU Frame Time",
          value: Math.round(frameSec * 1e6) / 1000,
          unit: "ms",
        });

      // Check hard signals on top 4 profiled encoders
      for (const r of perfRanked.slice(0, 4)) {
        try {
          const lim = await readCounters(r.perfEncoder, "performance_limiters");
          const pr = parseNum(lim.partial_render_count) ?? 0;
          const spill =
            (parseNum(lim.register_l1_read_accesses) ?? 0) > 0 ||
            (parseNum(lim.register_l1_write_accesses) ?? 0) > 0;
          if (pr > 0)
            warnings.push(
              `PARTIAL_RENDER_${r.perfEncoder.toUpperCase()}_${pr}`,
            );
          if (spill)
            warnings.push(`REGISTER_SPILL_${r.perfEncoder.toUpperCase()}`);
        } catch {
          /* optional per encoder */
        }
      }

      try {
        for (const group of ["occupancy", "last_level_cache", "bandwidth"]) {
          const nodes =
            (await jcall(`performance/timeline/counters/${group}`)) ?? [];
          for (const c of nodes) {
            const v = raw(c, 0);
            const p = parsePct(v);
            if (p !== null)
              invocations.push({ counter: c.name, value: p, unit: "%" });
            else if (v !== undefined && v !== null)
              invocations.push({
                counter: c.name,
                value: label(v),
                unit: group === "bandwidth" ? "GB/s" : "",
              });
          }
        }
      } catch {
        warnings.push("FRAME_COUNTERS_UNAVAILABLE");
      }
      if (invocations.length) frame.invocations = invocations.slice(0, 24);
    }

    // 5) Rendering pipeline dependency graph & clean symbol signals for
    //    investigations (/gpu <file> <question> or --source correlation).
    if (!detail && timingRuns === 3) {
      const edges = [];
      const writtenBy = new Map();
      const samples = [];
      const resourceNames = [];

      try {
        const resNodes = (await jcall("resources")) ?? [];
        for (const n of resNodes) {
          const v = raw(n, 0);
          if (typeof v === "string")
            resourceNames.push(`${label(n.name)} (${label(v)})`);
        }
      } catch {
        warnings.push("RESOURCE_NAMES_UNAVAILABLE");
      }

      // Inspect up to 24 key render/compute passes in static command tree to
      // extract real attachment producers (color0..N/depth) and shader inputs.
      const keyPasses = unified
        .filter((u) => u.debugPath && (u.draws > 0 || u.dispatches > 0))
        .slice(0, 24);
      for (const u of keyPasses) {
        try {
          const encKids = (await jcall(u.debugPath)) ?? [];
          const outTexIds = [];
          for (const k of encKids) {
            if (/^(color\d+|depth|stencil)$/.test(k.name)) {
              const tRef = parseTextureRef(label(raw(k, 1)));
              if (tRef) outTexIds.push(tRef.id);
              const tLbl = label(raw(k, 0));
              if (tLbl && resourceNames.length < 16) resourceNames.push(tLbl);
            }
          }
          const repCmd = encKids.find((k) => /^(draw|disp)\d+$/.test(k.name));
          if (repCmd) {
            const cmdPath = `${u.debugPath}/${repCmd.name}`;
            const stageDir = u.kind === "Compute" ? "compute" : "fragment";
            const stKids = (await jcall(`${cmdPath}/${stageDir}`)) ?? [];
            const consumedByProducer = new Map();
            const bindingNames = [];
            for (const b of stKids) {
              const bLbl = label(raw(b, 0));
              const bSumm = label(raw(b, 1));
              if (bLbl) bindingNames.push(bLbl);
              const tRef = parseTextureRef(bSumm);
              if (tRef && writtenBy.has(tRef.id)) {
                const prod = writtenBy.get(tRef.id);
                if (prod !== u.name) {
                  let list = consumedByProducer.get(prod);
                  if (!list) {
                    list = [];
                    consumedByProducer.set(prod, list);
                  }
                  if (!list.includes(tRef.id) && list.length < 12)
                    list.push(tRef.id);
                }
              }
            }
            for (const [from, resources] of consumedByProducer) {
              if (edges.length < 48)
                edges.push({ from, to: u.name, resources });
            }
            if (samples.length < 4) {
              const pInfo = parsePipelineInfo(
                await tcall(["go /", `go ${cmdPath}`, "info pipeline"]),
              );
              const entryIds = extractIdentifiers(
                pInfo.computeEntry,
                pInfo.fragmentEntry,
                pInfo.vertexEntry,
                pInfo.label,
              );
              const cleanBindings = extractIdentifiers(...bindingNames).slice(
                0,
                16,
              );
              samples.push({
                eid: u.eid,
                stage: u.kind === "Compute" ? "cs" : "ps",
                entry: entryIds[0] ?? pInfo.label ?? u.name,
                bindings: cleanBindings,
              });
            }
          }
          for (const tid of outTexIds) writtenBy.set(tid, u.name);
        } catch {
          /* continue collecting remaining passes */
        }
      }

      frame.signals = {
        edges,
        resources: [...new Set(resourceNames)].slice(0, 16),
        usage: [],
        samples,
      };
    }

    // 6) Single EID drill-down (/gpu-event or capture_investigate), aligned
    //    with RenderDoc's event.mjs optional checks and descriptor whitelist.
    if (detail) {
      stage = "EVENT";
      const target =
        unified.find((u) => detail.eid >= u.begin && detail.eid <= u.end) ??
        unified.find((u) => u.eid === detail.eid);
      if (!target) throw Error("GPUDEBUG_UNKNOWN_EVENT");

      frame.event = {
        eid: detail.eid,
        name: target.name,
        type:
          target.kind === "Compute"
            ? "Dispatch"
            : target.kind === "Render"
              ? "Draw"
              : "Blit",
      };

      if (detail.investigate && target.kind === "Blit") {
        delete frame.pipeline;
        frame.warnings.push("NO_SHADER_STAGE");
        return frame;
      }

      const optional = async (name, fn) => {
        try {
          await fn();
        } catch {
          frame.warnings.push(name + "_UNAVAILABLE");
        }
      };

      // Resolve exact debug-tree path (from static walk, or via :d cross-tree link)
      let encDebugPath = target.debugPath;
      let cmdDebugPath = null;
      const offset = Math.max(0, detail.eid - target.begin);

      if (encDebugPath) {
        const encKids = (await jcall(encDebugPath)) ?? [];
        const cmdNodes = encKids.filter((k) => /^(draw|disp)\d+$/.test(k.name));
        const chosenCmd = cmdNodes[offset] ?? cmdNodes[0];
        if (chosenCmd) cmdDebugPath = `${encDebugPath}/${chosenCmd.name}`;

        // Collect pass attachments (color0..N / depth / stencil) -> frame.targets
        // Enrich primary color0 and depth with loadAction / storeAction / usage for TBDR visual debugging.
        const targets = [];
        for (const k of encKids) {
          if (!/^(color\d+|depth|stencil)$/.test(k.name)) continue;
          const tRef = parseTextureRef(label(raw(k, 1)));
          if (!tRef) continue;
          const targetEntry = {
            id: tRef.id,
            slot: k.name,
            name: label(raw(k, 0)),
            dimensions: tRef.dimensions,
            format: tRef.format,
          };
          if (k.name === "color0" || k.name === "depth") {
            try {
              const aInfo = parseAttachmentInfo(
                await tcall(["go /", `go ${encDebugPath}`, `info ${k.name}`]),
              );
              if (aInfo.loadAction) targetEntry.loadAction = aInfo.loadAction;
              if (aInfo.storeAction)
                targetEntry.storeAction = aInfo.storeAction;
              if (aInfo.usage) targetEntry.usage = aInfo.usage;
              if (aInfo.storageMode)
                targetEntry.storageMode = aInfo.storageMode;
            } catch {
              /* optional attachment detail */
            }
          }
          targets.push(targetEntry);
        }
        if (targets.length) frame.targets = targets.slice(0, 9);
      } else if (hasProfile && target.perfEncoder) {
        const pCmds =
          (await jcall(
            `performance/encoders/${target.perfEncoder}/commands`,
          )) ?? [];
        const topCmd = pCmds[0];
        if (topCmd) {
          const info = await tcall([
            "go /",
            `go performance/encoders/${target.perfEncoder}/commands/${topCmd.name}`,
            "info",
          ]);
          const dm = /:d\s+(\/\S+)/.exec(info);
          if (dm) cmdDebugPath = dm[1].replace(/^\//, "");
        }
      }

      if (cmdDebugPath) {
        await optional("PIPELINE", async () => {
          const pInfo = parsePipelineInfo(
            await tcall(["go /", `go ${cmdDebugPath}`, "info pipeline"]),
          );
          let drawState = {};
          if (target.kind === "Render") {
            try {
              drawState = parseDrawStateInfo(
                await tcall(["go /", `go ${cmdDebugPath}`, "info"]),
              );
            } catch {
              /* optional draw state */
            }
          }
          frame.pipeline = {
            eid: detail.eid,
            topology: target.kind === "Compute" ? "Compute" : "Triangle",
            graphics:
              target.kind === "Render" ? pInfo.label || pInfo.name : "—",
            compute:
              target.kind === "Compute" ? pInfo.label || pInfo.name : null,
            ...(pInfo.color0 ? { color0: pInfo.color0 } : {}),
            ...(pInfo.blend ? { blend: pInfo.blend } : {}),
            ...drawState,
          };
          const stageKey =
            detail.stage ?? (target.kind === "Compute" ? "cs" : "ps");
          frame.shader = {
            stage: stageKey,
            shader: pInfo.name || pInfo.label,
            entry:
              stageKey === "cs"
                ? pInfo.computeEntry || pInfo.label
                : stageKey === "vs"
                  ? pInfo.vertexEntry || pInfo.label
                  : pInfo.fragmentEntry || pInfo.label,
            inputs: [],
            outputs: (frame.targets ?? []).map((t, i) => ({
              name: `${t.slot} ${t.name}`.trim(),
              index: i,
            })),
            cbuffers: [],
          };
        });

        const allowedTextures = new Set((frame.targets ?? []).map((t) => t.id));
        await optional("BINDINGS", async () => {
          const stages =
            target.kind === "Compute" ? ["compute"] : ["fragment", "vertex"];
          const rows = [];
          const descriptors = [];
          for (const st of stages) {
            const nodes = (await jcall(`${cmdDebugPath}/${st}`)) ?? [];
            const stCode =
              st === "compute" ? "cs" : st === "vertex" ? "vs" : "ps";
            for (const n of nodes) {
              const nLbl = label(raw(n, 0));
              const nSumm = label(raw(n, 1));
              const idxM = /\[(\d+)\]/.exec(n.name);
              rows.push({
                stage: stCode,
                kind: n.name.replace(/\[\d+\]$/, ""),
                set: 0,
                slot: idxM ? Number(idxM[1]) : rows.length,
                name: `${n.name} ${nLbl} ${nSumm}`.trim(),
              });
              const tRef = parseTextureRef(nSumm);
              if (tRef) {
                allowedTextures.add(tRef.id);
                if (descriptors.length < 64)
                  descriptors.push({
                    stage: stCode,
                    type: "texture",
                    binding: n.name,
                    resource: tRef.id,
                    format: tRef.format,
                  });
              }
            }
          }
          frame.bindings = { total: rows.length, rows: rows.slice(0, 128) };
          if (descriptors.length) frame.descriptors = descriptors;
        });

        // Whitelisted local texture export (aligns with event.mjs + using-gpudebug replayer check)
        const wantExport =
          root &&
          (detail.rt ||
            detail.investigate ||
            (Number.isSafeInteger(detail.texture) && detail.texture > 0));
        if (wantExport) {
          const requestedTex =
            Number.isSafeInteger(detail.texture) && detail.texture > 0
              ? detail.texture
              : 0;
          let replayerFailed = false;
          try {
            const stOut = await tcall(["status"], 15_000);
            if (/Replayer:\s*(failed|error|unavailable)/i.test(stOut))
              replayerFailed = true;
          } catch {
            /* proceed to fetch attempt */
          }
          if (replayerFailed) {
            frame.warnings.push("REPLAYER_UNAVAILABLE");
          } else if (requestedTex > 0 && !allowedTextures.has(requestedTex)) {
            frame.warnings.push("TEXTURE_NOT_BOUND_AT_EVENT");
          } else {
            const baseDir = join(root, "exports");
            await mkdir(baseDir, { recursive: true, mode: 0o700 });
            const dir = await mkdtemp(join(baseDir, `${id}-`));
            const candidates =
              requestedTex > 0
                ? [
                    {
                      node: `@tex${requestedTex}`,
                      kind: "texture",
                      id: requestedTex,
                    },
                  ]
                : [
                    {
                      node: "color0",
                      kind: "rt",
                      id: frame.targets?.[0]?.id ?? 0,
                    },
                    { node: "depth", kind: "depth", id: 0 },
                  ];
            const artifacts = [];
            for (const cand of candidates) {
              const outFile = join(
                dir,
                `e${detail.eid}_${cand.kind}_${cand.id}.png`,
              );
              try {
                const cmds =
                  requestedTex > 0
                    ? ["go /", `fetch ${cand.node} --out ${outFile}`]
                    : [
                        "go /",
                        `go ${cmdDebugPath}`,
                        `fetch ${cand.node} --out ${outFile}`,
                      ];
                await tcall(cmds, 60_000);
                const st = await stat(outFile);
                if (st.isFile() && st.size > 0 && st.size <= MAX_EXPORT_BYTES) {
                  artifacts.push({
                    kind: cand.kind,
                    id: cand.id,
                    size: st.size,
                    path: outFile,
                  });
                  break;
                }
              } catch {
                /* fall through to next attachment candidate */
              }
            }
            if (artifacts.length) frame.artifacts = artifacts;
            else frame.warnings.push("EXPORT_UNAVAILABLE");
          }
        }
      }

      if (hasProfile && target.perfEncoder) {
        await optional("INVOCATIONS", async () => {
          const detailed = [];
          const groups = [
            "performance_limiters",
            "memory",
            ...(target.kind === "Compute"
              ? ["compute_kernel", "ray_tracing"]
              : ["fragment_shader", "pre-fragment_stage"]),
          ];
          for (const g of groups) {
            const map = await readCounters(target.perfEncoder, g);
            for (const [k, v] of Object.entries(map)) {
              if (detailed.length >= 24) break;
              if (v === 0 || v === "0" || v === "0.00%" || v === "0.00")
                continue;
              detailed.push({
                counter: `${g}.${k}`,
                value: label(v),
                unit: "",
              });
            }
            if (detailed.length >= 24) break;
          }
          if (detailed.length) frame.invocations = detailed;
        });
      }
    }

    return frame;
  } catch (e) {
    if (
      e.message === "GPUDEBUG_NOT_CONFIGURED" ||
      e.message === "GPUDEBUG_UNKNOWN_EVENT"
    )
      throw e;
    throw Error("GPUDEBUG_" + stage + "_FAILED");
  } finally {
    if (sid !== null) {
      try {
        await run(["--terminate", String(sid)], undefined, 15_000);
      } catch {
        /* best-effort session cleanup */
      }
    }
  }
}
