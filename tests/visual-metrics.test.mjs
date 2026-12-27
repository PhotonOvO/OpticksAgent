import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";
import {
  compareMeasurements,
  compareFiles,
  loadBaseline,
} from "../dist/verification/metrics.js";
import { decodeImage } from "../dist/verification/image.js";

const ppm = (...pixel) =>
  Buffer.concat([
    Buffer.from("P6\n# fixture\n2 1\n255\n"),
    Buffer.from([32, 0, 0, ...pixel]),
  ]);
const baseline = {
  revision: "a".repeat(40),
  mode: "benchmark",
  environment: {
    device: "GPU 0",
    driver: "1",
    backend: "Vulkan",
    scene: "test",
    camera: "fixed",
    quality: "high",
    width: 2,
    height: 1,
    warmupFrames: 10,
    firstFrame: 10,
  },
  gpuMs: [10, 10, 9.9, 10.1, 10, 10],
  image: ppm(0, 0, 0),
};
const candidate = {
  ...baseline,
  revision: "b".repeat(40),
  runId: "run1",
  gpuMs: [9, 9, 9, 9, 9, 9],
};
const policy = {
  minSamples: 5,
  minGpuGainPct: 10,
  maxP95RegressionPct: 0,
  maxNoisePct: 5,
  maxRmse: 0,
  maxAbs: 0,
};

test("comparison preserves revision, sample order and units and accepts exact limits", () => {
  const value = compareMeasurements(baseline, candidate, policy);
  assert.equal(value.pass, true);
  assert.equal(value.candidateRevision, candidate.revision);
  assert.equal(value.candidateRunId, "run1");
  assert.equal(value.timing.unit, "ms");
  assert.deepEqual(value.timing.baseline, {
    samples: 6,
    p50: 10,
    p95: 10.1,
    p99: 10.1,
    noisePct: 0,
  });
  assert.equal(value.quality.worst, null);
  assert.equal(value.timing.gpuGainPct, 10);
  assert.equal(value.quality.rmse, 0);
  assert.equal(baseline.gpuMs[2], 9.9);
});

test("a faster median cannot hide a stall, noise or degraded output", () => {
  const result = compareMeasurements(
    baseline,
    {
      ...candidate,
      gpuMs: [7, 8, 8, 9, 9, 30],
      image: ppm(0, 0, 255),
    },
    policy,
  );
  assert.equal(result.pass, false);
  assert.deepEqual(result.failures, [
    "candidateNoise",
    "p95Regression",
    "rmse",
    "maxAbs",
  ]);
  assert.equal(result.quality.maxAbs, 1);
  assert.deepEqual(result.quality.worst, {
    x: 1,
    y: 0,
    channel: "B",
    baseline: 0,
    candidate: 255,
  });
  assert.equal(result.quality.rmse, Math.sqrt(1 / 6));
  const slow = compareMeasurements(
    baseline,
    { ...candidate, gpuMs: [9.1, 9.1, 9.1, 9.1, 9.1, 9.1] },
    policy,
  );
  assert.deepEqual(slow.failures, ["gpuGain"]);
});

test("ROI adds an independent stricter check and cannot exclude other pixels", () => {
  const roi = { x: 1, y: 0, width: 1, height: 1, maxRmse: 0, maxAbs: 0 };
  const changed = { ...candidate, image: ppm(1, 0, 0) };
  const inside = compareMeasurements(baseline, changed, {
    ...policy,
    maxAbs: 1,
    maxRmse: 1,
    roi,
  });
  assert.deepEqual(inside.failures, ["roiRmse", "roiMaxAbs"]);
  const outside = compareMeasurements(baseline, changed, {
    ...policy,
    roi: { ...roi, x: 0 },
  });
  assert.deepEqual(outside.failures, ["rmse", "maxAbs"]);
  assert.throws(
    () =>
      compareMeasurements(baseline, candidate, {
        ...policy,
        roi: { ...roi, x: 2 },
      }),
    /ROI/,
  );
});

test("malformed, diagnostic, incomparable or policy-bearing measurements fail closed", () => {
  for (const change of [
    { mode: "diagnostic" },
    { revision: "HEAD" },
    { runId: " " },
    { image: ppm(1, 2) },
    { maxAbs: 1 },
    { gpuMs: [1, 2, 3, 4, 5] },
    { gpuMs: [1, 2, 3, 4, 5, Infinity] },
    { gpuMs: [NaN, 2, 3, 4, 5, 6] },
    { gpuMs: [0, 2, 3, 4, 5, 6] },
    ...Object.entries(baseline.environment).map(([k, v]) => ({
      environment: {
        ...candidate.environment,
        [k]: typeof v === "string" ? v + "X" : v + 1,
      },
    })),
  ])
    assert.throws(() =>
      compareMeasurements(baseline, { ...candidate, ...change }, policy),
    );
  for (const change of [
    { minSamples: 7 },
    { maxAbs: undefined },
    { maxAbs: 2 },
    { maxNoisePct: Infinity },
    { extra: true },
  ])
    assert.throws(() =>
      compareMeasurements(baseline, candidate, { ...policy, ...change }),
    );
});

function chunk(name, bytes) {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length);
  result.write(name, 4);
  result.set(bytes, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}
function png(filtered, { rgba = false, extra = [], tail = [] } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(5, 4);
  header[8] = 8;
  header[9] = rgba ? 6 : 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    ...extra,
    chunk(
      "IDAT",
      Buffer.concat([deflateSync(Buffer.from(filtered)), Buffer.from(tail)]),
    ),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("PNG unfilters five RGB rows, checks dimensions and bounds decompression", () => {
  const rows = [
    0, 10, 10, 10, 20, 20, 20, 1, 10, 10, 10, 10, 10, 10, 2, 0, 0, 0, 0, 0, 0,
    3, 5, 5, 5, 5, 5, 5, 4, 0, 0, 0, 0, 0, 0,
  ];
  const bytes = png(rows);
  const size = { width: 2, height: 5 };
  assert.deepEqual(
    [...decodeImage(bytes, size).bytes],
    Array(5).fill([10, 10, 10, 20, 20, 20]).flat(),
  );
  assert.throws(() => decodeImage(bytes, { ...size, width: 1 }));
  assert.throws(() => decodeImage(png([...rows, 1]), size));
  assert.throws(() => decodeImage(png(rows, { tail: [0] }), size));
  assert.throws(() =>
    decodeImage(png(rows, { extra: [chunk("tRNS", Buffer.alloc(6))] }), size),
  );
  assert.throws(() => decodeImage(bytes, { width: 16777217, height: 1 }));
  assert.throws(() => decodeImage(png([5, ...rows.slice(1)]), size));
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => decodeImage(damaged, size));
});

test("PNG counts alpha differences and rejects color metadata drift or channel changes", () => {
  const environment = { ...baseline.environment, height: 5 };
  const rows = Array(45).fill(0);
  const first = { ...baseline, environment, image: png(rows, { rgba: true }) };
  const compare = (image) =>
    compareMeasurements(first, { ...candidate, environment, image }, policy);
  rows[4] = 255;
  const changed = compare(png(rows, { rgba: true }));
  assert.equal(changed.pass, false);
  assert.equal(changed.quality.worst.channel, "A");
  assert.throws(
    () =>
      compare(
        png(rows, { rgba: true, extra: [chunk("sRGB", Buffer.from([0]))] }),
      ),
    /formats/,
  );
  assert.throws(() => compare(png(Array(35).fill(0))), /formats/);
});

test("approved source files and auxiliary images are hashed and paths stay local", (t) => {
  const root = mkdtempSync(join(tmpdir(), "opticks-metrics-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sha = (data) => createHash("sha256").update(data).digest("hex");
  const write = (name, data) => {
    const path = join(root, name);
    writeFileSync(path, data);
    return path;
  };
  const [a, b, p] = [
    JSON.stringify({ ...baseline, image: "a.ppm" }),
    JSON.stringify({ ...candidate, image: "b.ppm" }),
    JSON.stringify(policy),
  ];
  const files = [
    write("a.json", a),
    write("b.json", b),
    write("policy.json", p),
  ];
  write("a.ppm", baseline.image);
  write("b.ppm", candidate.image);
  const locked = loadBaseline(files[0], files[2]);
  assert.deepEqual(locked.hashes, {
    baseline: sha(a),
    baselineImage: sha(baseline.image),
    policy: sha(p),
  });
  const ok = compareFiles(...files);
  assert.equal(ok.pass, true);
  assert.deepEqual(ok.hashes, {
    ...locked.hashes,
    candidate: sha(b),
    candidateImage: sha(candidate.image),
  });
  write("b.ppm", ppm(0, 1, 0));
  const bad = compareFiles(...files);
  assert.equal(bad.pass, false);
  assert.notEqual(bad.hashes.candidateImage, ok.hashes.candidateImage);
  write(
    "a.json",
    JSON.stringify({ ...baseline, image: "a.ppm", gpuMs: [1, 2, 3, 4, 5, 6] }),
  );
  assert.throws(() => loadBaseline(files[0], files[2]), /baseline noise/);
  write("a.json", a);
  for (const image of [
    "../a.ppm",
    "sub\\a.ppm",
    "C:a.ppm",
    "con.ppm",
    "b.ppm:ads",
  ]) {
    write("b.json", JSON.stringify({ ...candidate, image }));
    assert.throws(() => compareFiles(...files));
  }
});
