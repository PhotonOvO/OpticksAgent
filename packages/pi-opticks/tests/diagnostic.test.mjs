import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { diagnostic, bindDiagnostic } from "../graphics/diagnostic.mjs";
import { modelsForHost, openProject } from "../durable.mjs";
import { offlineStream } from "./offline.mjs";

const frame = {
  adapter: "renderdoc",
  api: "Vulkan",
  sha256: "d".repeat(64),
  passes: [{ name: "GBuffer", begin: 3, end: 400 }],
  draws: [{ eid: 18 }],
  localSource: { file: "PRIVATE.rdc" },
  artifacts: [{ path: "PRIVATE.png" }],
  warnings: ["PRIVATE"],
};
const revision = "e".repeat(40);

test("diagnostic links resource IDs only for unambiguous, forward pass pairs", () => {
  const pass = (name, begin) => ({ name, begin, end: begin + 1 });
  const result = diagnostic(
    {
      ...frame,
      passes: [
        pass("Depth", 1),
        pass("Light", 3),
        pass("Fog", 5),
        pass("Fog", 7),
      ],
      signals: {
        edges: [
          { from: "Depth", to: "Light", resources: [3, 3, -4, 8, "secret"] },
          { from: "Light", to: "Fog", resources: [5] },
          { from: "Light", to: "Depth", resources: [10] },
        ],
      },
    },
    revision,
  );
  assert.deepEqual(result.dependencies, [
    { from: 0, to: 1, resources: [3, 8] },
  ]);
});

test("diagnostic bounds evidence and excludes arbitrary paths, output and write authority", () => {
  const sample = {
    entry: "lightShader",
    bindings: ["../PRIVATE", "C:\\PRIVATE", "Albedo", "PRIVATE\nx"],
  };
  const json = diagnostic(
    {
      ...frame,
      passes: Array(90).fill({ name: "/PRIVATE", begin: 3, end: 9 }),
      signals: {
        samples: Array.from({ length: 60 }, (_, eid) => ({ eid, ...sample })),
      },
      approved: true,
      policy: "PRIVATE",
    },
    revision,
    [
      ...[
        "../PRIVATE",
        "/PRIVATE",
        "a/./PRIVATE",
        "D:\\PRIVATE",
        "x//PRIVATE",
      ].map((path) => ({ symbol: "lightShader", path, line: 1 })),
      { symbol: "unrelated", path: "PRIVATE", line: 1 },
      {
        symbol: "lightShader",
        path: "fx/test.hlsl",
        line: 7,
        snippet: "PRIVATE",
      },
    ],
  );
  assert.equal(json.passes.length, 32);
  assert.equal(json.events.length, 16);
  assert.deepEqual(json.events[0].bindings, ["Albedo"]);
  assert.deepEqual(json.locations, [
    { symbol: "lightShader", path: "fx/test.hlsl", line: 7 },
  ]);
  assert.doesNotMatch(JSON.stringify(json), /PRIVATE|approved|policy/);
  assert.ok(Buffer.byteLength(JSON.stringify(json)) <= 24 * 1024);
  for (const invalid of [
    { sha256: "bad" },
    { api: "/a/b" },
    { adapter: "unknown" },
    { draws: [], passes: [{ begin: 5, end: 1 }] },
  ])
    assert.throws(
      () => diagnostic({ ...frame, ...invalid }, revision),
      /BAD_DIAGNOSTIC/,
    );
  assert.throws(
    () => diagnostic(frame, revision.slice(0, 7)),
    /BAD_DIAGNOSTIC/,
  );
});

test("Apple frame exports do not turn trace rows into shader bindings", () => {
  for (const [adapter, api] of [
    ["gpudebug", "Metal"],
    ["xctrace", "Metal / Instruments"],
    ["metalperftrace", "Metal / PerfTrace"],
  ]) {
    const result = diagnostic(
      {
        ...frame,
        adapter,
        api,
        event: { eid: 31 },
        bindings: { rows: [{ name: "Attachment" }] },
        shader: { entry: "mainCS" },
      },
      revision,
    );
    assert.equal(result.events[0].eid, 31);
    assert.deepEqual(
      result.events[0].bindings,
      adapter === "gpudebug" ? ["Attachment"] : [],
    );
    assert.doesNotMatch(result.api, /\//);
  }
});

test("repeated probes and shader samples share a single EID binding budget", () => {
  const full = Array.from({ length: 8 }, (_, i) => "Texture" + i);
  const result = diagnostic(
    {
      ...frame,
      event: { eid: 18 },
      bindings: { rows: full.map((name) => ({ name })) },
      signals: { samples: [{ eid: 18, entry: "mainPS", bindings: ["extra"] }] },
    },
    revision,
  );
  assert.deepEqual(result.events, [
    { eid: 18, entry: "mainPS", bindings: full },
  ]);
});

test("Durable exports completed local and investigated snapshots without replaying or exposing raw output", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "oa-diagnostic-"));
  const git = (...args) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(
    join(dir, "lighting.hlsl"),
    "// PRIVATE\nvoid lightShader() {}",
  );
  git("add", "lighting.hlsl");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "fixture",
  );
  const head = git("rev-parse", "HEAD");
  await writeFile(join(dir, "lighting.hlsl"), "// dirty tree");
  const file = join(dir, "PRIVATE.rdc");
  await writeFile(file, "PRIVATE");
  const models = modelsForHost();
  models.getAuth = async () => ({ source: "OAuth" });
  models.streamSimple = (model, ctx) =>
    offlineStream(model, ctx, "capture_investigate", { eid: 294, texture: 0 });
  let replays = 0;
  const open = () =>
    openProject(
      join(dir, "session.sqlite"),
      models,
      undefined,
      async (input) => {
        replays++;
        return input.detail
          ? {
              ...frame,
              event: { eid: input.detail.eid },
              bindings: { rows: [{ name: "Albedo" }] },
              shader: { entry: "lightShader" },
            }
          : frame;
      },
    );
  let project = await open();
  t.after(async () => {
    await project.close();
    await rm(dir, { recursive: true, force: true });
  });
  const get = async (extra) => {
    const id = crypto.randomUUID();
    await project.query({
      op: "submit",
      id,
      prompt: "frame",
      check: false,
      delay: 0,
      ...extra,
    });
    for (let n = 0; n < 160; n++) {
      const row = await project.query({ op: "report", id });
      assert.notEqual(row.status, "failed", row.error);
      if (row.status === "done") return id;
      await wait(20);
    }
    assert.fail("Timed out");
  };
  const local = await get({ file });
  const investigated = await get({
    investigate: file,
    profile: "graphics",
    source: dir,
    revision: head,
  });
  const query = {
    op: "gpu-export",
    id: investigated.slice(0, 8),
    source: dir,
    revision: head.slice(0, 7),
  };
  await project.close();
  project = await open();
  const result = await project.query(query);
  assert.equal(result.kind, "opticks.gpu-diagnostic.v1");
  assert.equal(result.match, "declared-match");
  assert.equal(result.revision, head);
  assert.equal(result.sha256, frame.sha256);
  assert.deepEqual(result.events[0], {
    eid: 294,
    entry: "lightShader",
    bindings: ["Albedo"],
  });
  assert.deepEqual(result.locations, [
    { symbol: "lightShader", path: "lighting.hlsl", line: 2 },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|oa-diagnostic-/);
  assert.deepEqual(
    await project.query({ ...query, id: local }),
    diagnostic(frame, head),
  );
  await assert.rejects(project.query({ ...query, id: "" }), /NO_MATCH/);
  await assert.rejects(
    project.query({ ...query, revision: undefined }),
    /BAD_CONTEXT/,
  );
  await assert.rejects(
    project.query({
      ...query,
      revision: head.startsWith("0") ? "1111111" : "0000000",
    }),
    /REVISION_MISMATCH/,
  );
  await assert.rejects(
    bindDiagnostic(frame, query, { head, status: "revision-mismatch" }),
    /REVISION_MISMATCH/,
  );
  assert.equal(replays, 3);
});
