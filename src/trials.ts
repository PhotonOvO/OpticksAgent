import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { digest, ensure, message, parsePlan, type Runtime } from "./domain.js";
import { create, run, verify } from "./controller.js";
import { Journal } from "./store.js";
import { git, separate } from "./workspace.js";
import { validateBenchmark, type BenchmarkProof } from "./benchmark.js";
import { validateQA } from "./qa.js";
import { orderReports } from "./verification/experiments.js";

const variants = z.strictObject({
  parallel: z.int().min(1).max(4),
  totalCalls: z.int().positive(),
  rankPhase: z.string().min(1).optional(),
  variants: z
    .array(
      z.strictObject({
        id: z
          .string()
          .regex(/^[a-z][a-z0-9_-]{0,31}$/)
          .refine((s) => !/^(aux|prn|con|nul|com\d|lpt\d)$/.test(s)),
        design: z.string().trim().min(1).max(8000),
      }),
    )
    .min(2)
    .max(8),
});

export function previewTrials(
  repo: string,
  dir: string,
  template: unknown,
  options: unknown,
) {
  const root = separate(repo, dir),
    plan = parsePlan(template),
    spec = variants.parse(options);
  ensure(
    plan.phases.every((p) => p.authorized),
    "All trial phases must be explicitly authorized",
  );
  ensure(
    git(root, "rev-parse", "--verify", plan.base + "^{commit}") === plan.base,
    "Unknown trial base",
  );
  ensure(
    plan.limits.calls <= Math.floor(spec.totalCalls / spec.variants.length),
    "Aggregate trial call limit exceeded",
  );
  ensure(
    new Set(spec.variants.map((v) => v.id)).size === spec.variants.length &&
      new Set(spec.variants.map((v) => v.design.toLowerCase())).size ===
        spec.variants.length,
    "Duplicate trial",
  );
  for (const p of plan.phases) {
    if (p.benchmark) validateBenchmark(p.benchmark, root, plan.base);
    if (p.qa) validateQA(p.qa, root);
  }
  const benchmark = plan.phases.find((p) => p.id === spec.rankPhase)?.benchmark;
  ensure(!spec.rankPhase || benchmark, "Ranking phase requires a benchmark");
  const trials = spec.variants.map(({ id, design }) => {
    const candidate = parsePlan({
      ...plan,
      design: plan.design + "\n" + design,
    });
    return {
      id,
      plan: candidate,
      approval: digest({ repo: root, plan: candidate }),
    };
  });
  const request = { repo: root, dir: resolve(dir), spec, trials };
  return { ...request, approval: digest(request) };
}

type Preview = ReturnType<typeof previewTrials>;
type TrialOutcome = {
  id: string;
  status: string;
  eligible: boolean;
  head?: string;
  calls?: number;
  measurement?: string;
  report?: BenchmarkProof["report"];
};
function inspect(
  batch: Preview,
  trial: Preview["trials"][number],
  mode: "live" | "offline",
): TrialOutcome {
  const dir = join(batch.dir, trial.id);
  const j = new Journal(dir, true);
  try {
    j.db.exec("BEGIN");
    verify(j);
    const s = j.load()!;
    ensure(
      s.mode === mode && s.approval === trial.approval && s.repo === batch.repo,
      "Trial identity changed",
    );
    ensure(mode !== "live" || !j.hasSimulatedReplies(), "Simulated live trial");
    const outcome = {
      id: trial.id,
      status: s.status,
      head: s.head,
      calls: s.calls,
    };
    if (s.status !== "COMPLETE" || s.head === s.plan.base)
      return { ...outcome, eligible: false };
    let measurement: string | undefined;
    let report: BenchmarkProof["report"] | undefined;
    if (batch.spec.rankPhase) {
      const gate = j.read(s.phases.at(-1)!.proof).data;
      const result = (gate.benchmarks as BenchmarkProof[]).find(
        (x) => x.phase === batch.spec.rankPhase,
      );
      ensure(
        result?.report.pass && result.report.candidateRevision === s.head,
        "Missing final measurement",
      );
      measurement = join(dir, "measurements", result.runId, "measurement.json");
      report = result.report;
    }
    return { ...outcome, eligible: true, measurement, report };
  } finally {
    j.close();
  }
}

export function assessTrials(batch: Preview, mode: "live" | "offline") {
  const entries = batch.trials.map((t): TrialOutcome => {
    try {
      return inspect(batch, t, mode);
    } catch {
      return { id: t.id, status: "UNVERIFIED", eligible: false };
    }
  });
  const eligible: BenchmarkProof["report"][] = [];
  for (const e of entries) if (e.report) eligible.push(e.report);
  const ranking = eligible.length
    ? orderReports(eligible[0]!, eligible)
    : undefined;
  const winner = ranking?.winner
    ? entries.find(
        (e) => "head" in e && e.eligible && e.head === ranking.winner,
      )?.id
    : undefined;
  return {
    approval: batch.approval,
    mode,
    entries,
    ranking,
    winner: winner ?? null,
    advisoryOnly: true,
  };
}

export async function runTrials(
  repo: string,
  dir: string,
  template: unknown,
  options: unknown,
  approval: string,
  mode: "live" | "offline",
  runtime: (id: string) => Runtime,
) {
  const batch = previewTrials(repo, dir, template, options);
  ensure(approval === batch.approval, "Trial batch approval mismatch");
  ensure(!existsSync(batch.dir), "Trials require a fresh directory");
  mkdirSync(batch.dir, { mode: 0o700 });
  const save = (name: string, result: unknown) =>
    writeFileSync(
      join(batch.dir, name),
      JSON.stringify(result, null, 2) + "\n",
      { flag: "wx", mode: 0o600, flush: true },
    );
  save("batch.json", batch);
  let cursor = 0;
  async function worker() {
    while (cursor < batch.trials.length) {
      const t = batch.trials[cursor++]!;
      const root = join(batch.dir, t.id);
      try {
        create(t.plan, batch.repo, root, mode, t.approval);
        await run(root, runtime(t.id), mode);
      } catch {
        // One failed workspace must never authorize a retry, overwrite a
        // sibling, or bypass evidence verification for the remaining trials.
        save(t.id + ".error.json", { id: t.id, status: "INTERRUPTED" });
      }
    }
  }
  await Promise.all(Array.from({ length: batch.spec.parallel }, worker));
  const report = assessTrials(batch, mode);
  save("results.json", report);
  return report;
}
async function main() {
  const str = { type: "string" } as const;
  const { positionals, values: v } = parseArgs({
    allowPositionals: true,
    options: {
      repo: str,
      state: str,
      plan: str,
      spec: str,
      approve: str,
      live: { type: "boolean" },
    },
  });
  const cmd = positionals[0];
  ensure(
    v.repo &&
      v.state &&
      v.plan &&
      v.spec &&
      positionals.length === 1 &&
      ["plan", "run", "verify"].includes(cmd ?? ""),
    "trials.js plan|run|verify --repo DIR --state DIR --plan FILE --spec FILE [--live --approve HASH]",
  );
  const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
  const plan = read(v.plan),
    spec = read(v.spec);
  const batch = previewTrials(v.repo, v.state, plan, spec);
  if (cmd === "plan") return console.log(JSON.stringify(batch, null, 2));
  ensure(v.approve === batch.approval, "Trial batch approval mismatch");
  let report;
  if (cmd === "verify") report = assessTrials(batch, "live");
  else {
    ensure(v.live, "Actual trial execution requires --live");
    const { LiveRuntime } = await import("./runtime/live.js");
    report = await runTrials(
      v.repo,
      v.state,
      plan,
      spec,
      v.approve,
      "live",
      () => new LiveRuntime(),
    );
  }
  console.log(JSON.stringify(report, null, 2));
  if (
    report.entries.some((e) => !e.eligible) ||
    (batch.spec.rankPhase && !report.winner)
  )
    process.exitCode = 2;
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)
  main().catch((e) => {
    console.error(message(e));
    process.exitCode = 1;
  });
