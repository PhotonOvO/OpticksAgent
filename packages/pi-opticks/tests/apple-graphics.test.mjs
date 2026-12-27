import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { report, source } from "../graphics/index.mjs";
import { diagnostic } from "../graphics/diagnostic.mjs";
import { approvePreset, compare, grab } from "../graphics/capture.mjs";
import { assess, guides } from "../graphics/context.mjs";
import { replay as replayMetal } from "../graphics/metal.mjs";
import {
  parseRows,
  parseToc,
  replay as replayXctrace,
} from "../graphics/xctrace.mjs";
import { replay as replayMetalPerfTrace } from "../graphics/metalperftrace.mjs";

const jout = (children) =>
  JSON.stringify({ children: children.slice(0, 1) }) +
  "\n" +
  JSON.stringify({ children }) +
  "\n";

test("source validates .gputrace/.trace bundles and .atrc files and rejects symlinks or empty bundles", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opticks-apple-src-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const gpuBundle = join(dir, "Frame.gputrace");
  mkdirSync(gpuBundle);
  writeFileSync(join(gpuBundle, "metadata"), "meta");
  writeFileSync(join(gpuBundle, "store0"), "0123456789");

  const srcGpu = await source(gpuBundle + "/");
  assert.equal(srcGpu.size, 14);

  const traceBundle = join(dir, "Sys.trace");
  mkdirSync(join(traceBundle, "corespace"), { recursive: true });
  writeFileSync(join(traceBundle, "corespace", "data"), "abcdef");
  const srcTrace = await source(traceBundle);
  assert.equal(srcTrace.size, 6);

  const atrcFile = join(dir, "Power.atrc");
  writeFileSync(atrcFile, "binary-atrc-payload");
  const srcAtrc = await source(atrcFile);
  assert.equal(srcAtrc.size, 19);

  // Empty bundle rejected
  const empty = join(dir, "Empty.gputrace");
  mkdirSync(empty);
  await assert.rejects(source(empty), /BAD_CAPTURE/);

  // Symlink inside bundle rejected
  const linked = join(dir, "Sym.trace");
  mkdirSync(linked);
  symlinkSync(atrcFile, join(linked, "link"));
  await assert.rejects(source(linked), /BAD_CAPTURE/);
});

test("metal.mjs walks static Metal rendering pipeline (passes, attachments, dependency edges, bindings) with optional profiler and whitelist export", async () => {
  const calls = [];
  const fakeRun = async (args) => {
    calls.push(args);
    const joined = args.join(" ");
    if (args.includes("-t"))
      return [
        "Session 77 created.",
        "Device:    Apple M3 Ultra",
        "Summary:   2 command buffers, 2 encoders, 12 draw calls, 4 dispatches",
      ].join("\n");
    if (args.includes("--terminate")) return "Session 77 terminated.\n";
    if (joined.includes("go commands/cb0/grp0/re0/draw0/fragment"))
      return jout([
        {
          name: "buf[0]",
          values: [{ value: '"UnityPerDraw"' }, { value: '"@buf4 256 bytes"' }],
        },
      ]);
    if (
      joined.includes("go commands/cb0/grp0/re0/draw0") &&
      joined.includes("info pipeline")
    )
      return "label:  HE/PBRStandard\nname:   rps6\nvertex:    vertPbrMain (lib1)\nfragment:  fragPbrMain (lib2)\n";
    if (joined.includes("go commands/cb0/grp0/re0"))
      return jout([
        {
          name: "color0",
          values: [
            { value: '"_CameraOpaqueTexture"' },
            { value: '"@tex12 1920x1080 RGBA16Float"' },
          ],
        },
        {
          name: "depth",
          values: [
            { value: '"_CameraDepthTexture"' },
            { value: '"@tex13 1920x1080 Depth32Float"' },
          ],
        },
        {
          name: "draw0",
          values: [{ value: '"fragPbrMain"' }, { value: '"100 triangles"' }],
        },
      ]);
    if (joined.includes("go commands/cb0/grp0"))
      return jout([
        {
          name: "re0",
          values: [
            { value: '"MTLRenderCommandEncoder 1"' },
            { value: '"12 draws"' },
          ],
        },
      ]);
    if (joined.includes("go commands/cb0"))
      return jout([
        {
          name: "grp0",
          values: [
            { value: '"RenderLoop.DrawSRPBatcher"' },
            { value: '"12 draws"' },
          ],
        },
        { name: "grp1", values: [{ value: '"EmptyGroup"' }, { value: '""' }] },
      ]);
    if (joined.includes("go commands/cb1/ce0/disp0/compute"))
      return jout([
        {
          name: "tex[0]",
          values: [
            { value: '"_CameraOpaqueTexture"' },
            { value: '"@tex12 1920x1080 RGBA16Float"' },
          ],
        },
      ]);
    if (
      joined.includes("go commands/cb1/ce0/disp0") &&
      joined.includes("info pipeline")
    )
      return "label:  RayQueryInline.CSMain\nname:   cps8\ncompute:  RayQueryTraceMain (lib8)\n";
    if (joined.includes("go commands/cb1/ce0"))
      return jout([
        {
          name: "disp0",
          values: [{ value: '"RayQueryTraceMain"' }, { value: '"dispatch"' }],
        },
      ]);
    if (joined.includes("go commands/cb1"))
      return jout([
        {
          name: "ce0",
          values: [
            { value: '"[C] RT query: trace"' },
            { value: '"4 dispatches"' },
          ],
        },
      ]);
    if (joined.includes("go commands "))
      return jout([
        {
          name: "cb0",
          values: [{ value: '"1 encoder"' }, { value: '"Main"' }],
        },
        { name: "cb1", values: [{ value: '"1 encoder"' }, { value: '"RT"' }] },
      ]);
    if (joined.includes("profile load"))
      throw Error("error: no profiling sessions in trace");
    if (joined.includes("profile run"))
      return "Profile data collected. (1.2s)\n";
    if (joined.includes("go resources"))
      return jout([{ name: "textures", values: [{ value: "50 objects" }] }]);
    if (joined.includes("go performance/timeline") && joined.includes("info"))
      return "GPU time        8.5000 ms\nEncoders        2\nCommands        16\n";
    if (joined.includes("go performance/encoders "))
      return jout([
        {
          name: "re0",
          values: [
            { value: '"RenderLoop.DrawSRPBatcher"' },
            { value: 60.0 },
            { value: "0.2000 ms" },
            { value: "1.8000 ms" },
            null,
          ],
        },
        {
          name: "ce0",
          values: [
            { value: '"[C] RT query: trace"' },
            { value: 40.0 },
            null,
            null,
            { value: "0.9000 ms" },
          ],
        },
      ]);
    if (joined.includes("go performance/timeline/encoders"))
      return jout([
        {
          name: "re0",
          values: [
            { value: '"RenderLoop.DrawSRPBatcher"' },
            { value: 0 },
            { value: 2100000 },
            { value: 2100000 },
          ],
        },
        {
          name: "ce0",
          values: [
            { value: '"[C] RT query: trace"' },
            { value: 2200000 },
            { value: 3200000 },
            { value: 1000000 },
          ],
        },
      ]);
    if (joined.includes("re0/counters/performance_limiters"))
      return jout([
        { name: "partial_render_count", values: [{ value: "0" }] },
        { name: "register_l1_read_accesses", values: [{ value: "128" }] },
      ]);
    if (joined.includes("timeline/counters/occupancy"))
      return jout([{ name: "total_occupancy", values: [{ value: "24.5%" }] }]);
    if (joined.includes("timeline/counters/last_level_cache"))
      return jout([
        { name: "last_level_cache_limiter", values: [{ value: "3.1%" }] },
      ]);
    if (joined.includes("timeline/counters/bandwidth"))
      return jout([{ name: "gpu_bandwidth", values: [{ value: "88.4" }] }]);
    return jout([]);
  };

  const frame = await replayMetal(
    "/tmp/Frame.gputrace",
    "t1",
    fakeRun,
    undefined,
    undefined,
    3,
  );
  assert.equal(frame.adapter, "gpudebug");
  assert.equal(frame.api, "Metal");
  assert.equal(frame.passCount, 2);
  // Real EID spans from static command tree (12 draws -> 1..12, 4 dispatches -> 13..16)
  assert.equal(frame.passes[0].begin, 1);
  assert.equal(frame.passes[0].end, 12);
  assert.equal(frame.passes[0].draws, 12);
  assert.equal(frame.passes[1].begin, 13);
  assert.equal(frame.passes[1].end, 16);
  assert.equal(frame.passes[1].dispatches, 4);
  // Real producer -> consumer texture dependency edge on @tex12
  assert.equal(frame.signals.edges.length, 1);
  assert.deepEqual(frame.signals.edges[0], {
    from: "RenderLoop.DrawSRPBatcher",
    to: "[C] RT query: trace",
    resources: [12],
  });
  // Clean identifiers for --source correlation
  assert.equal(frame.signals.samples[0].entry, "fragPbrMain");
  assert.ok(frame.signals.samples[0].bindings.includes("UnityPerDraw"));
  assert.equal(frame.duration.top[0].name, "re0 RenderLoop.DrawSRPBatcher");
  assert.ok(frame.warnings.includes("REGISTER_SPILL_RE0"));
  assert.ok(calls.some((c) => c.includes("--terminate") && c.includes("77")));
  assert.match(
    report({ ...frame, sha256: "a".repeat(64) }),
    /gpudebug · Metal · Apple M3 Ultra/,
  );

  // EID drill-down exposes targets, bindings, descriptors, and enforces texture whitelist
  const detail = await replayMetal(
    "/tmp/Frame.gputrace",
    "t2",
    fakeRun,
    { eid: 13, investigate: true, texture: 999 },
    "/tmp",
  );
  assert.equal(detail.event.name, "[C] RT query: trace");
  assert.equal(detail.descriptors[0].resource, 12);
  const exported = diagnostic({...detail, sha256: "a".repeat(64)}, "c".repeat(40));
  assert.ok(exported.events.find(e => e.eid === 13).bindings.includes("_CameraOpaqueTexture"));
  const pipeline = diagnostic({...frame, sha256: "a".repeat(64)}, "c".repeat(40));
  assert.deepEqual(pipeline.dependencies, [{from: 0, to: 1, resources: [12]}]);
  assert.ok(detail.warnings.includes("TEXTURE_NOT_BOUND_AT_EVENT"));

  // Works even when profiler is unavailable (pure rendering-pipeline mode)
  const staticOnly = await replayMetal(
    "/tmp/Frame.gputrace",
    "t3",
    async (args) => {
      if (args.join(" ").includes("profile run"))
        throw Error("unsupported GPU");
      return fakeRun(args);
    },
  );
  assert.equal(staticOnly.passCount, 2);
  assert.equal(staticOnly.pipeline.graphics, "HE/PBRStandard");
  assert.ok(staticOnly.warnings.includes("GPU_DURATION_UNAVAILABLE"));

  // api-metal skill selected automatically for Metal captures
  const ctx = assess(frame, "研究这帧的渲染流程", undefined);
  const g = guides(ctx, frame.api);
  assert.ok(g.ids.includes("api-metal"));
});

test("xctrace.mjs parses TOC and id/ref XML tables for .trace files and supports EID drill-down", async () => {
  const tocXml = `
    <trace-toc><run number="1">
      <info>
        <target>
          <device platform="iOS" model="iPhone 18 Pro Max" os-version="27.2"/>
          <process name="VProjectClient" pid="1144"/>
        </target>
        <summary>
          <duration>120.5</duration>
          <template-name>Metal Application</template-name>
          <intruments-recording-settings><instrument name="Metal Application"/><instrument name="Hangs"/></intruments-recording-settings>
        </summary>
      </info>
      <data>
        <table schema="SystemThermalState"/>
        <table schema="potential-hangs"/>
        <table schema="ProcessCPUUsage"/>
      </data>
    </run></trace-toc>`;

  const thermalXml = `<trace-query-result><node><schema name="SystemThermalState">
    <col><mnemonic>start</mnemonic></col><col><mnemonic>duration</mnemonic></col><col><mnemonic>thermal-state</mnemonic></col>
  </schema>
  <row><start-time id="1" fmt="0">0</start-time><duration id="2" fmt="60s">60000000000</duration><thermal-state id="3" fmt="Serious">Serious</thermal-state></row>
  </node></trace-query-result>`;

  const hangsXml = `<trace-query-result><node><schema name="potential-hangs">
    <col><mnemonic>start</mnemonic></col><col><mnemonic>duration</mnemonic></col><col><mnemonic>process</mnemonic></col>
  </schema>
  <row><start-time id="1" fmt="1s">1000000000</start-time><duration id="2" fmt="350 ms">350000000</duration><process id="3" fmt="VProjectClient (1144)"><pid id="4">1144</pid></process></row>
  <row><start-time id="5" fmt="5s">5000000000</start-time><duration ref="2"/><process ref="3"/></row>
  </node></trace-query-result>`;

  const cpuXml = `<trace-query-result><node><schema name="ProcessCPUUsage">
    <col><mnemonic>start</mnemonic></col><col><mnemonic>duration</mnemonic></col><col><mnemonic>process</mnemonic></col><col><mnemonic>cpu</mnemonic></col>
  </schema>
  <row><start-time id="1">0</start-time><duration id="2">10000000</duration><process id="3" fmt="VProjectClient">VProjectClient</process><system-cpu-percent id="4" fmt="140.0%">140.0</system-cpu-percent></row>
  </node></trace-query-result>`;

  const parsedToc = parseToc(tocXml);
  assert.equal(parsedToc.targetProcess, "VProjectClient");
  assert.equal(parsedToc.schemas.length, 3);

  const parsedHangs = parseRows(hangsXml);
  assert.equal(parsedHangs.rows.length, 2);
  assert.equal(parsedHangs.rows[1].duration.raw, "350000000");
  assert.equal(parsedHangs.rows[1].process.fmt, "VProjectClient (1144)");

  const fakeRun = async (args) => {
    const joined = args.join(" ");
    if (args.includes("--toc")) return tocXml;
    if (joined.includes("SystemThermalState")) return thermalXml;
    if (joined.includes("potential-hangs")) return hangsXml;
    if (joined.includes("ProcessCPUUsage")) return cpuXml;
    return "<trace-query-result/>";
  };

  const frame = await replayXctrace("/tmp/App.trace", "x1", fakeRun);
  assert.equal(frame.adapter, "xctrace");
  assert.equal(frame.api, "Metal / Instruments");
  assert.ok(frame.warnings.includes("THERMAL_SERIOUS_60S"));
  assert.equal(frame.duration.top[0].type, "Hang");
  assert.ok(frame.invocations.some((r) => r.counter === "CPU.VProjectClient"));

  const detail = await replayXctrace("/tmp/App.trace", "x2", fakeRun, {
    eid: 2,
  });
  assert.equal(detail.event.name, "potential-hangs");
  assert.equal(detail.bindings.rows.length, 2);
});

test("metalperftrace.mjs parses .atrc overview JSON including MetalFX, memory, CPU, and EID drill-down", async () => {
  const sampleJson = JSON.stringify([
    {
      Process: "VProjectClient",
      PID: 4612,
      States: { GameState: [{ label: "Playing" }] },
      "Resource Usage": {
        "Physical Footprint (MiB)": 1737.2,
        "Peak Physical Footprint (MiB)": 2042.9,
        "Metal Device Allocated Size (MiB)": 575.4,
        "Memory Limit Headroom (MiB)": 1638.8,
        "CPU User Time (Seconds)": 200.0,
        "CPU Sys Time (Seconds)": 50.0,
        "Total P-Core Instruction Count": 7500,
        "Total Instruction Count": 10000,
        "CPU Cycle Count": 5000,
        "Disk Reads (MiB)": 120.5,
        "Disk Writes (MiB)": 2.5,
      },
      Layers: [
        {
          "Layer ID": 1,
          Configuration: {
            Name: "UnityView",
            "Width (pixels)": 2868,
            "Height (pixels)": 1320,
            "MTL Pixel Format Name": "BGRA8Unorm",
          },
          "Total Session Stats": {
            "Total Duration (sec)": 360.0,
            "Frame-On-Glass Interval Stats": {
              "Average (ms)": 16.72,
              "Min (ms)": 16.67,
              "Max (ms)": 120.5,
              "StdDev (ms)": 3.5,
              Count: 21500,
            },
            "Presented Frame Stats": {
              FPS: 59.8,
              "Frame Count": 21500,
              "Command Buffer Count": 107500,
              "Detach Count": 21499,
              "On-GPU Walltime Stats": {
                "Average (ms)": 5.38,
                "Min (ms)": 0.2,
                "Max (ms)": 32.9,
                "StdDev (ms)": 4.9,
                Count: 21500,
              },
              "End-to-end Walltime Stats (CPU)": {
                "Average (ms)": 10.01,
                "Min (ms)": 0.1,
                Max: 90.0,
                "StdDev (ms)": 8.0,
                Count: 21500,
              },
              "Next Drawable Wait Walltime Stats": {
                "Average (ms)": 1.12,
                "Min (ms)": 0,
                Max: 12.7,
                "StdDev (ms)": 2.2,
                Count: 21500,
              },
              "MetalFX Enabled Frames": 10750,
              "Metal FX Temporal Scaling Frames": 10750,
              "Metal FX Spatial Scaling Frames": 0,
              "MetalFX Frame Interpolator Enabled Frames": 0,
              "Metal FX Scaling Ratio Stats": {
                Average: 0.444,
                Min: 0.444,
                Max: 0.444,
                StdDev: 0,
                Count: 10750,
              },
              "Shader Compiler": {
                "Total Shader Compilations": 2,
                "Total Cached Shader Compilations": 603,
                "Total Pipeline States": 478,
                "Total Shader Compilation Time": 0.15,
              },
            },
            "Skipped Frame Stats": { "Frame Count": 3 },
          },
        },
      ],
    },
  ]);

  const fakeRun = async () => sampleJson;
  const frame = await replayMetalPerfTrace("/tmp/Power.atrc", "a1", fakeRun);
  assert.equal(frame.adapter, "metalperftrace");
  assert.equal(frame.api, "Metal / PerfTrace");
  assert.equal(frame.passCount, 1);
  assert.ok(frame.warnings.includes("SKIPPED_FRAMES_3"));
  assert.ok(frame.warnings.includes("MAX_FRAME_SPIKE_120.5MS"));
  assert.ok(frame.warnings.includes("SHADER_COMPILATIONS_2"));
  assert.ok(frame.invocations.some((r) => r.counter.endsWith(".MetalFX")));
  assert.ok(
    frame.invocations.some((r) => r.counter === "VProjectClient.Memory"),
  );

  const detail = await replayMetalPerfTrace("/tmp/Power.atrc", "a2", fakeRun, {
    eid: 1,
  });
  assert.equal(detail.event.eid, 1);
  assert.ok(detail.bindings.rows.some((r) => r.name.includes("FPS=59.8")));

  // /gpu-diff works between two .atrc frames
  const diff = compare(
    { ...frame, sha256: "1".repeat(64) },
    { ...frame, sha256: "2".repeat(64) },
  );
  assert.match(diff, /Metal \/ PerfTrace/);
});

test("metal.mjs skips slow profile run for visual workflow, extracts TBDR attachment/draw state, and reports REPLAYER_UNAVAILABLE", async () => {
  let ranProfileRun = false;
  const fakeRun = async (args) => {
    const joined = args.join(" ");
    if (args.includes("-t"))
      return "Session 88 created.\nDevice: Apple M3 Ultra\nSummary: 1 command buffer, 1 encoder, 2 draw calls, 0 dispatches\n";
    if (args.includes("--terminate")) return "";
    if (joined.includes("profile load")) throw Error("no embedded profile");
    if (joined.includes("profile run")) {
      ranProfileRun = true;
      return "Profile data collected.";
    }
    if (joined.includes("status"))
      return "Replayer:  failed (incompatible architecture)\n";
    if (
      joined.includes("go commands/cb0/re0/draw0") &&
      joined.includes("info pipeline")
    )
      return "label: TransparentPass\nname: rps1\nfragment: fragMain\n  color0: RGBA16Float [RGBA]\n  RGB: src*SourceAlpha + dst*OneMinusSourceAlpha\n";
    if (
      joined.includes("go commands/cb0/re0/draw0") &&
      joined.includes("-c info")
    )
      return "viewport: 0,0 1920x1080\ncullMode: Back\nfrontFacingWinding: CounterClockwise\ndepthCompareFunction: GreaterEqual\ndepthWriteEnabled: true\n";
    if (
      joined.includes("go commands/cb0/re0") &&
      joined.includes("info color0")
    )
      return "loadAction: DontCare\nstoreAction: DontCare\npixelFormat: RGBA16Float\nusage: RenderTarget, ShaderRead\n";
    if (joined.includes("go commands/cb0/re0"))
      return jout([
        {
          name: "color0",
          values: [
            { value: '"MainRT"' },
            { value: '"@tex7 1920x1080 RGBA16Float"' },
          ],
        },
        {
          name: "draw0",
          values: [{ value: '"fragMain"' }, { value: '"2 triangles"' }],
        },
      ]);
    if (joined.includes("go commands/cb0"))
      return jout([
        {
          name: "re0",
          values: [{ value: '"Transparent"' }, { value: '"2 draws"' }],
        },
      ]);
    if (joined.includes("go commands "))
      return jout([
        {
          name: "cb0",
          values: [{ value: '"1 encoder"' }, { value: '"Main"' }],
        },
      ]);
    return jout([]);
  };

  const frame = await replayMetal(
    "/tmp/V.gputrace",
    "v1",
    fakeRun,
    undefined,
    undefined,
    3,
    "visual",
  );
  assert.equal(ranProfileRun, false);
  assert.ok(frame.warnings.includes("PROFILE_SKIPPED_VISUAL_WORKFLOW"));

  const detail = await replayMetal(
    "/tmp/V.gputrace",
    "v2",
    fakeRun,
    { eid: 1, investigate: true, texture: 0 },
    "/tmp",
    1,
    "visual",
  );
  assert.equal(detail.targets[0].loadAction, "DontCare");
  assert.equal(detail.targets[0].storeAction, "DontCare");
  assert.equal(detail.pipeline.cullMode, "Back");
  assert.equal(detail.pipeline.depthCompare, "GreaterEqual");
  assert.match(detail.pipeline.blend, /SourceAlpha/);
  assert.ok(detail.warnings.includes("REPLAYER_UNAVAILABLE"));
});

test("capture.mjs supports macOS gpucapture presets with approval hash and crash-safe manifest", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opticks-gpucap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const presetFile = join(dir, "presets.json");
  writeFileSync(
    presetFile,
    JSON.stringify({
      "unity-metal": {
        tool: "gpucapture",
        process: "Unity",
        frame: 1,
        validation: true,
      },
      "bad-val": {
        tool: "gpucapture",
        process: "Unity",
        frame: 1,
        validation: "yes",
      },
    }),
  );
  const prev = process.env.OPTICKS_CAPTURE_PRESETS;
  process.env.OPTICKS_CAPTURE_PRESETS = presetFile;
  t.after(() => {
    if (prev === undefined) delete process.env.OPTICKS_CAPTURE_PRESETS;
    else process.env.OPTICKS_CAPTURE_PRESETS = prev;
  });

  await assert.rejects(approvePreset("bad-val"), /BAD_PRESET/);
  const spec = await approvePreset("unity-metal");
  const outRoot = join(dir, "grabs");
  const fakeCap = async (args) => {
    if (args[0] === "list")
      return "  4321  Unity Editor (Metal)\n  9999  WindowServer\n";
    if (args[0] === "start") {
      const outIdx = args.indexOf("--output");
      const target = args[outIdx + 1];
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "metadata"), "ok");
      return "Captured.";
    }
    throw Error("unexpected");
  };

  const captured = await grab(spec, outRoot, "job1", fakeCap);
  assert.match(captured, /frame\.gputrace$/);
  // Second call reuses completed.json without re-running gpucapture
  const reused = await grab(spec, outRoot, "job1", async () => {
    throw Error("should not relaunch");
  });
  assert.equal(reused, captured);
});
