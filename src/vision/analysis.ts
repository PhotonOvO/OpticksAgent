import { lstatSync, openSync, closeSync, fstatSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { digest, ensure, hash } from "../domain.js";
import { imageLimit } from "../verification/image.js";
import { decodePicture } from "./hdr.js";
import { consult, preview } from "./review.js";

const revision = z.string().regex(/^[0-9a-f]{40}$/);
const label = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const manifest = z.strictObject({
  revision,
  environment: z.strictObject({
    device: label,
    driver: label,
    backend: label,
    scene: label,
    camera: label,
    quality: label,
    colorSpace: label,
    width: z.int().min(1).max(16384),
    height: z.int().min(1).max(16384),
  }),
  frames: z
    .array(
      z.strictObject({
        index: z.int().nonnegative(),
        image: z
          .string()
          .regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,180}\.(?:png|ppm|hdr|exr)$/i)
          .refine((s) => !/^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)\./i.test(s)),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .min(1)
    .max(240),
});

function read(path: string, limit: number) {
  const s = lstatSync(path);
  ensure(
    s.isFile() && s.size > 0 && s.size <= limit,
    "Invalid vision evidence file",
  );
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    ensure(
      stat.isFile() &&
        s.dev === stat.dev &&
        s.ino === stat.ino &&
        s.size === stat.size,
      "Changed vision evidence file",
    );
    const bytes = Buffer.alloc(stat.size);
    for (let i = 0; i < stat.size; ) {
      const count = readSync(fd, bytes, i, stat.size - i, null);
      ensure(count > 0, "Truncated vision file");
      i += count;
    }
    const end = fstatSync(fd);
    ensure(
      end.size === stat.size && end.mtimeMs === stat.mtimeMs,
      "Changed vision evidence file",
    );
    return bytes;
  } finally {
    closeSync(fd);
  }
}
function load(path: string) {
  const bytes = read(path, 512 * 1024);
  const value = manifest.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  const { environment, frames } = value;
  const pixels = environment.width * environment.height;
  ensure(
    pixels <= 8388608 && pixels * frames.length <= 134217728,
    "Sequence pixel budget exceeded",
  );
  const names = new Set<string>();
  for (let n = 0; n < frames.length; n++) {
    const f = frames[n]!;
    ensure(f.index === frames[0]!.index + n, "Missing or reordered frame");
    const name = f.image.toLowerCase();
    ensure(!names.has(name), "Repeated frame file");
    names.add(name);
  }
  return { ...value, sha256: hash(bytes) };
}

type Location = { frame: number; x: number; y: number; channel: string };
type Peak = Location & { delta: number };
type Errors = { samples: number; squared: number; worst: Peak | null };
function errors(): Errors {
  return { samples: 0, squared: 0, worst: null };
}
function metrics(e: Errors) {
  return {
    samples: e.samples,
    rmse: e.samples ? Math.sqrt(e.squared / e.samples) : null,
    maxAbs: e.samples ? Math.abs(e.worst?.delta ?? 0) : null,
    worst: e.worst,
  };
}
function accumulate(total: Errors, frame: Errors) {
  total.samples += frame.samples;
  total.squared += frame.squared;
  if (
    frame.worst &&
    Math.abs(frame.worst.delta) > Math.abs(total.worst?.delta ?? 0)
  )
    total.worst = frame.worst;
}
function stats() {
  return {
    min: Infinity,
    max: -Infinity,
    negative: 0,
    aboveOne: 0,
    zero: 0,
    invalid: 0,
    firstInvalid: null as (Location & { value: string }) | null,
  };
}
type Stats = ReturnType<typeof stats>;
function summary(s: Stats) {
  return {
    ...s,
    min: Number.isFinite(s.min) ? s.min : null,
    max: Number.isFinite(s.max) ? s.max : null,
  };
}
function track(s: Stats, v: number) {
  if (!Number.isFinite(v)) {
    s.invalid++;
    return;
  }
  if (v < s.min) s.min = v;
  if (v > s.max) s.max = v;
  if (v === 0) s.zero++;
  if (v < 0) s.negative++;
  if (v > 1) s.aboveOne++;
}
// Compare localized errors independently of image size; keep only the
// four strongest affected tiles in each frame's report.
function heatmap(width: number, height: number, channels: number) {
  const w = Math.ceil(width / 8),
    h = Math.ceil(height / 8);
  const tiles = Array.from({ length: 64 }, (_, i) => {
    const x = (i % 8) * w,
      y = Math.floor(i / 8) * h;
    return {
      x,
      y,
      width: Math.min(w, width - x),
      height: Math.min(h, height - y),
      samples: 0,
      squared: 0,
    };
  });
  return {
    add(i: number, delta: number) {
      const p = Math.floor(i / channels);
      const tile =
        tiles[Math.floor(p / (h * width)) * 8 + Math.floor((p % width) / w)]!;
      tile.samples++;
      tile.squared += delta * delta;
    },
    top() {
      return tiles
        .filter((t) => t.squared > 0)
        .map(({ squared, ...t }) => ({
          ...t,
          rmse: Math.sqrt(squared / t.samples),
        }))
        .sort((a, b) => b.rmse - a.rmse)
        .slice(0, 4);
    },
  };
}

export interface VisionOptions {
  expectedBaseline?: string;
  expectedCandidate?: string;
  frame?: number;
  bridge?: string;
  question?: string;
  approve?: string;
}
// Temporal error measures change in the candidate-minus-reference residual.
// Ordinary motion shared by both captures cancels. A steady bias is spatial.
export function analyzeSequences(
  baselinePath: string,
  candidatePath: string,
  options: VisionOptions = {},
) {
  const a = load(baselinePath),
    b = load(candidatePath);
  const { width, height } = a.environment;
  ensure(a.revision !== b.revision, "Baseline is not a candidate");
  if (options.expectedBaseline !== undefined)
    ensure(
      a.revision === options.expectedBaseline,
      "Unexpected baseline revision",
    );
  if (options.expectedCandidate !== undefined)
    ensure(
      b.revision === options.expectedCandidate,
      "Unexpected candidate revision",
    );
  ensure(
    isDeepStrictEqual(a.environment, b.environment) &&
      a.frames.length === b.frames.length &&
      a.frames[0]!.index === b.frames[0]!.index,
    "Sequence conditions differ",
  );
  const { bridge, question, frame, approve } = options;
  let reviewInput;
  if ([bridge, question, frame, approve].some((v) => v !== undefined)) {
    ensure(
      bridge &&
        question &&
        frame !== undefined &&
        a.frames.some((f) => f.index === frame),
      "Review requires a bridge, question and existing frame",
    );
    reviewInput = { bridge, question, frame, approve };
  }
  let encoding: string | undefined, channels: number | undefined;
  let history: Float64Array | undefined;
  let remaining = 1024 * 1024 * 1024;
  const decode = (path: string, entry: (typeof a.frames)[number]) => {
    const bytes = read(
      join(dirname(path), entry.image),
      Math.min(imageLimit, remaining),
    );
    remaining -= bytes.length;
    ensure(hash(bytes) === entry.sha256, "Image hash mismatch");
    const picture = decodePicture(bytes, entry.image, { width, height });
    encoding ??= picture.encoding;
    channels ??= picture.channels;
    ensure(
      picture.encoding === encoding && picture.channels === channels,
      "Picture encodings differ",
    );
    return picture;
  };
  let invalidSamples = 0;
  const spatial = errors(),
    temporal = errors();
  const frames = [];
  let images;
  for (let n = 0; n < a.frames.length; n++) {
    const base = a.frames[n]!,
      candidate = b.frames[n]!;
    const left = decode(baselinePath, base);
    const right = decode(candidatePath, candidate);
    if (reviewInput?.frame === base.index)
      images = {
        baseline: preview(left, { width, height }),
        candidate: preview(right, { width, height }),
      };
    const baselineStats = stats(),
      candidateStats = stats();
    const offset = errors(),
      flicker = errors();
    const regions = heatmap(width, height, left.channels);
    const location = (i: number): Location => ({
      frame: base.index,
      channel: "RGBA"[i % left.channels]!,
      x: Math.floor(i / left.channels) % width,
      y: Math.floor(i / (left.channels * width)),
    });
    if (a.frames.length > 1) history ??= new Float64Array(left.samples.length);
    for (let i = 0; i < left.samples.length; i++) {
      const ref = left.samples[i]!,
        v = right.samples[i]!;
      track(baselineStats, ref);
      track(candidateStats, v);
      if (!Number.isFinite(ref) || !Number.isFinite(v)) {
        if (!Number.isFinite(ref))
          baselineStats.firstInvalid ??= { ...location(i), value: String(ref) };
        if (!Number.isFinite(v))
          candidateStats.firstInvalid ??= { ...location(i), value: String(v) };
        if (history) history[i] = NaN;
        continue;
      }
      const delta = v - ref;
      regions.add(i, delta);
      offset.samples++;
      offset.squared += delta * delta;
      if (Math.abs(delta) > Math.abs(offset.worst?.delta ?? 0))
        offset.worst = { ...location(i), delta };
      if (history) {
        if (n > 0 && Number.isFinite(history[i])) {
          const drift = delta - history[i]!;
          flicker.samples++;
          flicker.squared += drift * drift;
          if (Math.abs(drift) > Math.abs(flicker.worst?.delta ?? 0))
            flicker.worst = { ...location(i), delta: drift };
        }
        history[i] = delta;
      }
    }
    invalidSamples += baselineStats.invalid + candidateStats.invalid;
    accumulate(spatial, offset);
    accumulate(temporal, flicker);
    frames.push({
      index: base.index,
      baselineSHA256: base.sha256,
      candidateSHA256: candidate.sha256,
      baseline: summary(baselineStats),
      candidate: summary(candidateStats),
      hotspots: regions.top(),
      spatial: metrics(offset),
      temporal: n ? metrics(flicker) : null,
    });
  }
  const report = {
    kind: "opticks.vision.v1" as const,
    diagnosticOnly: true as const,
    baselineRevision: a.revision,
    candidateRevision: b.revision,
    baselineSHA256: a.sha256,
    candidateSHA256: b.sha256,
    environment: a.environment,
    encoding,
    channels,
    frames,
    invalidSamples,
    spatial: metrics(spatial),
    temporal: frames.length > 1 ? metrics(temporal) : null,
  };
  const evidence = digest(report);
  const review =
    reviewInput && images ? consult(reviewInput, images, evidence) : undefined;
  return { ...report, evidence, review };
}
