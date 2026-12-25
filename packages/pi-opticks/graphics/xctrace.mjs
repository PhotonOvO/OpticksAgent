import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { extname, isAbsolute } from "node:path";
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
export async function invoke(args, cwd, timeout = 35_000) {
  if (process.platform !== "darwin") throw Error("XCTRACE_NOT_CONFIGURED");
  const custom = process.env.OPTICKS_XCTRACE_EXE;
  const exe = custom ?? "/usr/bin/xcrun";
  if (!isAbsolute(exe) || !/\/(xcrun|xctrace)$/i.test(exe) || !existsSync(exe))
    throw Error("XCTRACE_NOT_CONFIGURED");
  const argv = /\/xcrun$/i.test(exe) ? ["xctrace", ...args] : args;
  const { stdout } = await exec(exe, argv, {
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

const unescapeXml = (s) =>
  String(s ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

function attr(tagText, name) {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tagText);
  return m ? unescapeXml(m[1]) : "";
}

export function parseToc(xml) {
  const deviceTag = /<device\b[^>]*>/.exec(xml)?.[0] ?? "";
  const device = deviceTag
    ? [
        attr(deviceTag, "platform"),
        attr(deviceTag, "model"),
        attr(deviceTag, "os-version"),
      ]
        .filter(Boolean)
        .join(" · ")
    : "Apple Device";

  const durationM = /<duration>([\d.]+)<\/duration>/.exec(xml);
  const durationSec = durationM ? Number(durationM[1]) : null;
  const template = label(
    /<template-name>([^<]+)<\/template-name>/.exec(xml)?.[1] ?? "",
  );
  const importedFrom = label(
    /<imported-from>([^<]+)<\/imported-from>/.exec(xml)?.[1] ?? "",
  );

  const targetProcTag = /<target>[\s\S]*?<process\b[^>]*>/.exec(xml)?.[0] ?? "";
  const targetProcess = targetProcTag ? label(attr(targetProcTag, "name")) : "";

  const instruments = [];
  for (const m of xml.matchAll(/<instrument\s+name="([^"]+)"/g)) {
    const n = label(unescapeXml(m[1]));
    if (n && !instruments.includes(n)) instruments.push(n);
  }

  const schemas = [];
  const seen = new Set();
  for (const m of xml.matchAll(/<table\b[^>]*\bschema="([^"]+)"[^>]*>/g)) {
    const sc = unescapeXml(m[1]);
    if (sc && !seen.has(sc)) {
      seen.add(sc);
      schemas.push(sc);
    }
  }

  return {
    device: label(device),
    durationSec,
    template,
    importedFrom,
    targetProcess,
    instruments,
    schemas,
  };
}

// Lightweight streaming parser for Apple xctrace XML tables supporting id/ref deduplication
// and nested tags (e.g. <process><pid>...</pid></process>) without external XML dependencies.
export function parseRows(xml, maxRows = 20_000) {
  const cols = [];
  const schemaM = /<schema\b[^>]*>([\s\S]*?)<\/schema>/.exec(xml);
  if (schemaM) {
    for (const m of schemaM[1].matchAll(/<mnemonic>([^<]+)<\/mnemonic>/g))
      cols.push(unescapeXml(m[1]));
  }

  const idMap = new Map();
  const rows = [];
  let pos = 0;
  while (rows.length < maxRows) {
    const rStart = xml.indexOf("<row>", pos);
    if (rStart < 0) break;
    const rEnd = xml.indexOf("</row>", rStart + 5);
    if (rEnd < 0) break;
    const body = xml.slice(rStart + 5, rEnd);
    pos = rEnd + 6;

    const cells = [];
    let i = 0;
    while (i < body.length) {
      const lt = body.indexOf("<", i);
      if (lt < 0) break;
      const gt = body.indexOf(">", lt + 1);
      if (gt < 0) break;
      const rawTag = body.slice(lt + 1, gt);
      if (rawTag.startsWith("/")) {
        i = gt + 1;
        continue;
      }
      const selfClosing = rawTag.endsWith("/");
      const tagName = rawTag.split(/[\s/]/, 1)[0];
      const id = attr(rawTag, "id");
      const ref = attr(rawTag, "ref");
      const fmt = attr(rawTag, "fmt");

      let inner = "";
      let nextPos = gt + 1;
      if (!selfClosing) {
        // Walk nested tags of the same or different names until matching </tagName> at depth 0.
        let depth = 1;
        let scan = gt + 1;
        while (depth > 0 && scan < body.length) {
          const nlt = body.indexOf("<", scan);
          if (nlt < 0) break;
          const ngt = body.indexOf(">", nlt + 1);
          if (ngt < 0) break;
          const tok = body.slice(nlt + 1, ngt);
          if (tok.startsWith("/")) {
            depth--;
            if (depth === 0) {
              inner = body.slice(gt + 1, nlt);
              nextPos = ngt + 1;
              break;
            }
          } else if (!tok.endsWith("/")) {
            depth++;
          }
          scan = ngt + 1;
        }
      }

      let cell;
      if (ref && idMap.has(ref)) {
        cell = idMap.get(ref);
      } else {
        const plain = inner.includes("<")
          ? inner.replace(/<[^>]+>/g, " ").trim()
          : unescapeXml(inner).trim();
        cell = { tag: tagName, fmt: fmt || plain, raw: plain };
        if (id) idMap.set(id, cell);
      }
      cells.push(cell);
      i = nextPos;
    }

    const rowObj = {};
    for (let c = 0; c < cells.length; c++) {
      const key = cols[c] ?? `col${c}`;
      rowObj[key] = cells[c];
    }
    rows.push(rowObj);
  }

  return { cols, rows };
}

const numVal = (cell) => {
  if (!cell) return null;
  const n = Number(cell.raw);
  return Number.isFinite(n) ? n : null;
};

const round2 = (n) => Math.round(n * 100) / 100;
const round3 = (n) => Math.round(n * 1000) / 1000;

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

// Ordered list of high-signal schemas we automatically summarize when present in TOC.
const INTERESTING_SCHEMAS = [
  "SystemThermalState",
  "device-thermal-state-intervals",
  "SystemPowerLevel",
  "ProcessSubsystemPowerImpact",
  "metal-perf-overview-layer-duration-metric",
  "metal-perf-overview-process-metric",
  "metal-perf-overview-layer-metalfx-count-metric",
  "potential-hangs",
  "hang-risks",
  "gpu-performance-state-intervals",
  "ProcessCPUUsage",
  "SystemCPUUsage",
  "OSSignpostIntervals",
  "metal-gpu-intervals",
];

function summarizeTable(
  schema,
  rows,
  invocations,
  durationTop,
  passEntries,
  warnings,
) {
  if (!rows.length) return;

  if (
    schema === "SystemThermalState" ||
    schema === "device-thermal-state-intervals"
  ) {
    const byState = new Map();
    for (const r of rows) {
      const state = label(
        r["thermal-state"]?.fmt || r["state"]?.fmt || r.col2?.fmt || "unknown",
      );
      const durNs = numVal(r.duration) ?? 0;
      byState.set(state, (byState.get(state) ?? 0) + durNs / 1e9);
    }
    for (const [st, sec] of byState) {
      invocations.push({
        counter: `ThermalState.${st}`,
        value: round2(sec),
        unit: "s",
      });
      if (/serious|critical/i.test(st) && sec > 0)
        warnings.push(`THERMAL_${st.toUpperCase()}_${round2(sec)}S`);
    }
    passEntries.push({
      schema,
      name: `Thermal State (${[...byState.keys()].join("/")})`,
      draws: rows.length,
      dispatches: 0,
    });
    return;
  }

  if (schema === "SystemPowerLevel") {
    const vals = [];
    const bright = [];
    for (const r of rows) {
      const v = numVal(r["power-usage"] ?? r.col2);
      if (v !== null && v > 0) vals.push(v);
      const b = numVal(r["display-brightness"] ?? r.col3);
      if (b !== null) bright.push(b);
    }
    if (vals.length) {
      vals.sort((a, b) => a - b);
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      invocations.push(
        { counter: "SystemPower.avg", value: round2(avg), unit: "%/hr" },
        {
          counter: "SystemPower.p95",
          value: round2(percentile(vals, 0.95)),
          unit: "%/hr",
        },
        {
          counter: "SystemPower.max",
          value: round2(vals[vals.length - 1]),
          unit: "%/hr",
        },
      );
    }
    if (bright.length) {
      const bAvg = bright.reduce((a, b) => a + b, 0) / bright.length;
      invocations.push({
        counter: "DisplayBrightness.avg",
        value: round2(bAvg),
        unit: "%",
      });
    }
    passEntries.push({
      schema,
      name: `SystemPowerLevel (${rows.length} samples)`,
      draws: rows.length,
      dispatches: 0,
    });
    return;
  }

  if (schema === "ProcessSubsystemPowerImpact") {
    const byProc = new Map();
    for (const r of rows) {
      const proc = label(r["process-name"]?.fmt || r.process?.fmt || "unknown");
      const durSec = (numVal(r.duration) ?? 0) / 1e9;
      const cpu = Math.max(0, numVal(r["cpu-impact"]) ?? 0);
      const gpu = Math.max(0, numVal(r["gpu-impact"]) ?? 0);
      const cur = byProc.get(proc) ?? { rows: 0, dur: 0, cpuSum: 0, gpuSum: 0 };
      cur.rows++;
      cur.dur += durSec;
      cur.cpuSum += cpu;
      cur.gpuSum += gpu;
      byProc.set(proc, cur);
    }
    const ranked = [...byProc.entries()]
      .sort((a, b) => b[1].cpuSum + b[1].gpuSum - (a[1].cpuSum + a[1].gpuSum))
      .slice(0, 5);
    for (const [proc, st] of ranked) {
      invocations.push({
        counter: `PowerImpact.${proc}`,
        value: `cpu=${round2(st.cpuSum / st.rows)} gpu=${round2(st.gpuSum / st.rows)}`,
        unit: "impact",
      });
    }
    passEntries.push({
      schema,
      name: `ProcessSubsystemPowerImpact (${byProc.size} processes)`,
      draws: rows.length,
      dispatches: 0,
    });
    return;
  }

  if (schema === "metal-perf-overview-layer-duration-metric") {
    const byMetric = new Map();
    for (const r of rows) {
      const metricCell = Object.values(r).find((c) =>
        c?.tag?.includes("duration-metric-name"),
      );
      const metricName = label(metricCell?.fmt || "LayerDuration");
      const msVal = numVal(r["value-in-ms"] ?? r.col2);
      const frames = numVal(r["number-of-frames"] ?? r.col3) ?? 0;
      if (msVal === null || (msVal === 0 && frames === 0)) continue;
      let list = byMetric.get(metricName);
      if (!list) {
        list = { vals: [], frames: 0 };
        byMetric.set(metricName, list);
      }
      list.vals.push(msVal);
      list.frames += frames;
    }
    for (const [metricName, st] of byMetric) {
      st.vals.sort((a, b) => a - b);
      const avg = st.vals.reduce((a, b) => a + b, 0) / st.vals.length;
      const p95 = percentile(st.vals, 0.95);
      const max = st.vals[st.vals.length - 1];
      invocations.push({
        counter: `MetalOverview.${metricName}`,
        value: `avg=${round2(avg)} p95=${round2(p95)} max=${round2(max)}`,
        unit: "ms",
      });
      durationTop.push({
        value: avg / 1000,
        type: "MetalOverview",
        name: `${metricName} (avg ${round2(avg)}ms, p95 ${round2(p95)}ms, max ${round2(max)}ms)`,
        schema,
      });
    }
    passEntries.push({
      schema,
      name: `MetalPerfOverview LayerDuration (${byMetric.size} metrics)`,
      draws: rows.length,
      dispatches: 0,
    });
    return;
  }

  if (schema === "metal-perf-overview-process-metric") {
    const byMetric = new Map();
    for (const r of rows) {
      const nameCell = Object.values(r).find((c) =>
        c?.tag?.includes("process-metric-name"),
      );
      const mName = label(nameCell?.fmt || "ProcessMetric");
      const val = numVal(r["metric-value"] ?? r.col2);
      if (val === null) continue;
      let arr = byMetric.get(mName);
      if (!arr) {
        arr = [];
        byMetric.set(mName, arr);
      }
      arr.push(val);
    }
    for (const [mName, arr] of byMetric) {
      arr.sort((a, b) => a - b);
      const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
      const max = arr[arr.length - 1];
      invocations.push({
        counter: `ProcessMetric.${mName}`,
        value: `avg=${round2(avg)} max=${round2(max)}`,
        unit: "",
      });
    }
    passEntries.push({
      schema,
      name: `MetalPerfOverview ProcessMetric (${byMetric.size} metrics)`,
      draws: rows.length,
      dispatches: 0,
    });
    return;
  }

  if (schema === "ProcessCPUUsage" || schema === "SystemCPUUsage") {
    const byProc = new Map();
    for (const r of rows) {
      const proc = label(r.process?.fmt || "System");
      const pctCell = Object.values(r).find((c) =>
        c?.tag?.includes("cpu-percent"),
      );
      const pct = numVal(pctCell);
      if (pct === null) continue;
      let arr = byProc.get(proc);
      if (!arr) {
        arr = [];
        byProc.set(proc, arr);
      }
      arr.push(pct);
    }
    const ranked = [...byProc.entries()]
      .map(([p, arr]) => ({
        proc: p,
        avg: arr.reduce((a, b) => a + b, 0) / arr.length,
        max: Math.max(...arr),
      }))
      .sort((a, b) => b.avg - a.avg)
      .slice(0, 5);
    for (const item of ranked) {
      invocations.push({
        counter: `CPU.${item.proc}`,
        value: `avg=${round2(item.avg)} max=${round2(item.max)}`,
        unit: "%",
      });
    }
    passEntries.push({
      schema,
      name: `${schema} (${rows.length} samples)`,
      draws: rows.length,
      dispatches: 0,
    });
    return;
  }

  if (schema === "potential-hangs" || schema === "hang-risks") {
    let maxSec = 0;
    let totalSec = 0;
    for (const r of rows) {
      const d = (numVal(r.duration) ?? 0) / 1e9;
      totalSec += d;
      if (d > maxSec) maxSec = d;
    }
    invocations.push({
      counter: `${schema}.count`,
      value: rows.length,
      unit: `max=${round3(maxSec * 1000)}ms`,
    });
    if (maxSec > 0) {
      durationTop.push({
        value: maxSec,
        type: "Hang",
        name: `${schema} (${rows.length} events, max ${round2(maxSec * 1000)}ms)`,
        schema,
      });
    }
    passEntries.push({
      schema,
      name: `${schema} (${rows.length} events, total ${round3(totalSec)}s)`,
      draws: rows.length,
      dispatches: 0,
    });
    return;
  }

  if (schema === "metal-gpu-intervals") {
    const byChannel = new Map();
    for (const r of rows) {
      const ch = label(r["gpu-channel-name"]?.fmt || r.col2?.fmt || "GPU");
      const durSec = (numVal(r.duration) ?? 0) / 1e9;
      const cur = byChannel.get(ch) ?? { count: 0, total: 0, max: 0 };
      cur.count++;
      cur.total += durSec;
      if (durSec > cur.max) cur.max = durSec;
      byChannel.set(ch, cur);
    }
    for (const [ch, st] of byChannel) {
      const avgSec = st.total / Math.max(1, st.count);
      invocations.push({
        counter: `MetalGPU.${ch}`,
        value: `count=${st.count} total=${round3(st.total * 1000)}ms max=${round3(st.max * 1000)}ms`,
        unit: "",
      });
      durationTop.push({
        value: avgSec,
        type: "GPUChannel",
        name: `Metal GPU ${ch} (avg ${round3(avgSec * 1000)}ms, max ${round3(st.max * 1000)}ms, n=${st.count})`,
        schema,
      });
    }
    passEntries.push({
      schema,
      name: `metal-gpu-intervals (${rows.length} intervals)`,
      draws: rows.length,
      dispatches: 0,
    });
    return;
  }

  if (schema === "OSSignpostIntervals") {
    const byName = new Map();
    for (const r of rows) {
      const name = label(r.name?.fmt || r.category?.fmt || "signpost");
      const durSec = (numVal(r.duration) ?? 0) / 1e9;
      const cur = byName.get(name) ?? { count: 0, total: 0, max: 0 };
      cur.count++;
      cur.total += durSec;
      if (durSec > cur.max) cur.max = durSec;
      byName.set(name, cur);
    }
    const topSig = [...byName.entries()]
      .sort((a, b) => b[1].total - a[1].total)
      .slice(0, 4);
    for (const [name, st] of topSig) {
      durationTop.push({
        value: st.max,
        type: "Signpost",
        name: `Signpost ${name} (n=${st.count}, total=${round2(st.total * 1000)}ms, max=${round2(st.max * 1000)}ms)`,
        schema,
      });
    }
    passEntries.push({
      schema,
      name: `OSSignpostIntervals (${rows.length} intervals, ${byName.size} names)`,
      draws: rows.length,
      dispatches: 0,
    });
    return;
  }

  // Generic summary for other present schemas (e.g. gpu-performance-state-intervals, metalfx count)
  passEntries.push({
    schema,
    name: `${schema} (${rows.length} rows)`,
    draws: rows.length,
    dispatches: 0,
  });
}

export async function replay(
  file,
  _id,
  run = invoke,
  detail,
  _root,
  timingRuns = 1,
) {
  let stage = "TOC";
  try {
    const tocXml = await run(
      ["export", "--input", file, "--toc"],
      undefined,
      60_000,
    );
    if (!tocXml.includes("<trace-toc")) throw Error("INVALID_TOC");
    const toc = parseToc(tocXml);
    const ext = extname(file).toLowerCase();
    const hasMetal =
      toc.instruments.some((i) => /metal/i.test(i)) ||
      toc.schemas.some((s) => /metal|gpu/i.test(s));
    const api =
      ext === ".atrc"
        ? hasMetal
          ? "Metal / Apple Trace"
          : "Apple Trace"
        : hasMetal
          ? "Metal / Instruments"
          : "Instruments";

    const warnings = [];
    const available = INTERESTING_SCHEMAS.filter((s) =>
      toc.schemas.includes(s),
    );
    // Append any remaining schemas from TOC so EID table index covers the full trace.
    const allSchemas = [
      ...available,
      ...toc.schemas.filter((s) => !available.includes(s)),
    ].slice(0, 128);

    // Single EID drill-down: inspect one specific schema table from the trace.
    if (detail) {
      stage = "EVENT";
      const idx = detail.eid - 1;
      const schema = allSchemas[idx];
      if (!schema) throw Error("XCTRACE_UNKNOWN_EVENT");
      const xpath = `/trace-toc/run[@number="1"]/data/table[@schema="${schema}"]`;
      const xml = await run(
        ["export", "--input", file, "--xpath", xpath],
        undefined,
        45_000,
      );
      const { cols, rows } = parseRows(xml, 64);
      const sampleRows = rows.slice(0, 32).map((r, rIdx) => ({
        stage: "trace",
        kind: schema,
        set: 0,
        slot: rIdx,
        name: label(
          cols
            .slice(0, 6)
            .map((c) => `${c}=${r[c]?.fmt ?? ""}`)
            .join(" · "),
        ),
      }));
      return {
        adapter: "xctrace",
        api,
        device: toc.device,
        events: rows.length,
        drawCalls:
          toc.durationSec !== null
            ? `${round2(toc.durationSec)}s trace (${toc.template || ext})`
            : toc.template || ext,
        passCount: allSchemas.length,
        passes: allSchemas.map((s, i) => ({
          name: s,
          begin: i + 1,
          end: i + 1,
          draws: 0,
          dispatches: 0,
        })),
        event: { eid: detail.eid, name: schema, type: "InstrumentsTable" },
        bindings: { total: rows.length, rows: sampleRows },
        invocations: [
          { counter: "TableRowsSampled", value: rows.length, unit: "rows" },
          { counter: "Columns", value: label(cols.join(", ")), unit: "" },
        ],
        warnings,
      };
    }

    stage = "EXPORT";
    const invocations = [];
    const durationTop = [];
    const passEntries = [];
    let totalRows = 0;

    if (toc.durationSec !== null)
      invocations.push({
        counter: "TraceDuration",
        value: round2(toc.durationSec),
        unit: "s",
      });
    if (toc.targetProcess)
      invocations.push({
        counter: "TargetProcess",
        value: toc.targetProcess,
        unit: "",
      });

    for (const schema of available) {
      try {
        const xpath = `/trace-toc/run[@number="1"]/data/table[@schema="${schema}"]`;
        const xml = await run(
          ["export", "--input", file, "--xpath", xpath],
          undefined,
          schema === "metal-gpu-intervals" ? 20_000 : 30_000,
        );
        const { rows } = parseRows(xml, 20_000);
        totalRows += rows.length;
        summarizeTable(
          schema,
          rows,
          invocations,
          durationTop,
          passEntries,
          warnings,
        );
      } catch {
        warnings.push(
          `SCHEMA_${schema.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}_SKIPPED`,
        );
      }
    }

    // Build ordered passes aligned 1:1 with allSchemas EIDs (1..N) so /gpu-event <id> <EID> matches.
    const summaryBySchema = new Map(passEntries.map((p) => [p.schema, p]));
    const passes = allSchemas.map((schema, i) => {
      const hit = summaryBySchema.get(schema);
      return {
        name: hit ? hit.name : schema,
        begin: i + 1,
        end: i + 1,
        draws: hit ? hit.draws : 0,
        dispatches: 0,
      };
    });

    const schemaToEid = new Map(allSchemas.map((s, i) => [s, i + 1]));
    const top = durationTop
      .map((item) => ({
        eid: schemaToEid.get(item.schema) ?? 1,
        value: item.value,
        type: item.type,
        name: item.name,
      }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 10);

    const frame = {
      adapter: "xctrace",
      api,
      device: toc.device,
      template: toc.template || undefined,
      importedFrom: toc.importedFrom || undefined,
      instruments: toc.instruments,
      events: totalRows || allSchemas.length,
      drawCalls:
        toc.durationSec !== null
          ? `${round2(toc.durationSec)}s trace (${toc.instruments.join(", ") || toc.template || ext})`
          : toc.instruments.join(", ") || ext,
      passCount: allSchemas.length,
      passes,
      draws: passes
        .filter((p) => p.draws > 0)
        .slice(0, 64)
        .map((p) => ({ eid: p.begin, type: "Table", pass: p.name })),
      invocations: invocations.slice(0, 24),
      warnings,
    };

    if (top.length) {
      frame.duration = {
        source: `xctrace export (${ext})`,
        unit: "Seconds",
        samples: top.length,
        top,
      };
    }

    if (timingRuns === 3) {
      frame.signals = {
        edges: [],
        resources: [
          ...toc.instruments.map((n) => `instrument:${n}`),
          ...(toc.targetProcess ? [`process:${toc.targetProcess}`] : []),
        ].slice(0, 16),
        usage: [],
        samples: [],
      };
    }

    return frame;
  } catch (e) {
    if (
      e.message === "XCTRACE_NOT_CONFIGURED" ||
      e.message === "XCTRACE_UNKNOWN_EVENT"
    )
      throw e;
    throw Error("XCTRACE_" + stage + "_FAILED");
  }
}
