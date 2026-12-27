import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { fixture, Offline } from "../examples/fixture.mjs";
import { run } from "../dist/controller.js";
import { parsePlan } from "../dist/domain.js";
import { pinBenchmark } from "../dist/benchmark.js";
import { indexRun, recall, withdraw } from "../dist/research/library.js";
import { advance, draft, prepare, status } from "../dist/research/study.js";
import { previewTrials } from "../dist/trials.js";

const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const cli = (...args) =>
  spawnSync(process.execPath, ["dist/research/cli.js", ...args], {
    encoding: "utf8",
    timeout: 10000,
  });
function setup(t, modify) {
  const f = fixture((p, root) => {
    p.phases.length = 1;
    p.phases[0].tasks.length = 1;
    p.phases[0].checks = [["node", "parse.test.mjs"]];
    p.models.routine = p.models.engineering = "deepseek/deepseek-v4-flash";
    modify?.(p, root);
  });
  t.after(f.cleanup);
  const spec = join(f.root, "spec.json");
  const dir = join(f.root, "study");
  const library = join(f.root, "library.sqlite");
  const config = {
    question: "Compare probe updates",
    template: "plan.json",
    materials: [
      { id: "paper", path: "paper.txt", from: 2, to: 2 },
      { id: "source", path: "kernel.hlsl" },
    ],
    limits: { calls: 3, seconds: 300, callSeconds: 10, maxContextBytes: 20000 },
  };
  writeFileSync(
    join(f.root, "paper.txt"),
    "private prelude\nUpdate probes in tiles\nprivate appendix",
  );
  writeFileSync(join(f.root, "kernel.hlsl"), "// Workgroup size 8");
  write(spec, config);
  return { f, spec, dir, library, config };
}
const refs = [
  { source: "paper", line: 2, quote: "Update probes" },
  { source: "source", line: 1, quote: "size 8" },
];
function response(req) {
  const stage = req.input.stage;
  if (stage === "extract")
    return {
      claims: [
        { claim: "Update in tiles", caveat: "size unknown", references: refs },
      ],
    };
  if (stage === "challenge")
    return {
      objections: [
        {
          objection: "may increase occupancy pressure",
          test: "measure bandwidth",
          references: refs,
        },
      ],
    };
  return {
    prototypes: ["A", "B"].map((id) => ({
      id,
      design: "experiment " + id,
      hypothesis: "lower GPU time",
      experiment: "repeat comparison",
      falsify: "image differs",
      references: refs,
    })),
  };
}

test("three bounded research rounds resume from pinned text and export only unapproved template edits", async (t) => {
  const { dir, spec, f } = setup(t);
  const prepared = cli("prepare", "--dir", dir, "--spec", spec);
  assert.equal(prepared.status, 0, prepared.stderr);
  const { approval } = JSON.parse(prepared.stdout);
  assert.doesNotMatch(prepared.stdout, /private/);
  assert.equal(cli("advance", "--dir", dir, "--approve", approval).status, 1);
  const rt = new Offline(response);
  await assert.rejects(advance(dir, "old", rt), /approval/);
  assert.equal((await advance(dir, approval, rt)).next, "challenge");
  writeFileSync(join(f.root, "paper.txt"), "replacement");
  writeFileSync(join(dir, "PAUSE"), "");
  assert.equal((await advance(dir, approval, rt)).calls, 1);
  unlinkSync(join(dir, "PAUSE"));
  const resume = new Offline(response);
  assert.equal((await advance(dir, approval, resume, 2)).done, true);
  assert.equal((await advance(dir, approval, resume)).calls, 3);
  assert.equal(resume.calls.length, 2);
  for (const [i, request] of [...rt.calls, ...resume.calls].entries()) {
    assert.equal(request.role, "research");
    assert.equal(request.workspace, undefined);
    assert.equal(request.grant, undefined);
    assert.equal(request.input.previous.length, i);
    assert.doesNotMatch(
      JSON.stringify(request),
      /private|replacement|parse.test.mjs/,
    );
  }
  const output = join(f.root, "draft.json");
  const result = cli(
    "draft",
    "--dir",
    dir,
    "--approve",
    approval,
    "--id",
    "B",
    "--output",
    output,
  );
  assert.equal(result.status, 0, result.stderr);
  const plan = parsePlan(JSON.parse(readFileSync(output, "utf8")));
  assert.match(plan.design, /experiment B/);
  const expected = structuredClone(f.plan);
  expected.phases[0].authorized = false;
  expected.design = plan.design;
  assert.deepEqual(plan, expected);
  const target = join(f.root, "trials");
  const batch = cli(
    "batch",
    "--dir",
    dir,
    "--approve",
    approval,
    "--output",
    target,
  );
  assert.equal(batch.status, 0, batch.stderr);
  const template = JSON.parse(readFileSync(join(target, "plan.json"), "utf8"));
  const variants = JSON.parse(readFileSync(join(target, "spec.json"), "utf8"));
  assert.throws(
    () => previewTrials(f.repo, f.dir, template, variants),
    /authorized/,
  );
  template.phases[0].authorized = true;
  const experiment = previewTrials(f.repo, f.dir, template, variants);
  assert.equal(experiment.trials.length, 2);
  assert.equal(experiment.trials[1].plan.design, plan.design);
  assert.notEqual(experiment.approval, approval);
  assert.throws(() => draft(dir, approval, "A", output), /EEXIST/);
  assert.throws(() => prepare(dir, spec), /EEXIST|Invalid material range/);
});

test("unverified citations and an injected authorization consume but never replenish budget", async (t) => {
  const { dir, spec } = setup(t);
  const { approval } = prepare(dir, spec);
  for (const override of [
    { line: 1 },
    { quote: "invented" },
    { source: "other" },
  ]) {
    const rt = new Offline(() => ({
      claims: [
        {
          claim: "a",
          caveat: "b",
          references: [{ ...refs[0], ...override }, refs[1]],
        },
      ],
    }));
    await assert.rejects(advance(dir, approval, rt), /Unverifiable/);
  }
  assert.equal(status(dir).calls, 3);
  await assert.rejects(
    advance(dir, approval, new Offline(response)),
    /call limit/,
  );
  assert.equal(status(dir).done, false);
  const dir2 = dir + "2";
  const second = prepare(dir2, spec);
  await assert.rejects(
    advance(
      dir2,
      second.approval,
      new Offline((req) => ({ ...response(req), authorized: true })),
    ),
    /authorized/,
  );
  assert.throws(
    () => draft(dir2, second.approval, "A", dir + "3"),
    /incomplete/,
  );
});

test("pre-debit prevents concurrent research, malformed journals and excessive context are blocked", async (t) => {
  const { dir, spec, config } = setup(t);
  const { approval } = prepare(dir, spec);
  const rt = new Offline(async (req) => {
    await assert.rejects(
      advance(dir, approval, new Offline(response)),
      /Interrupted/,
    );
    return response(req);
  });
  assert.equal((await advance(dir, approval, rt)).calls, 1);
  const db = new DatabaseSync(join(dir, "study.sqlite"));
  try {
    db.exec("UPDATE events SET value='{}' WHERE seq=2");
  } finally {
    db.close();
  }
  assert.throws(() => status(dir), /Broken/);
  config.limits.maxContextBytes = 4096;
  writeFileSync(join(dir, "big.txt"), "x".repeat(5000));
  config.materials.push({ id: "big", path: "study/big.txt" });
  write(spec, config);
  assert.throws(() => prepare(dir + "2", spec), /context limit/);
});

test("expiry before and after a logical call never admits a late reply", async (t) => {
  const { dir, spec } = setup(t);
  const s = prepare(dir, spec);
  const clock = t.mock.method(Date, "now", () => s.deadline - 2000);
  const rt = new Offline((req) => {
    clock.mock.mockImplementation(() => s.deadline + 1);
    return response(req);
  });
  await assert.rejects(advance(dir, s.approval, rt), /Late/);
  await assert.rejects(advance(dir, s.approval, rt), /deadline/);
  const result = status(dir);
  assert.equal(result.next, "extract");
  assert.equal(result.calls, 1);
  assert.equal(result.events.at(-1).category, "expired");
});

test("memory import rechecks journal, project, version, scope and device; revocation survives re-import", async (t) => {
  const hardware = { device: "test0", driver: "fixture", backend: "offline" };
  const { dir, spec, library, config, f } = setup(t, (p, root) => {
    const runner = join(root, "capture.mjs"),
      baseline = join(root, "base.json"),
      policy = join(root, "policy.json");
    const environment = {
      ...hardware,
      scene: "test",
      camera: "front",
      quality: "low",
      width: 1,
      height: 1,
      warmupFrames: 0,
      firstFrame: 0,
    };
    const image = "P6\n1 1\n255\nxyz";
    write(baseline, {
      revision: p.base,
      environment,
      mode: "benchmark",
      gpuMs: Array(5).fill(10),
      image: "pixel.ppm",
    });
    writeFileSync(join(root, "pixel.ppm"), image);
    write(policy, {
      minSamples: 5,
      minGpuGainPct: 10,
      maxP95RegressionPct: 0,
      maxNoisePct: 5,
      maxRmse: 0,
      maxAbs: 0,
    });
    writeFileSync(
      runner,
      [
        'import { writeFileSync } from "node:fs";',
        'import { dirname,join } from "node:path";',
        "const [out, revision,runId]=process.argv.slice(2);",
        "const environment=" + JSON.stringify(environment) + ";",
        'writeFileSync(join(dirname(out),"pixel.ppm"),' +
          JSON.stringify(image) +
          ");",
        'writeFileSync(out, JSON.stringify({revision,runId,environment,mode:"benchmark",image:"pixel.ppm",gpuMs:[8,8,8,8,8]}));',
      ].join("\n"),
    );
    p.phases[0].benchmark = pinBenchmark({
      runner,
      baseline,
      policy,
    }).benchmark;
  });
  f.init();
  assert.throws(() => indexRun(library, f.dir), /Only complete/);
  const state = await run(f.dir, new Offline(), "offline");
  assert.equal(state.status, "COMPLETE", state.stopped?.reason);
  assert.throws(
    () => indexRun(join(f.dir, "run.sqlite"), f.dir),
    /Expected a research library/,
  );
  const initial = indexRun(library, f.dir);
  const filter = {
    repo: f.repo,
    phase: "P1",
    revision: f.plan.base,
    mode: "offline",
    file: "parse.mjs",
    hardware,
  };
  const { matches } = recall(library, filter);
  assert.equal(matches.length, 2);
  assert.deepEqual(
    matches.map((m) => m.kind),
    ["decision", "experiment"],
  );
  const report = matches[1];
  assert.equal(report.timing.gpuGainPct, 20);
  assert.equal(report.source.head, state.head);
  for (const override of [
    { mode: "live" },
    { phase: "P2" },
    { repo: f.root },
    { revision: "0".repeat(40) },
    { file: "unrelated.cpp" },
  ]) {
    assert.equal(recall(library, { ...filter, ...override }).matches.length, 0);
  }
  for (const override of [
    undefined,
    { ...hardware, device: "other" },
    { ...hardware, driver: "changed" },
    { ...hardware, backend: "other" },
  ]) {
    assert.equal(
      recall(library, { ...filter, hardware: override }).matches.some(
        (m) => m.kind === "experiment",
      ),
      false,
    );
  }
  config.memory = { library, filter, ids: [report.id] };
  write(spec, config);
  const before = prepare(dir, spec);
  assert.equal(before.historicalHints[0].id, report.id);
  withdraw(library, report.id, "wrong fixture");
  await assert.rejects(
    advance(dir, before.approval, new Offline(response)),
    /withdrawn/,
  );
  assert.equal(status(dir).calls, 0);
  assert.deepEqual(indexRun(library, f.dir), initial);
  assert.equal(recall(library, filter).matches.length, 1);
  writeFileSync(
    join(f.dir, "measurements", report.runId, "pixel.ppm"),
    "P6\n1 1\n255\nAAA",
  );
  assert.deepEqual(recall(library, filter), {
    matches: [],
    stale: [initial.origin.stamp],
  });
  assert.throws(() => indexRun(library, f.dir), /benchmark proof/);
});
