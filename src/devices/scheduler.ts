import { createHash } from "node:crypto";
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ensure, hash, digest } from "../domain.js";
import {
  buildEnv,
  check,
  checkedPath,
  clean,
  separate,
  withCheckCleanup,
} from "../workspace.js";
import { decodeImage, imageLimit } from "../verification/image.js";

const token = z.string().regex(/^[a-f0-9]{64}$/);
const absolute = z.string().min(1).max(4096).refine(isAbsolute);
const timeout = z.int().min(100).max(3600000);
const target = z
  .strictObject({
    platform: z.enum(["win32", "darwin", "linux"]),
    backend: z.enum(["Vulkan", "Metal", "D3D12"]),
    device: z.string().trim().min(1).max(256),
    mode: z.enum(["capture", "benchmark"]),
  })
  .refine((t) =>
    t.platform === "darwin"
      ? t.backend !== "D3D12"
      : t.platform === "win32"
        ? t.backend !== "Metal"
        : t.backend === "Vulkan",
  );
const job = z.strictObject({
  version: z.literal(1),
  target,
  approval: token,
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  runId: z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
  expires: z.int().positive(),
});
const worker = z.strictObject({
  version: z.literal(1),
  kind: z.literal("worker"),
  target,
  stateDir: absolute,
  inbox: absolute.optional(),
  timeoutMs: timeout,
  adapter: absolute,
  sha256: token,
  allow: z
    .array(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/))
    .max(32)
    .default([]),
});
const route = z.discriminatedUnion("via", [
  z.strictObject({
    via: z.literal("local"),
    target,
    approval: token,
    config: absolute,
  }),
  z.strictObject({
    via: z.literal("queue"),
    target,
    approval: token,
    inbox: absolute,
  }),
]);
const fleet = z.strictObject({
  version: z.literal(1),
  kind: z.literal("fleet"),
  target,
  timeoutMs: timeout,
  routes: z.array(route).min(1).max(64),
});
type Job = z.infer<typeof job>;
type Worker = z.infer<typeof worker>;
const result = z.strictObject({
  jobHash: token,
  imageHash: token,
  measurementHash: token.optional(),
  buildHash: token,
  adapterHash: token,
});
type Result = z.infer<typeof result>;

function bytes(path: string, cap = 2 * 1024 * 1024) {
  const f = lstatSync(path);
  ensure(f.isFile() && f.size > 0 && f.size <= cap, "Invalid device file");
  const data = readFileSync(path);
  ensure(data.length === f.size, "Device file changed");
  return data;
}
const json = (path: string): unknown =>
  JSON.parse(bytes(path).toString("utf8"));
function binaryHash(path: string) {
  const before = lstatSync(path);
  ensure(
    before.isFile() && before.size > 0 && before.size <= 1024 * 1024 * 1024,
    "Invalid binary",
  );
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256"),
      block = Buffer.alloc(1024 * 1024);
    let remaining = before.size;
    while (remaining > 0) {
      const n = readSync(fd, block, 0, Math.min(block.length, remaining), null);
      ensure(n > 0, "Incomplete binary");
      hash.update(block.subarray(0, n));
      remaining -= n;
    }
    const after = fstatSync(fd);
    ensure(
      before.dev === after.dev &&
        before.ino === after.ino &&
        before.size === after.size &&
        before.mtimeMs === after.mtimeMs,
      "Binary changed",
    );
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}
function publish(dir: string, name: string, data: string | Buffer) {
  const path = checkedPath(dir, name);
  ensure(!existsSync(path), "Output already exists");
  const tmp = path + ".part";
  writeFileSync(tmp, data, { flag: "wx", mode: 0o600, flush: true });
  renameSync(tmp, path);
}
function record(
  dir: string,
  event: string,
  fields: Record<string, unknown> = {},
) {
  appendFileSync(
    checkedPath(dir, "events.jsonl"),
    JSON.stringify({ event, at: Date.now(), ...fields }) + "\n",
    { mode: 0o600, flush: true },
  );
}

function validateAdapter(w: Worker) {
  ensure(
    w.adapter.endsWith(".mjs") && hash(bytes(w.adapter)) === w.sha256,
    "Adapter digest mismatch",
  );
}

export function pin(path: string) {
  const config = z
    .discriminatedUnion("kind", [worker, fleet])
    .parse(json(path));
  if (config.kind === "worker") validateAdapter(config);
  return { config, approval: digest(config) };
}

function externalDir(root: string, dir: string) {
  const resolved = realpathSync(dir);
  ensure(lstatSync(dir).isDirectory(), "Expected an external directory");
  separate(root, resolved);
  return resolved;
}

function remaining(expires: number) {
  const left = expires - Date.now();
  ensure(left > 0, "Device job timed out");
  return left;
}

// The trusted adapter reports actual host capabilities at probe time. It
// writes the same executable under build/ and deploy/ for the two steps.
const probe = z.strictObject({
  target,
  revision: job.shape.revision,
  runId: job.shape.runId,
});
const manifest = z.strictObject({
  mode: z.literal("benchmark"),
  revision: job.shape.revision,
  runId: job.shape.runId,
  environment: z.strictObject({
    device: target.shape.device,
    backend: target.shape.backend,
    driver: z.string().min(1),
    scene: z.string().min(1),
    camera: z.string().min(1),
    quality: z.string().min(1),
    width: z.int().positive(),
    height: z.int().positive(),
    firstFrame: z.int().nonnegative(),
    warmupFrames: z.int().nonnegative(),
  }),
  gpuMs: z.array(z.number().positive().max(3600000)).min(5).max(65536),
  image: z.literal("frame.png"),
});
function evidence(dir: string, j: Job) {
  const image = bytes(checkedPath(dir, "frame.png"), imageLimit);
  ensure(
    image.length >= 24 &&
      image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
    "Expected PNG",
  );
  const width = image.readUInt32BE(16),
    height = image.readUInt32BE(20);
  ensure(width > 0 && height > 0, "Empty frame");
  decodeImage(image, { width, height });
  const path = checkedPath(dir, "measurement.json");
  if (j.target.mode === "capture") {
    ensure(!existsSync(path), "Capture cannot supply timings");
    return { image, measurement: undefined };
  }
  const measurement = bytes(path);
  const data = manifest.parse(JSON.parse(measurement.toString("utf8")));
  const e = data.environment;
  ensure(
    data.revision === j.revision &&
      data.runId === j.runId &&
      e.device === j.target.device &&
      e.backend === j.target.backend &&
      e.width === width &&
      e.height === height &&
      e.firstFrame >= e.warmupFrames,
    "Invalid timing provenance",
  );
  return { image, measurement };
}

function publishResult(
  dest: string,
  j: Job,
  r: Result,
  artifacts: ReturnType<typeof evidence>,
) {
  ensure(r.jobHash === digest(j), "Wrong device job");
  const { image, measurement } = artifacts;
  ensure(
    hash(image) === r.imageHash &&
      (measurement && hash(measurement)) === r.measurementHash,
    "Device evidence changed",
  );
  publish(dest, "frame.png", image);
  if (measurement) publish(dest, "measurement.json", measurement);
  publish(dest, "result.json", JSON.stringify(r));
}

async function execute(
  root: string,
  w: Worker,
  j: Job,
  dest: string,
  workerDeadline = Date.now() + w.timeoutMs,
) {
  ensure(
    j.approval === digest(w) && digest(j.target) === digest(w.target),
    "Wrong worker or target",
  );
  ensure(process.platform === w.target.platform, "Unavailable host platform");
  const expires = Math.min(j.expires, workerDeadline);
  const state = externalDir(root, w.stateDir);
  separate(root, w.adapter);
  clean(root, j.revision);
  validateAdapter(w);
  const dir = checkedPath(state, j.runId);
  mkdirSync(dir, { mode: 0o700 });
  const request = join(dir, "request.json");
  publish(dir, "request.json", JSON.stringify(j));
  const lease = checkedPath(state, "device-" + hash(j.target.device) + ".lock");
  remaining(expires);
  writeFileSync(lease, j.runId, { mode: 0o600, flag: "wx", flush: true });
  const env = buildEnv({
    groups: ["path", "base", "temp", "locale"],
    allow: w.allow,
  });
  const binary = w.target.platform === "win32" ? "viewer.exe" : "viewer";
  let buildHash = "";
  for (const stage of ["probe", "build", "deploy", j.target.mode]) {
    validateAdapter(w);
    ensure(digest(json(request)) === digest(j), "Job changed");
    if (stage === "build" || stage === "deploy")
      ensure(
        !existsSync(checkedPath(dir, stage + "/" + binary)),
        "Premature device artifact",
      );
    ensure(
      !existsSync(join(dir, "frame.png")) &&
        !existsSync(join(dir, "measurement.json")),
      "Evidence appeared before sampling",
    );
    record(dir, "started", { stage });
    const outcome = await withCheckCleanup(() =>
      check(
        root,
        [process.execPath, w.adapter, stage, request],
        remaining(expires),
        env,
      ),
    );
    record(dir, "exit", {
      stage,
      code: outcome.code,
      timedOut: outcome.timedOut,
    });
    ensure(outcome.ok, "Device stage failed: " + stage);
    clean(root, j.revision);
    if (stage === "probe") {
      const observed = probe.parse(json(checkedPath(dir, "probe.json")));
      ensure(
        digest(observed) ===
          digest({ target: j.target, revision: j.revision, runId: j.runId }),
        "Unavailable device capability",
      );
    }
    if (stage === "build")
      buildHash = binaryHash(checkedPath(dir, "build/" + binary));
    if (stage === "deploy" || stage === j.target.mode)
      ensure(
        binaryHash(checkedPath(dir, "deploy/" + binary)) === buildHash,
        "Deployment mismatch",
      );
  }
  const { image, measurement } = evidence(dir, j);
  remaining(expires);
  ensure(readFileSync(lease, "utf8") === j.runId, "Lost device lease");
  publishResult(
    dest,
    j,
    {
      jobHash: digest(j),
      imageHash: hash(image),
      measurementHash: measurement && hash(measurement),
      buildHash,
      adapterHash: w.sha256,
    },
    { image, measurement },
  );
  record(dir, "complete");
  unlinkSync(lease);
}

async function awaitFile(dir: string, name: string, expires: number) {
  const path = checkedPath(dir, name);
  while (!existsSync(path)) {
    ensure(!existsSync(join(dir, "failed")), "Remote worker failed");
    await delay(Math.min(100, remaining(expires)));
  }
  remaining(expires);
  return json(checkedPath(dir, name));
}

function getWorker(root: string, path: string, approval: string) {
  separate(root, path);
  const spec = pin(path);
  ensure(
    spec.approval === approval && spec.config.kind === "worker",
    "Worker approval mismatch",
  );
  return spec.config;
}

async function nextJob(
  inbox: string,
  approval: string,
  revision: string,
  expires: number,
) {
  while (true) {
    const entries = readdirSync(inbox, { withFileTypes: true });
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        !job.shape.runId.safeParse(entry.name).success
      )
        continue;
      const dir = checkedPath(inbox, entry.name);
      const request = checkedPath(dir, "request.json");
      if (!existsSync(request) || existsSync(join(dir, "claimed"))) continue;
      const j = job.parse(json(request));
      if (
        j.runId === entry.name &&
        j.revision === revision &&
        j.approval === approval &&
        j.expires > Date.now()
      )
        return j.runId;
    }
    await delay(Math.min(250, remaining(expires)));
  }
}

export async function serve(
  config: string,
  approval: string,
  revision: string,
  runId?: string,
) {
  const root = realpathSync(".");
  const w = getWorker(root, config, approval);
  ensure(w.inbox, "Missing worker inbox");
  const inbox = externalDir(root, w.inbox);
  const expires = Date.now() + w.timeoutMs;
  job.shape.revision.parse(revision);
  runId ??= await nextJob(inbox, approval, revision, expires);
  const dir = checkedPath(inbox, job.shape.runId.parse(runId));
  const request = job.parse(await awaitFile(dir, "request.json", expires));
  ensure(
    request.revision === revision &&
      request.runId === runId &&
      request.approval === approval,
    "Unexpected request",
  );
  remaining(request.expires);
  // One-shot queue entries survive crashes. Never replay a partial handoff.
  writeFileSync(checkedPath(dir, "claimed"), digest(request), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  try {
    await execute(root, w, request, dir, expires);
  } catch (e) {
    publish(dir, "failed", "worker stopped");
    throw e;
  }
  return runId;
}

export async function dispatch(
  config: string,
  approval: string,
  output: string,
  revision: string,
  runId: string,
) {
  const root = realpathSync(".");
  separate(root, config);
  const spec = pin(config);
  ensure(
    spec.approval === approval && spec.config.kind === "fleet",
    "Fleet approval mismatch",
  );
  const f = spec.config;
  const matches = f.routes.filter((r) => digest(r.target) === digest(f.target));
  ensure(matches.length === 1, "Expected one matching worker");
  const r = matches[0]!;
  const j = job.parse({
    version: 1,
    target: f.target,
    revision,
    runId,
    approval: r.approval,
    expires: Date.now() + f.timeoutMs,
  });
  clean(root, revision);
  const dest = externalDir(root, dirname(output));
  ensure(
    join(dest, "measurement.json") === output && !readdirSync(dest).length,
    "Expected a fresh measurement.json destination",
  );
  publish(dest, "request.json", JSON.stringify(j));
  if (r.via === "local") {
    const local = getWorker(root, r.config, r.approval);
    ensure(!local.inbox, "Queue-only worker");
    await execute(root, local, j, dest);
  } else {
    const dir = checkedPath(externalDir(root, r.inbox), j.runId);
    remaining(j.expires);
    mkdirSync(dir, { mode: 0o700 });
    publish(dir, "request.json", JSON.stringify(j));
    const receipt = result.parse(
      await awaitFile(dir, "result.json", j.expires),
    );
    ensure(
      !existsSync(join(dir, "failed")) &&
        bytes(checkedPath(dir, "claimed"), 64).toString() === digest(j),
      "Unclaimed device result",
    );
    publishResult(dest, j, receipt, evidence(dir, j));
  }
  clean(root, revision);
  remaining(j.expires);
  return {
    runId,
    revision,
    target: j.target,
    result: result.parse(json(join(dest, "result.json"))),
  };
}
