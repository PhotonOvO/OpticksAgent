import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { replay } from "../graphics/renderdoc.mjs";
import { source, inspect } from "../graphics/index.mjs";
import { modelsForHost, openProject } from "../durable.mjs";
import { offlineStream } from "./offline.mjs";

test("RenderDoc scopes the session, bounds output and closes on failures", async () => {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    const data = {
      events: [{ eid: 4, type: "Copy", name: "copy" }],
      info: { API: "Vulkan", Events: 12, Capture: "PRIVATE" },
      passes: { passes: [] },
      draws: [{ eid: 4, type: "Draw" }],
      pipeline: { eid: 4, topology: "TriangleList" },
      counters: args.includes("--list")
        ? { counters: [{ name: "GPU Duration", unit: "Seconds" }] }
        : {
            rows: [
              { eid: 4, value: 1, unit: "Seconds", counter: "GPU Duration" },
              { eid: 2, value: 3, unit: "Ticks", counter: "GPU Duration" },
            ],
          },
    };
    return JSON.stringify(data[args[2]]);
  };
  const result = await replay("file with spaces.rdc", "fixture", run);
  assert.equal(result.duration.samples, 1);
  assert.equal(result.duration.top[0].type, "Copy");
  assert.equal(result.pipeline.eid, 4);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.ok(calls.every((args) => args[1] === "oa-fixture"));
  assert.equal(calls.at(-1)[2], "close");
  await assert.rejects(
    replay("bad.rdc", "fixture", async (args) => {
      calls.push(args);
      return "bad";
    }),
    /RDC_INFO_FAILED/,
  );
  assert.equal(calls.at(-1)[2], "close");
  const partial = await replay("ok.rdc", "fixture", (args) =>
    args[2] === "counters" ? Promise.reject(Error()) : run(args),
  );
  assert.deepEqual(partial.warnings, ["GPU_DURATION_UNAVAILABLE"]);
});
test("Durable only attaches a completed local snapshot to the selected graphics conversation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "opticks-gpu-"));
  const file = join(dir, "demo.rdc");
  await writeFile(file, "fixture");
  const input = await source(file);
  await writeFile(file, "changed");
  await assert.rejects(inspect(input, "fixture"), /CAPTURE_CHANGED/);
  await assert.rejects(source("../other.rdc"), /BAD_CAPTURE/);
  const models = modelsForHost();
  models.getAuth = async () => ({ source: "OAuth" });
  models.streamSimple = (m, ctx) => offlineStream(m, ctx, "capture_overview");
  let runs = 0;
  const open = () =>
    openProject(join(dir, "session.sqlite"), models, undefined, async () => {
      runs++;
      return {
        sha256: "fixturehash",
        localSource: { file: "private.rdc", size: 7, mtime: 1 },
        artifacts: [{ path: "private.png", size: 5, kind: "rt", id: "4" }],
        api: "Vulkan",
        adapter: "renderdoc",
        events: 12,
        passCount: 0,
        passes: [],
        drawCalls: "0",
        warnings: [],
      };
    });
  let project = await open();
  const get = async (id) => {
    for (let n = 0; n < 150; n++) {
      const row = await project.query({ op: "report", id });
      assert.notEqual(row.status, "failed", row.error);
      if (row.status === "done") return row;
      await wait(30);
    }
    assert.fail("Timed out");
  };
  try {
    const req = {
      op: "submit",
      prompt: "frame",
      check: false,
      id: crypto.randomUUID(),
      delay: 0,
      file,
    };
    await project.query(req);
    assert.match((await get(req.id)).result, /fixturehash/);
    await project.close();
    project = await open();
    await project.query(req);
    assert.equal(runs, 1);
    const event = {
      op: "submit",
      id: crypto.randomUUID(),
      profile: "graphics",
      capture: req.id,
      event: "294 ps",
      delay: 0,
      check: false,
      prompt: "event",
    };
    await project.query(event);
    await get(event.id);
    await project.query(event);
    assert.equal(runs, 2);
    await assert.rejects(project.query({ ...event, event: "35" }), /CONFLICT/);
    const ask = {
      op: "submit",
      id: crypto.randomUUID(),
      prompt: "inspect",
      capture: req.id.slice(0, 8),
      delay: 0,
      check: false,
    };
    await assert.rejects(project.query(ask), /NO_CAPTURE/);
    await project.query({ ...ask, profile: "graphics" });
    const answer = await get(ask.id);
    assert.equal(JSON.parse(answer.result).sha256, "fixturehash");
    assert.doesNotMatch(answer.result, /demo.rdc|private/);
    const trace = await project.query({ op: "trace", id: ask.id });
    assert.ok(
      trace.events.some(
        (e) => e.tool === "capture_overview" && e.status === "ok",
      ),
    );
  } finally {
    await project.close();
  }
  await rm(dir, { recursive: true });
});
import { parseEvent, eventDetail } from "../graphics/event.mjs";
import { compare, approvePreset, grab } from "../graphics/capture.mjs";

test("EID options never accept a file, CLI flag or ambiguous stage", () => {
  assert.deepEqual(parseEvent("294 ps rt buffer=189 texture=639 source"), {
    eid: 294,
    stage: "ps",
    rt: true,
    buffer: 189,
    texture: 639,
    source: true,
  });
  for (const invalid of [
    "0",
    "4 --help",
    "1 ps cs",
    "2 source",
    "4 buffer=../x",
    "5 rt=1",
    "1 texture=0",
    "-4",
    "4294967296",
  ])
    assert.throws(() => parseEvent(invalid), /BAD_EVENT/);
});
test("actual EID lookup rejects gaps and empty shader exports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "event-"));
  const frame = { warnings: [] };
  const json = async (op) =>
    ({
      events: [{ eid: 50, name: "Draw", type: "Draw" }],
      bindings: [],
      shader: {
        eid: 50,
        stage: "ps",
        shader: 1,
        entry: "main",
        reflection: {},
      },
      counters: {
        rows: [
          { eid: 50, counter: "PS Invocations", unit: "Absolute", value: 4 },
          { eid: 10, counter: "CS Invocations", unit: "Absolute", value: 10 },
        ],
      },
    })[op];
  const call = async (...args) => {
    if (args.includes("-o")) await writeFile(args.at(-1), "");
  };
  await assert.rejects(
    eventDetail(parseEvent("22"), dir, call, json, frame),
    /UNKNOWN_EVENT/,
  );
  await eventDetail(parseEvent("50 ps source"), dir, call, json, frame);
  assert.equal(frame.invocations.length, 1);
  assert.equal(frame.shader.entry, "main");
  assert.deepEqual(frame.artifacts, []);
  assert.deepEqual(frame.warnings, ["SOURCE_UNAVAILABLE"]);
  await rm(dir, { recursive: true });
});
test("capture preset is pinned and an interrupted launch is never repeated", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preset-"));
  const file = join(dir, "config.json");
  const old = process.env.OPTICKS_CAPTURE_PRESETS;
  process.env.OPTICKS_CAPTURE_PRESETS = file;
  t.after(async () => {
    if (old === undefined) delete process.env.OPTICKS_CAPTURE_PRESETS;
    else process.env.OPTICKS_CAPTURE_PRESETS = old;
    await rm(dir, { recursive: true });
  });
  const config = {
    demo: {
      cwd: "D:/test",
      exe: "D:/test/viewer.exe",
      frame: 1,
      args: ["scene with spaces"],
    },
  };
  await writeFile(file, JSON.stringify(config));
  const spec = await approvePreset("demo");
  await assert.rejects(approvePreset("../demo"), /BAD_PRESET/);
  let n = 0;
  const launch = async (args, cwd) => {
    n++;
    assert.equal(cwd, "D:/test");
    assert.equal(args.at(-1), "scene with spaces");
    const path = args[args.indexOf("-o") + 1];
    await writeFile(path, "fixture");
    return JSON.stringify({ success: true, local: true, path });
  };
  const f = await grab(spec, dir, "a", launch);
  assert.equal(await grab(spec, dir, "a", launch), f);
  assert.equal(n, 1);
  await assert.rejects(
    grab(spec, dir, "b", async () => {
      throw Error();
    }),
    /CAPTURE_FAILED/,
  );
  await assert.rejects(grab(spec, dir, "b", launch), /INTERRUPTED/);
  config.demo.frame = 2;
  await writeFile(file, JSON.stringify(config));
  await assert.rejects(grab(spec, dir, "c", launch), /PRESET_CHANGED/);
  assert.equal(n, 1);
});
test("frame comparisons disclose truncated coverage and reject different APIs", () => {
  const frame = {
    api: "Vulkan",
    adapter: "renderdoc",
    sha256: "hash",
    events: 10,
    passes: [],
    passCount: 1,
    drawCalls: "1",
  };
  assert.match(compare(frame, frame), /前缀/);
  assert.throws(
    () => compare(frame, { ...frame, api: "D3D12" }),
    /INCOMPATIBLE/,
  );
});
