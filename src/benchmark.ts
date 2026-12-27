import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  benchmarkSchema,
  digest,
  ensure,
  hash,
  message,
  type Benchmark,
  type Plan,
} from "./domain.js";
import { check, checkedPath, clean, separate } from "./workspace.js";
import { compareFiles, loadBaseline } from "./verification/metrics.js";
import type { Journal, State } from "./store.js";

type Inputs = Omit<Benchmark, "lock">;
type Reference = ReturnType<typeof loadBaseline>["hashes"];

// Only an owner-supplied, external, standalone Node wrapper can perform
// deployment/measurement. No capture field or model reply supplies argv.
function fingerprint(
  config: Inputs,
  { baseline, baselineImage, policy }: Reference,
) {
  const file = lstatSync(config.runner);
  ensure(
    config.runner.endsWith(".mjs") &&
      file.isFile() &&
      file.size > 0 &&
      file.size <= 2 * 1024 * 1024,
    "Invalid benchmark runner",
  );
  return digest({
    runner: hash(readFileSync(config.runner)),
    baseline,
    baselineImage,
    policy,
  });
}

export function pinBenchmark(inputs: Inputs) {
  const { runner, baseline, policy } = inputs;
  const config = {
    runner: resolve(runner),
    baseline: resolve(baseline),
    policy: resolve(policy),
    ...(inputs.deviceLockDir
      ? { deviceLockDir: realpathSync(inputs.deviceLockDir) }
      : {}),
  };
  const ref = loadBaseline(config.baseline, config.policy);
  const lock = fingerprint(config, ref.hashes);
  return {
    base: ref.baselineRevision,
    device: ref.device,
    benchmark: benchmarkSchema.parse({ ...config, lock }),
  };
}

export function validateBenchmark(
  config: Benchmark,
  repo: string,
  base: string,
) {
  validateExternalPaths(config, repo);
  const pinned = pinBenchmark(config);
  ensure(
    pinned.base === base && pinned.benchmark.lock === config.lock,
    "Benchmark lock or baseline revision mismatch",
  );
  return pinned.device;
}

export function phaseBenchmarks(plan: Plan, index: number) {
  return plan.phases
    .slice(0, index + 1)
    .flatMap((p) =>
      p.benchmark ? [{ phase: p.id, config: p.benchmark }] : [],
    );
}
type Target = ReturnType<typeof phaseBenchmarks>[number];
const manifest = "measurement.json";

function evaluate(
  dir: string,
  target: Target,
  base: string,
  head: string,
  runId: string,
) {
  ensure(head !== base, "Cannot benchmark the baseline as a candidate");
  ensure(
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(runId),
    "Invalid benchmark run ID",
  );
  const { phase, config } = target;
  const candidate = checkedPath(dir, "measurements/" + runId + "/" + manifest);
  const report = compareFiles(config.baseline, candidate, config.policy);
  ensure(
    fingerprint(config, report.hashes) === config.lock,
    "Benchmark inputs changed",
  );
  ensure(
    report.baselineRevision === base &&
      report.candidateRevision === head &&
      report.candidateRunId === runId,
    "Stale benchmark evidence",
  );
  return { phase, runId, report };
}
export type BenchmarkProof = ReturnType<typeof evaluate>;

// Recalculate from the raw files before accepting a phase and on verify/export.
// This never launches a device, charges a model or trusts a cached pass bit.
export function verifyBenchmarks(
  dir: string,
  plan: Plan,
  index: number,
  head: string,
  proofs: BenchmarkProof[] = [],
) {
  const targets = phaseBenchmarks(plan, index);
  ensure(
    Array.isArray(proofs) && proofs.length === targets.length,
    "Missing benchmark proof",
  );
  for (const [i, target] of targets.entries()) {
    const proof = proofs[i]!;
    const result = evaluate(dir, target, plan.base, head, proof.runId);
    ensure(
      result.report.pass && digest(result) === digest(proof),
      "Invalid benchmark proof",
    );
  }
}

// Within one controller process, queue experiments on the same device.
// The optional filesystem lease continues to exclude other processes.
const devices = new Map<string, Promise<void>>();
export async function queuedMeasurement<T>(
  device: string,
  remaining: () => number,
  work: () => Promise<T>,
) {
  const previous = devices.get(device);
  let release!: () => void;
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  // An expired waiter may go away, but its successor must still wait for
  // the current owner before acquiring this device.
  const tail = previous ? previous.then(() => turn) : turn;
  devices.set(device, tail);
  void tail.then(() => {
    if (devices.get(device) === tail) devices.delete(device);
  });
  try {
    if (previous)
      await new Promise<void>((resolve, reject) => {
        const timer = setInterval(() => {
          try {
            remaining();
          } catch (e) {
            clearInterval(timer);
            reject(e);
          }
        }, 250);
        void previous.then(() => {
          clearInterval(timer);
          resolve();
        });
      });
    remaining();
    return await work();
  } finally {
    release();
  }
}

export async function measureCandidate(
  j: Journal,
  s: State,
  root: string,
  target: Target,
  env: Record<string, string>,
  remaining: () => number,
) {
  const device = validateBenchmark(target.config, s.repo, s.plan.base);
  return queuedMeasurement(device, remaining, () =>
    measureExclusive(j, s, root, target, env, remaining),
  );
}

async function measureExclusive(
  j: Journal,
  s: State,
  root: string,
  target: Target,
  env: Record<string, string>,
  remaining: () => number,
) {
  const { phase, config } = target;
  ensure(
    s.head !== s.plan.base,
    "Cannot benchmark the baseline as a candidate",
  );
  const device = validateBenchmark(config, s.repo, s.plan.base);
  validateExternalPaths(config, root);
  const runId = randomUUID();
  mkdirSync(checkedPath(j.dir, "measurements"), {
    recursive: true,
    mode: 0o700,
  });
  const out = checkedPath(j.dir, "measurements/" + runId);
  mkdirSync(out, { mode: 0o700 });
  const meta = { phase, head: s.head, runId, lock: config.lock };
  const timeout = remaining();
  j.save(s, "BENCHMARK_START", null, meta);
  try {
    const lease =
      config.deviceLockDir &&
      checkedPath(config.deviceLockDir, "gpu-" + hash(device) + ".lock");
    if (lease) {
      // Never steal another run's lock, even after a crash. A device may
      // still have outstanding work after the controller process died.
      writeFileSync(lease, runId, { flag: "wx", mode: 0o600, flush: true });
    }
    const result = await check(
      root,
      [process.execPath, config.runner, join(out, manifest), s.head, runId],
      timeout,
      env,
    );
    if (lease && result.ok) {
      ensure(readFileSync(lease, "utf8") === runId, "Device lease changed");
      unlinkSync(lease);
    }
    clean(root, s.head);
    if (!result.ok) {
      j.save(s, "BENCHMARK_EXIT", null, {
        ...meta,
        code: result.code,
        timedOut: result.timedOut,
      });
      throw Error(
        result.timedOut ? "Benchmark timed out" : "Benchmark runner failed",
      );
    }
    const proof = evaluate(j.dir, target, s.plan.base, s.head, runId);
    j.save(s, "BENCHMARK", null, proof);
    return proof;
  } catch (err) {
    j.save(s, "BENCHMARK_ERROR", null, {
      ...meta,
      reason: message(err).slice(-1200),
    });
    throw err;
  }
}

function validateExternalPaths(config: Benchmark, root: string) {
  if (config.deviceLockDir !== undefined) {
    const dir = config.deviceLockDir;
    ensure(
      realpathSync(dir) === dir && lstatSync(dir).isDirectory(),
      "Invalid device lock directory",
    );
    separate(root, dir);
  }
  for (const input of [config.runner, config.baseline, config.policy]) {
    ensure(
      isAbsolute(input) && resolve(input) === input,
      "Benchmark inputs must be canonical absolute paths",
    );
    separate(root, realpathSync(input));
  }
}
