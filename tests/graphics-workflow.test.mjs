import test from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fixture, Offline, respond } from "../examples/fixture.mjs";
import { diagnostic } from "../packages/pi-opticks/graphics/diagnostic.mjs";
import { parsePlan, digest, hash } from "../dist/domain.js";
import { create, run, verify } from "../dist/controller.js";
import { Journal } from "../dist/store.js";
import { pinBenchmark, queuedMeasurement } from "../dist/benchmark.js";
import { previewTrials, runTrials, assessTrials } from "../dist/trials.js";

test("a paused device waiter exits promptly without allowing a successor to bypass the owner", async () => {
  let done;
  const held = new Promise((resolve) => {
    done = resolve;
  });
  const owner = queuedMeasurement(
    "shared",
    () => 1000,
    () => held,
  );
  const second = queuedMeasurement(
    "shared",
    () => {
      throw Error("PAUSED");
    },
    async () => assert.fail("paused waiter started"),
  );
  let started = false;
  const third = queuedMeasurement(
    "shared",
    () => 1000,
    async () => {
      started = true;
    },
  );
  try {
    await assert.rejects(second, /PAUSED/);
    assert.equal(started, false);
  } finally {
    done();
  }
  await Promise.all([owner, third]);
  assert.equal(started, true);
});

const cli = (...args) =>
  spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8" });
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const inspect = (f, fn) => {
  const j = new Journal(f.dir, true);
  try {
    return fn(j);
  } finally {
    j.close();
  }
};

// An isolated file fixture exercises the runner protocol, not a GPU benchmark.
function scenario(t, mode = "pass") {
  const f = fixture((p, dir) => {
    p.phases.length = 1;
    const phase = p.phases[0];
    phase.tasks = [phase.tasks[1]];
    phase.checks = [["node", "label.test.mjs"]];
    const runner = join(dir, "instrument.mjs");
    const baseline = join(dir, "baseline.json");
    const policy = join(dir, "thresholds.json");
    const environment = {
      device: "fixture-1",
      driver: "1",
      backend: "fixture",
      scene: "cube",
      camera: "front",
      quality: "high",
      width: 1,
      height: 1,
      warmupFrames: 1,
      firstFrame: 1,
    };
    const pixel = Buffer.concat([
      Buffer.from("P6\n1 1\n255\n"),
      Buffer.from([0, 0, 0]),
    ]);
    writeFileSync(join(dir, "frame.ppm"), pixel);
    const measurement = {
      revision: p.base,
      mode: "benchmark",
      environment,
      gpuMs: Array(5).fill(10),
      image: "frame.ppm",
    };
    write(baseline, measurement);
    write(policy, {
      minSamples: 5,
      minGpuGainPct: 10,
      maxP95RegressionPct: 0,
      maxNoisePct: 10,
      maxRmse: 0,
      maxAbs: 0,
    });
    writeFileSync(
      runner,
      `
      import { readFileSync, writeFileSync } from "node:fs";
      import { dirname, join } from "node:path";
      import { execFileSync } from "node:child_process";
      const [output, revision, runId] = process.argv.slice(2);
      if (execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim() !== revision) process.exit(12);
      const data = ${JSON.stringify(measurement)};
      const mode = ${JSON.stringify(mode)};
      if (mode === "crash") process.exit(7);
      if (mode !== "wrongRevision") data.revision = revision;
      data.runId = mode === "stale" ? "old" : runId;
      data.gpuMs.fill(7);
      if (mode === "trials") {
        const input = readFileSync("label.mjs","utf8");
        data.gpuMs.fill(input.includes("variant b") ? 6 : 8);
        await new Promise(r=>setTimeout(r,120));
      }
      const bytes = Buffer.from(${JSON.stringify([...pixel])});
      if (mode === "repair" && !readFileSync("label.mjs","utf8").includes("repaired")) bytes[bytes.length - 1] = 255;
      writeFileSync(join(dirname(output), data.image), bytes);
      writeFileSync(output,JSON.stringify(data));
    `,
    );
    phase.benchmark = pinBenchmark({ runner, baseline, policy }).benchmark;
  });
  t.after(f.cleanup);
  return f;
}

test("parallel design trials freeze authority, isolate writes and rank independently verified heads", async (t) => {
  const f = scenario(t, "trials");
  const locks = join(f.root, "locks");
  mkdirSync(locks);
  f.plan.phases[0].benchmark.deviceLockDir = locks;
  const options = {
    parallel: 2,
    totalCalls: 48,
    rankPhase: "P1",
    variants: [
      { id: "alpha", design: "variant a" },
      { id: "beta", design: "variant b" },
    ],
  };
  const preview = previewTrials(f.repo, f.dir, f.plan, options);
  assert.throws(
    () => previewTrials(f.repo, f.dir, f.plan, { ...options, totalCalls: 47 }),
    /Aggregate/,
  );
  assert.throws(
    () =>
      previewTrials(f.repo, f.dir, f.plan, {
        ...options,
        variants: [options.variants[0], options.variants[0]],
      }),
    /Duplicate/,
  );
  await assert.rejects(
    runTrials(
      f.repo,
      f.dir,
      f.plan,
      { ...options, parallel: 1 },
      preview.approval,
      "offline",
      () => new Offline(),
    ),
    /approval/,
  );
  assert.equal(existsSync(f.dir), false);
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const workspaces = new Set();
  const timeout = setTimeout(() => release(), 15000);
  let met = false;
  t.after(() => clearTimeout(timeout));
  const report = await runTrials(
    f.repo,
    f.dir,
    f.plan,
    options,
    preview.approval,
    "offline",
    (id) =>
      new Offline(async (req) => {
        const result = respond(req);
        if (req.role === "engineer") {
          workspaces.add(req.workspace);
          if (workspaces.size === 2) {
            met = true;
            release();
          }
          await barrier;
          assert.ok(met);
          assert.ok(
            req.input.design.endsWith(
              id === "alpha" ? "variant a" : "variant b",
            ),
          );
          result.changes[0].content +=
            "// " + req.input.design.split("\n").at(-1) + "\n";
        }
        return result;
      }),
  );
  assert.equal(report.winner, "beta", JSON.stringify(report.entries));
  assert.equal(report.ranking.ranking.length, 2);
  assert.equal(workspaces.size, 2);
  assert.equal(existsSync(join(f.repo, "label.mjs")), false);
  assert.deepEqual(readdirSync(locks), []);
  const measurement = report.entries[1].measurement;
  write(measurement, { ...json(measurement), runId: "other" });
  const rechecked = assessTrials(preview, "offline");
  assert.equal(rechecked.entries[1].status, "UNVERIFIED");
  assert.equal(rechecked.winner, "alpha");
  await assert.rejects(
    runTrials(
      f.repo,
      f.dir,
      f.plan,
      options,
      preview.approval,
      "offline",
      () => new Offline(),
    ),
    /fresh/,
  );
});

test("a live trial cannot claim an eligible candidate from simulated replies", async (t) => {
  const f = scenario(t);
  const options = {
    parallel: 2,
    totalCalls: 48,
    variants: [
      { id: "a", design: "first" },
      { id: "b", design: "second" },
    ],
  };
  const batch = previewTrials(f.repo, f.dir, f.plan, options);
  const runDir = join(f.dir, "a");
  mkdirSync(f.dir);
  const trial = batch.trials[0];
  create(trial.plan, f.repo, runDir, "live", trial.approval);
  const state = await run(runDir, new Offline(), "live");
  assert.equal(state.status, "COMPLETE");
  const report = assessTrials(batch, "live");
  assert.equal(report.entries[0].status, "UNVERIFIED");
  assert.equal(report.entries[0].eligible, false);
  assert.equal(report.winner, null);
});

test("Pi diagnostic -> draft -> approved task -> independent benchmark -> verified export", async (t) => {
  const f = scenario(t);
  const diag = diagnostic(
    {
      adapter: "renderdoc",
      api: "Vulkan",
      sha256: "a".repeat(64),
      passes: [{ name: "Surface", begin: 1, end: 7 }],
      signals: { samples: [{ eid: 3, entry: "mainPS", bindings: ["Albedo"] }] },
    },
    f.plan.base,
    [{ symbol: "mainPS", path: "src/light.hlsl", line: 2 }],
  );
  const input = join(f.root, "diagnostic.json");
  const draft = join(f.root, "draft.json");
  write(input, diag);
  const options = [
    "attach",
    "--plan",
    join(f.root, "plan.json"),
    "--id",
    "P1",
    "--input",
    input,
    "--output",
    draft,
  ];
  const attach = cli(...options);
  assert.equal(attach.status, 0, attach.stderr);
  assert.equal(cli(...options).status, 1);
  const plan = parsePlan(json(draft));
  const spec = plan.phases[0].benchmark;
  const locked = cli(
    "benchmark-lock",
    "--runner",
    spec.runner,
    "--policy",
    spec.policy,
    "--baseline",
    spec.baseline,
  );
  assert.equal(locked.status, 0, locked.stderr);
  assert.deepEqual(JSON.parse(locked.stdout), {
    base: plan.base,
    device: "fixture-1",
    benchmark: spec,
  });
  assert.throws(
    () =>
      create(
        plan,
        f.repo,
        f.dir,
        "offline",
        digest({ repo: f.repo, plan: f.plan }),
      ),
    /Approval/,
  );
  create(plan, f.repo, f.dir, "offline", digest({ repo: f.repo, plan }));
  const rt = new Offline();
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE", s.stopped?.reason);
  const req = rt.calls.find((r) => r.role === "engineer");
  assert.deepEqual(req.input.phase.gpuDiagnostic.frame, diag);
  assert.deepEqual(req.grant.files, ["label.mjs"]);
  assert.deepEqual(req.grant.scope, []);
  assert.equal(existsSync(join(f.repo, "label.mjs")), false);
  const report = rt.calls.find((r) => r.role === "phase").input.benchmarks[0];
  const history = cli("benchmarks", "--state", f.dir);
  assert.equal(history.status, 0, history.stderr);
  assert.equal(JSON.parse(history.stdout).attempts.at(-1).runId, report.runId);
  assert.equal(report.report.candidateRevision, s.head);
  assert.equal(report.report.timing.gpuGainPct, 30);
  assert.equal(cli("export", "--state", f.dir).status, 0);
  const candidate = join(
    f.dir,
    "measurements",
    report.runId,
    "measurement.json",
  );
  const compare = () =>
    cli(
      "compare",
      "--baseline",
      spec.baseline,
      "--candidate",
      candidate,
      "--policy",
      spec.policy,
    );
  assert.equal(compare().status, 0);
  const rank = cli(
    "rank",
    "--baseline",
    spec.baseline,
    "--candidate",
    candidate,
    "--candidate",
    spec.baseline,
    "--policy",
    spec.policy,
  );
  assert.equal(rank.status, 0, rank.stderr);
  assert.equal(JSON.parse(rank.stdout).winner, s.head);
  write(candidate, { ...json(candidate), gpuMs: [12, 12, 12, 12, 12] });
  assert.equal(compare().status, 2);
  assert.throws(() => inspect(f, verify), /Invalid benchmark proof/);
  assert.equal(cli("export", "--state", f.dir).status, 1);
});

test("a green baseline cannot be counted as an optimization candidate", async (t) => {
  const f = scenario(t);
  f.plan.phases[0].tasks[0].checks = [["node", "--version"]];
  f.plan.phases[0].checks = [["node", "--version"]];
  f.init();
  const rt = new Offline();
  const result = await run(f.dir, rt, "offline");
  assert.equal(result.status, "GATE_FAILED");
  assert.match(result.stopped.reason, /baseline as a candidate/);
  assert.equal(rt.calls.length, 0);
  assert.equal(existsSync(join(f.dir, "measurements")), false);
});

test("diagnostic cannot authorize changes, supply verdicts, escape the repo or target another base", (t) => {
  const f = scenario(t);
  const entry = { symbol: "mainPS", path: "engine/a.hlsl", line: 1 };
  const diag = diagnostic(
    {
      adapter: "gpudebug",
      api: "Metal",
      passes: [{ name: "mainPS", begin: 0, end: 1 }],
      sha256: "1".repeat(64),
    },
    f.plan.base,
    [entry],
  );
  for (const override of [
    { authorized: true },
    { checks: [] },
    { pass: true },
    { revision: "0".repeat(40) },
    { locations: [{ ...entry, path: "../private.txt" }] },
    { locations: [{ ...entry, symbol: "unrelated" }] },
  ]) {
    const plan = structuredClone(f.plan);
    plan.phases[0].diagnostic = { ...diag, ...override };
    assert.throws(() => parsePlan(plan));
  }
});

test("a faster candidate with a wrong pixel must be repaired and measured again", async (t) => {
  const f = scenario(t, "repair");
  const leaseDir = join(f.root, "leases");
  mkdirSync(leaseDir);
  f.plan.phases[0].benchmark.deviceLockDir = leaseDir;
  f.init();
  const rt = new Offline((r) => {
    const out = respond(r);
    if (r.role === "engineer" && r.input.lastFailure?.includes("rmse"))
      out.changes[0].content += "// repaired\n";
    return out;
  });
  const state = await run(f.dir, rt, "offline");
  assert.equal(state.status, "COMPLETE", state.stopped?.reason);
  assert.deepEqual(readdirSync(leaseDir), []);
  assert.equal(state.repairs.length, 1);
  assert.equal(state.repairs[0].resolved, state.head);
  const rows = inspect(f, (j) =>
    j
      .events()
      .filter((e) => e.kind === "BENCHMARK")
      .map((e) => j.read(e.object).data),
  );
  assert.deepEqual(
    rows.map((p) => p.report.pass),
    [false, true],
  );
  assert.notEqual(rows[0].runId, rows[1].runId);
  assert.notEqual(
    rows[0].report.candidateRevision,
    rows[1].report.candidateRevision,
  );
  assert.equal(rt.calls.filter((r) => r.role === "phase").length, 1);
  await run(f.dir, new Offline(), "offline");
  assert.equal(readdirSync(join(f.dir, "measurements")).length, 2);
});

test("a device already reserved by another controller remains untouched", async (t) => {
  const f = scenario(t);
  const dir = join(f.root, "leases");
  mkdirSync(dir);
  const lease = join(dir, "gpu-" + hash("fixture-1") + ".lock");
  writeFileSync(lease, "another run");
  f.plan.phases[0].benchmark.deviceLockDir = dir;
  f.init();
  const state = await run(f.dir, new Offline(), "offline");
  assert.equal(state.status, "GATE_FAILED");
  assert.equal(readFileSync(lease, "utf8"), "another run");
  assert.equal(
    inspect(f, (j) => j.events().filter((e) => e.kind === "BENCHMARK").length),
    0,
  );
});

for (const mode of ["wrongRevision", "stale", "crash"]) {
  test(
    "invalid verifier result blocks phase approval without autonomous edits: " +
      mode,
    async (t) => {
      const f = scenario(t, mode);
      f.init();
      const rt = new Offline();
      const s = await run(f.dir, rt, "offline");
      assert.equal(s.status, "GATE_FAILED");
      assert.equal(s.repairs.length, 0);
      assert.equal(
        rt.calls.some((r) => r.role === "phase"),
        false,
      );
      assert.equal(s.phases.length, 0);
      assert.ok(
        inspect(f, (j) => j.events().some((e) => e.kind === "BENCHMARK_ERROR")),
      );
      assert.equal(cli("export", "--state", f.dir).status, 1);
    },
  );
}

test("changes to the approved wrapper, threshold, manifest or reference pixels block creation", (t) => {
  const f = scenario(t);
  const { runner, baseline, policy } = f.plan.phases[0].benchmark;
  for (const path of [runner, baseline, policy, join(f.root, "frame.ppm")]) {
    const bytes = readFileSync(path);
    const changed = path.endsWith(".ppm")
      ? Buffer.from(bytes)
      : Buffer.concat([bytes, Buffer.from(" ")]);
    if (path.endsWith(".ppm")) changed[changed.length - 1] ^= 1;
    writeFileSync(path, changed);
    assert.throws(() => f.init(), /lock/);
    writeFileSync(path, bytes);
  }
  assert.equal(existsSync(f.dir), false);
});
