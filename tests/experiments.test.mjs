import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { rankCandidates } from "../dist/verification/experiments.js";

function batch(t) {
  const dir = mkdtempSync(join(tmpdir(), "opticks-rank-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => {
    const path = join(dir, name);
    writeFileSync(path, data);
    return path;
  };
  const policy = write(
    "policy.json",
    JSON.stringify({
      minSamples: 5,
      minGpuGainPct: 0,
      maxP95RegressionPct: 0,
      maxNoisePct: 5,
      maxRmse: 0,
      maxAbs: 0,
    }),
  );
  write("good.ppm", "P6\n1 1\n255\nabc");
  write("bad.ppm", "P6\n1 1\n255\nabz");
  function measure(name, id, ms, image = "good.ppm") {
    return write(
      name + ".json",
      JSON.stringify({
        revision: id.repeat(40),
        mode: "benchmark",
        image,
        environment: {
          device: "device1",
          driver: "1",
          backend: "Vulkan",
          scene: "fixed",
          camera: "start",
          quality: "high",
          width: 1,
          height: 1,
          warmupFrames: 5,
          firstFrame: 5,
        },
        gpuMs: Array.isArray(ms) ? ms : Array(5).fill(ms),
      }),
    );
  }
  const base = measure("base", "a", 10);
  const rank = (paths) => rankCandidates(base, paths, policy);
  return { dir, measure, policy, base, rank };
}

test("rank only comparable candidates, retaining failure evidence for a faster wrong image", (t) => {
  const { measure, rank, dir } = batch(t);
  const paths = [
    measure("ok", "b", 9),
    measure("better", "c", 8),
    measure("fast", "d", 2, "bad.ppm"),
    join(dir, "missing.json"),
    measure("slow", "e", 12),
  ];
  const report = rank(paths);
  assert.equal(report.winner, "c".repeat(40));
  assert.deepEqual(report.ranking, ["c".repeat(40), "b".repeat(40)]);
  assert.deepEqual(
    report.entries.map((r) => r.failures),
    [
      [],
      [],
      ["rmse", "maxAbs"],
      ["invalidEvidence"],
      ["gpuGain", "p95Regression"],
    ],
  );
  assert.equal(report.entries[2].timing.candidate.p50, 2);
  assert.match(report.entries[2].hashes.candidateImage, /^[a-f0-9]{64}$/);
  assert.deepEqual(rank(paths), report);
});

test("never select the reference itself or cherry-pick a duplicate revision", (t) => {
  const { base, measure, rank } = batch(t);
  const report = rank([
    base,
    measure("first", "b", 5),
    measure("again", "b", 8),
  ]);
  assert.equal(report.winner, null);
  assert.deepEqual(
    report.entries.map((r) => r.failures),
    [["baselineRevision"], ["duplicateRevision"], ["duplicateRevision"]],
  );
  assert.throws(() => rank([]), /candidate/);
});

test("break median ties by P95 then revision, independently of input order when images match", (t) => {
  const { measure, rank } = batch(t);
  const paths = [
    measure("first", "b", [5, 5, 5, 5, 8]),
    measure("next", "d", 5),
    measure("last", "c", 5),
  ];
  const report = rank(paths);
  assert.equal(report.winner, "c".repeat(40));
  assert.deepEqual(report.ranking, rank(paths.toReversed()).ranking);
});

test("reject excessive baseline noise before considering any candidate", (t) => {
  const { measure, rank } = batch(t);
  measure("base", "a", [1, 2, 3, 4, 5]);
  assert.throws(() => rank([measure("cand", "b", 1)]), /baseline noise/);
});

test("abort the whole ranking on reference or policy drift even when values still parse", (t) => {
  const { measure, rank, base, policy, dir } = batch(t);
  const first = measure("one", "b", 6);
  const next = measure("two", "c", 5);
  for (const file of [base, policy, join(dir, "good.ppm")]) {
    const paths = [first, next];
    Object.defineProperty(paths, 1, {
      get() {
        if (file.endsWith(".ppm"))
          writeFileSync(file, "P6\n# same pixels\n1 1\n255\nabc");
        else appendFileSync(file, "\n");
        return next;
      },
    });
    assert.throws(() => rank(paths), /changed during ranking/);
  }
});
