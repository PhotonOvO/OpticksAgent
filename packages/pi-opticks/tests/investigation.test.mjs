import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { openProject, modelsForHost } from "../durable.mjs";
import { offlineStream } from "./offline.mjs";
import { makeProbe } from "../graphics/investigation.mjs";
import { compose } from "../profiles.mjs";

test("one question starts replay, then Durable admits bounded EID investigation and preserves evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oa-autogpu-"));
  const models = modelsForHost();
  models.getAuth = async () => ({ source: "OAuth" });
  const contexts = [];
  models.streamSimple = (m, ctx) => {
    contexts.push(JSON.stringify(ctx.messages));
    return offlineStream(m, ctx, "capture_investigate", {
      eid: 294,
      texture: 0,
    });
  };
  const file = join(dir, "private.rdc");
  await writeFile(file, "test");
  const calls = [];
  const open = () =>
    openProject(
      join(dir, "session.sqlite"),
      models,
      undefined,
      async (input) => {
        calls.push(input);
        if (!input.detail)
          return {
            api: "Vulkan",
            events: 1,
            passes: [],
            sha256: "fixture",
            draws: [{ eid: 294 }],
            warnings: [],
          };
        return {
          event: { eid: input.detail.eid, name: "draw" },
          sha256: "fixture",
          artifacts: [{ path: "private.png" }],
          textureStats: { id: 224 },
          shader: { entry: "main" },
          warnings: [],
        };
      },
    );
  let project = await open();
  const req = {
    op: "submit",
    id: crypto.randomUUID(),
    investigate: file,
    profile: "graphics",
    check: false,
    delay: 0,
    prompt: "find slow draws",
  };
  const read = () => project.query({ op: "report", id: req.id });
  try {
    for (const bad of [
      { profile: "general" },
      { model: "flash" },
      { check: true },
      { file },
      { preset: "demo" },
      { capture: "aaa" },
    ])
      await assert.rejects(project.query({ ...req, ...bad }));
    await project.query(req);
    for (let n = 0; n < 160; n++) {
      const row = await read();
      assert.notEqual(row.status, "failed", row.error);
      if (row.status === "done") break;
      await wait(20);
    }
    const row = await read();
    assert.equal(row.status, "done");
    assert.equal(row.analysis.detected, "unknown");
    assert.equal(row.analysis.workflow, "performance");
    assert.ok(row.profile.skills.includes("engine-unknown"));
    assert.ok(row.profile.skills.includes("api-vulkan"));
    await assert.rejects(project.query({ ...req, source: dir }), /CONFLICT/);
    assert.equal(row.probes, 1, row.result);
    assert.match(row.result, /textureStats/);
    assert.match(row.evidence.join(" "), /private.png/);
    assert.deepEqual(row.exports,["private.png"]);
    assert.equal(calls[1].expected, "fixture");
    assert.equal(calls[1].detail.eid, 294);
    assert.doesNotMatch(
      contexts.join(" "),
      /private\.rdc|private\.png|oa-autogpu-/,
    );
    await project.close();
    project = await open();
    await project.query(req);
    assert.equal((await read()).result, row.result);
    assert.equal(calls.length, 2);
    const trace = await project.query({ op: "trace", id: req.id });
    assert.ok(
      trace.events.some(
        (e) => e.event === "probe" && e.eid === 294 && e.status === "done",
      ),
    );
  } finally {
    await project.close();
  }
  await rm(dir, { recursive: true });
});
test("no ambient replay privilege, bounded probes, no model paths, and cached repeats", async () => {
  const plan = compose(
    { name: "graphics", requested: "astra" },
    { selected: "astra" },
    true,
  );
  assert.ok(!plan.profile.tools.includes("capture_investigate"));
  const doc = { probes: [] };
  let n = 0;
  const tool = makeProbe(async (input) => {
    n++;
    return {
      sha256: "hash",
      event: { eid: input.detail.eid },
      artifacts: [{ path: "secret.png" }],
    };
  });
  const ask = async (eid) =>
    JSON.parse(
      (
        await tool.execute(
          { eid, texture: 0 },
          {
            taskId: crypto.randomUUID(),
            commit: (fn) => fn({ doc: async () => doc }),
          },
        )
      ).output[0].text,
    );
  assert.equal((await ask(1)).error, "NO_CAPTURE");
  doc.source = { expected: "hash" };
  for (const id of [1, 2, 3, 4, 1]) assert.equal((await ask(id)).event.eid, id);
  assert.equal((await ask(5)).error, "PROBE_LIMIT");
  assert.equal(n, 4);
});

test("only a resolved texture or the selected pass target may be exported", async () => {
  const { eventDetail } = await import("../graphics/event.mjs");
  const dir = await mkdtemp(join(tmpdir(), "oa-textures-"));
  const frame = () => ({ passes: [{ begin: 10, end: 21 }], warnings: [] });
  const json = async (op, ...args) =>
    ({
      events: [{ eid: 21, type: "Draw", name: "draw" }],
      bindings: [],
      counters: { rows: [] },
      descriptors: [
        {
          stage: "Pixel",
          type: "ImageSampler",
          resource_id: 8,
          binding: "albedo",
        },
        { stage: "Pixel", type: "ConstantBuffer", resource_id: 12 },
      ],
      pass: {
        begin_eid: 10,
        end_eid: 21,
        color_targets: [{ id: 99, width: 4, height: 4 }],
      },
      resource: {
        id: Number(args[0]),
        size: 64,
        type: "Texture",
        width: 4,
        height: 4,
      },
      "tex-stats": {
        id: Number(args[0]),
        eid: 21,
        min: { r: 0 },
        max: { r: 1 },
      },
    })[op];
  const exported = [];
  const call = async (op, ...args) => {
    if (op !== "texture") return;
    exported.push(args[0]);
    await writeFile(args.at(-1), Buffer.from("89504e470d0a1a0a", "hex"));
  };
  for (const texture of [0, 8, 12, 45]) {
    const f = frame();
    await eventDetail(
      { eid: 21, investigate: true, texture },
      dir,
      call,
      json,
      f,
    );
    if (texture === 0 || texture === 8)
      assert.equal(f.textureStats.id, texture || 99);
    else assert.ok(f.warnings.includes("TEXTURE_NOT_BOUND"));
  }
  assert.deepEqual(exported, ["99", "8"]);
  await rm(dir, { recursive: true });
});

test("median ranking excludes missing samples and separates noisy maxima", async () => {
  const { rankDurations } = await import("../graphics/renderdoc.mjs");
  const sample = (eid, value) => ({
    eid,
    value,
    unit: "Seconds",
    counter: "GPU Duration",
  });
  const data = rankDurations([
    [sample(1, 120), sample(2, 20), sample(3, 1000)],
    [sample(1, 2), sample(2, 21)],
    [sample(1, 1), sample(2, 19)],
  ]);
  assert.equal(data.samples, 2);
  assert.equal(data.top[0].eid, 2);
  assert.deepEqual(data.spikes, [{ eid: 1, value: 2, min: 1, max: 120 }]);
});
