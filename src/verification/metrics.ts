import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ensure, hash } from "../domain.js";
import { decodeImage, errors, imageLimit } from "./image.js";

const label = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s === s.trim() && !/[\0-\x1f]/.test(s));
const positive = z.int().positive();
const environment = z
  .strictObject({
    device: label,
    driver: label,
    backend: label,
    scene: label,
    camera: label,
    quality: label,
    width: positive,
    height: positive,
    warmupFrames: z.int().nonnegative(),
    firstFrame: z.int().nonnegative(),
  })
  .refine((e) => e.firstFrame >= e.warmupFrames, "Timing includes warm-up");
const measurement = z.strictObject({
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  runId: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,128}$/)
    .optional(),
  mode: z.literal("benchmark"),
  environment,
  gpuMs: z.array(z.number().min(1e-9).max(3600000)).min(5).max(65536),
  image: z.instanceof(Uint8Array),
});
const manifest = measurement.extend({
  image: z
    .string()
    .regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}\.(ppm|png)$/i)
    .refine((s) => !/^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)\./i.test(s)),
});
const tolerance = z.number().min(0).max(1);
const thresholds = z.strictObject({
  minSamples: z.int().min(5).max(65536),
  minGpuGainPct: z.number().min(0).max(100),
  maxP95RegressionPct: z.number().nonnegative(),
  maxNoisePct: z.number().nonnegative(),
  maxRmse: tolerance,
  maxAbs: tolerance,
  roi: z
    .strictObject({
      x: z.int().nonnegative(),
      y: z.int().nonnegative(),
      width: positive,
      height: positive,
      maxRmse: tolerance,
      maxAbs: tolerance,
    })
    .optional(),
});
type Policy = z.infer<typeof thresholds>;
type Measurement = z.infer<typeof measurement>;

function median(sorted: number[]) {
  const i = sorted.length >> 1;
  return sorted.length % 2 ? sorted[i]! : (sorted[i - 1]! + sorted[i]!) / 2;
}

function prepare(m: Measurement, policy: Policy) {
  const samples = m.gpuMs.length;
  ensure(samples >= policy.minSamples, "Too few timing samples");
  const sorted = m.gpuMs.toSorted((a, b) => a - b);
  const p50 = median(sorted);
  const p95 = sorted[Math.ceil(samples * 0.95) - 1]!;
  const p99 = sorted[Math.ceil(samples * 0.99) - 1]!;
  const mad = median(
    sorted.map((v) => Math.abs(v - p50)).sort((a, b) => a - b),
  );
  const noisePct = (100 * mad) / p50;
  const pixels = decodeImage(m.image, m.environment);
  if (policy.roi) {
    const r = policy.roi;
    ensure(
      r.x + r.width <= pixels.width && r.y + r.height <= pixels.height,
      "ROI outside frame",
    );
  }
  return { m, pixels, timing: { samples, p50, p95, p99, noisePct } };
}

function evaluate(
  base: ReturnType<typeof prepare>,
  next: ReturnType<typeof prepare>,
  policy: Policy,
) {
  ensure(
    isDeepStrictEqual(base.m.environment, next.m.environment) &&
      base.timing.samples === next.timing.samples,
    "Measurement conditions differ",
  );
  const gpuGainPct =
    (100 * base.timing.p50 - 100 * next.timing.p50) / base.timing.p50;
  const p95RegressionPct =
    (100 * next.timing.p95 - 100 * base.timing.p95) / base.timing.p95;
  const quality = errors(base.pixels, next.pixels);
  const roi = policy.roi
    ? errors(base.pixels, next.pixels, policy.roi)
    : undefined;
  const failures: string[] = [];
  if (base.timing.noisePct > policy.maxNoisePct) failures.push("baselineNoise");
  if (next.timing.noisePct > policy.maxNoisePct)
    failures.push("candidateNoise");
  if (gpuGainPct < policy.minGpuGainPct) failures.push("gpuGain");
  if (p95RegressionPct > policy.maxP95RegressionPct)
    failures.push("p95Regression");
  if (quality.rmse > policy.maxRmse) failures.push("rmse");
  if (quality.maxAbs > policy.maxAbs) failures.push("maxAbs");
  if (roi && policy.roi) {
    if (roi.rmse > policy.roi.maxRmse) failures.push("roiRmse");
    if (roi.maxAbs > policy.roi.maxAbs) failures.push("roiMaxAbs");
  }
  return {
    pass: failures.length === 0,
    failures,
    baselineRevision: base.m.revision,
    candidateRevision: next.m.revision,
    candidateRunId: next.m.runId,
    environment: base.m.environment,
    timing: {
      unit: "ms",
      baseline: base.timing,
      candidate: next.timing,
      gpuGainPct,
      p95RegressionPct,
    },
    quality: { ...quality, roi },
    policy,
  };
}

export function compareMeasurements(
  baseline: unknown,
  candidate: unknown,
  policy: unknown,
) {
  const validated = thresholds.parse(policy);
  return evaluate(
    prepare(measurement.parse(baseline), validated),
    prepare(measurement.parse(candidate), validated),
    validated,
  );
}

// Pin hashes to the exact bytes decoded and checked, including auxiliary images.
function read(path: string, limit: number) {
  const file = lstatSync(path);
  ensure(
    file.isFile() && file.size > 0 && file.size <= limit,
    "Invalid evidence file",
  );
  const fd = openSync(path, "r");
  try {
    const info = fstatSync(fd);
    ensure(
      info.isFile() &&
        info.dev === file.dev &&
        info.ino === file.ino &&
        info.size === file.size,
      "Evidence file changed",
    );
    const bytes = Buffer.alloc(file.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      ensure(n > 0, "Incomplete evidence file");
      offset += n;
    }
    const after = fstatSync(fd);
    ensure(
      info.size === after.size && info.mtimeMs === after.mtimeMs,
      "Evidence file changed",
    );
    return { bytes, sha: hash(bytes) };
  } finally {
    closeSync(fd);
  }
}

function json(path: string) {
  const { bytes, sha } = read(path, 2 * 1024 * 1024);
  return {
    value: JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as unknown,
    sha,
  };
}

function capture(path: string, policy: Policy) {
  const { value, sha } = json(path);
  const parsed = manifest.parse(value);
  const image = read(join(dirname(path), parsed.image), imageLimit);
  return {
    data: prepare({ ...parsed, image: image.bytes }, policy),
    sha,
    imageSha: image.sha,
  };
}

function reference(baselinePath: string, policyPath: string) {
  const policyFile = json(policyPath);
  const policy = thresholds.parse(policyFile.value);
  const base = capture(baselinePath, policy);
  return {
    data: base.data,
    policy,
    hashes: {
      baseline: base.sha,
      baselineImage: base.imageSha,
      policy: policyFile.sha,
    },
  };
}

export function loadBaseline(baselinePath: string, policyPath: string) {
  const { data, hashes, policy } = reference(baselinePath, policyPath);
  ensure(
    data.timing.noisePct <= policy.maxNoisePct,
    "Excessive baseline noise",
  );
  return {
    baselineRevision: data.m.revision,
    device: data.m.environment.device,
    hashes,
  };
}

export function compareFiles(
  baselinePath: string,
  candidatePath: string,
  policyPath: string,
) {
  const { data, hashes, policy } = reference(baselinePath, policyPath);
  const candidate = capture(candidatePath, policy);
  return {
    ...evaluate(data, candidate.data, policy),
    hashes: {
      ...hashes,
      candidate: candidate.sha,
      candidateImage: candidate.imageSha,
    },
  };
}
