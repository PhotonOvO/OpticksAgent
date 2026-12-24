import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assess, guides, options, signals } from "../graphics/context.mjs";
import { correlate, pin } from "../graphics/source.mjs";

test("capture hints are distinct from multi-category evidence and never grant source access", () => {
  const frame = { passes: [{ name: "Nanite" }] };
  assert.equal(assess(frame, "这是 UnityURP 项目").guide, "unity");
  assert.equal(assess(frame, "UE 还是 Unity？").detected, "unknown");
  frame.signals = { resources: ["FSceneTextures"] };
  const a = assess(frame, "这是一个Unity URP项目，研究渲染方案");
  assert.equal(a.detected, "ue");
  assert.ok(a.conflict);
  assert.deepEqual(guides(a, "Vulkan").ids, [
    "engine-unknown",
    "rendering-research",
    "api-vulkan",
  ]);
  assert.equal(assess(frame, "耗时").workflow, "performance");
  assert.equal(assess(frame, "黑屏").guide, "ue");
  frame.passes.push({ name: "UniversalRenderPipeline" });
  frame.signals.resources.push("_CameraDepthTexture");
  assert.equal(assess(frame, "?").detected, "unknown");
  assert.deepEqual(options("分析 --source demo", tmpdir()), {
    prompt: "分析 --source demo",
  });
  assert.equal(
    options('--source "project A" --engine urp 研究', tmpdir()).source,
    join(tmpdir(), "project A"),
  );
  for (const s of [
    "--revision deadbee question",
    "--engine ../../test x",
    "--engine ue --engine unity x",
    "--source demo",
  ])
    assert.throws(() => options(s, tmpdir()));
});

test("graph preserves repeated pass names, caps usage and tolerates missing reflection", async () => {
  const frame = { warnings: [], draws: [{ eid: 10, type: "Draw" }] };
  const result = await signals(
    frame,
    async (op, id) => {
      if (op === "passes")
        return { edges: [{ src: "P", dst: "P", resources: [1, 2, 3, 4, 5] }] };
      if (op === "usage")
        return {
          id: Number(id),
          entries: Array.from({ length: 30 }, (_, i) => ({
            eid: i + 1,
            usage: "ColorTarget",
          })),
        };
      throw Error();
    },
    String,
  );
  assert.equal(result.usage.length, 4);
  assert.equal(result.usage[0].events.length, 24);
  assert.equal(result.usage[0].events.at(-1).eid, 30);
  assert.ok(frame.warnings.includes("NO_SHADER_E10"));
});

test("explicit root uses a pinned committed snapshot, paths remain local and version mismatch blocks matches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oa-source-"));
  try {
    const git = (...args) => execFileSync("git", ["-C", dir, ...args]);
    git("init", "-q");
    const file = join(dir, "private.hlsl");
    await writeFile(file, "void HiddenShader() { /* SECRET */ }");
    git("add", "private.hlsl");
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
    const frame = { passes: [{ name: "HiddenShader" }] };
    const ref = await pin(dir);
    await writeFile(file, "new version");
    const { summary, local } = await correlate(ref, frame);
    assert.equal(summary.status, "unverified");
    assert.deepEqual(summary.matches, [{ symbol: "HiddenShader", count: 1 }]);
    assert.match(local[0], /private.hlsl:1/);
    assert.doesNotMatch(JSON.stringify(summary), /private|SECRET|oa-source/);
    const mismatch = await pin(
      dir,
      ref.head.startsWith("0") ? "1111111" : "0000000",
    );
    assert.deepEqual((await correlate(mismatch, frame)).local, []);
    assert.equal((await pin(dir, ref.head)).status, "declared-match");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
