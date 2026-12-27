import { existsSync, lstatSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { verify } from "../controller.js";
import { Journal } from "../store.js";
import { digest, ensure, hash } from "../domain.js";
import type { BenchmarkProof } from "../benchmark.js";

const label = z.string().trim().min(1).max(256);
export const filterSchema = z.strictObject({
  repo: z.string().min(1),
  phase: label,
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  mode: z.enum(["offline", "live"]),
  file: z.string().min(1).optional(),
  hardware: z
    .strictObject({ device: label, driver: label, backend: label })
    .optional(),
});
export type Filter = z.infer<typeof filterSchema>;

function extract(dir: string) {
  // One read snapshot for both verification and projection, with no REPLY,
  // command output, transcript or local paths copied into experiment summaries.
  const j = new Journal(realpathSync(dir), true);
  try {
    j.db.exec("BEGIN");
    ensure(
      verify(j).status === "COMPLETE",
      "Only complete, verified runs may be indexed",
    );
    const s = j.load()!;
    ensure(
      s.mode !== "live" || !j.hasSimulatedReplies(),
      "Simulated replies in a live journal cannot be indexed",
    );
    const project = hash(realpathSync(s.repo));
    const stamp = String(j.events().at(-1)!.chain);
    const origin = {
      project,
      mode: s.mode,
      approval: s.approval,
      base: s.plan.base,
      head: s.head,
      stamp,
    };
    const facts = s.phases.flatMap((phase, i) => {
      const p = s.plan.phases[i]!;
      const scope = [
        ...new Set([...p.scope, ...p.tasks.flatMap((t) => t.files)]),
      ];
      const proof = j.read(phase.proof).data;
      const records: BenchmarkProof[] = proof.benchmarks ?? [];
      const source = {
        ...origin,
        phase: phase.id,
        phaseRevision: phase.head,
        proof: phase.proof,
      };
      const decisions = s.decisions
        .filter(
          (d) =>
            d.status === "ADOPTED" &&
            d.commit &&
            p.tasks.some((t) => t.id === d.task) &&
            d.advice?.action === "choose",
        )
        .map((d) => ({
          source,
          kind: "decision" as const,
          scope: [...p.scope, ...p.tasks.find((t) => t.id === d.task)!.files],
          task: d.task,
          revision: d.commit,
          design: d.fork.options.find((o) => o.id === d.advice?.choice)!.design,
          reason: d.advice!.reason,
          revisit: d.advice!.revisit,
        }));
      const failures = s.lessons
        .filter((l) => l.kind === "failure" && l.phase === phase.id)
        .map((l) => ({
          source,
          kind: "failure" as const,
          scope: [...l.appliesTo.files, ...l.appliesTo.scope],
          task: l.task,
          title: l.title,
          reference: l.proof,
          // Failure text can include raw compiler diagnostics and secrets.
          // Keep it in the source run and expose only the reason category.
        }));
      const experiments = records.map(({ phase: target, runId, report }) => ({
        source,
        kind: "experiment" as const,
        scope,
        target,
        runId,
        environment: report.environment,
        timing: report.timing,
        quality: report.quality,
        hashes: report.hashes,
        policy: report.policy,
      }));
      return [...decisions, ...failures, ...experiments].map((fact) => ({
        id: digest(fact),
        ...fact,
      }));
    });
    return { origin, facts };
  } finally {
    j.close();
  }
}

// This is an index of owner-selected runs. The source Journal remains authoritative.
// A changed, missing, revoked or corrupt source is never recalled as a current fact.
function open(file: string, init = false) {
  const fresh = init && !existsSync(file);
  if (fresh) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  ensure(lstatSync(file).isFile(), "Invalid library");
  const db = new DatabaseSync(file);
  try {
    if (fresh)
      db.exec(`
    BEGIN IMMEDIATE;
    PRAGMA application_id=1330793547;
    CREATE TABLE IF NOT EXISTS runs(
      stamp TEXT PRIMARY KEY, project TEXT NOT NULL, dir TEXT NOT NULL, summary TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS withdrawn(
      id TEXT PRIMARY KEY, at TEXT NOT NULL, reason TEXT NOT NULL
    );
    COMMIT;
  `);
    ensure(
      db.prepare("PRAGMA application_id").get()?.application_id === 1330793547,
      "Expected a research library",
    );
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

export function indexRun(file: string, dir: string) {
  const run = extract(dir);
  const db = open(file, true);
  try {
    db.prepare(
      "INSERT INTO runs VALUES(?,?,?,?) ON CONFLICT(stamp) DO UPDATE SET dir=excluded.dir",
    ).run(
      run.origin.stamp,
      run.origin.project,
      realpathSync(dir),
      JSON.stringify(run.facts),
    );
    return { origin: run.origin, ids: run.facts.map((f) => f.id) };
  } finally {
    db.close();
  }
}

export function withdraw(file: string, id: string, reason: string) {
  ensure(
    /^[a-f0-9]{64}$/.test(id) && reason.trim() && reason.length <= 1000,
    "Invalid withdrawal",
  );
  const db = open(file);
  try {
    const row = db
      .prepare(
        "SELECT 1 FROM runs,json_each(runs.summary) AS e WHERE json_extract(e.value,'$.id')=? LIMIT 1",
      )
      .get(id);
    ensure(row, "No such fact");
    db.prepare("INSERT INTO withdrawn VALUES (?,?,?)").run(
      id,
      new Date().toISOString(),
      reason,
    );
    return { id, withdrawn: true };
  } finally {
    db.close();
  }
}

export function recall(file: string, filter: Filter) {
  const query = filterSchema.parse(filter);
  const db = open(file);
  try {
    const project = hash(realpathSync(query.repo));
    const rows = db
      .prepare(
        "SELECT stamp,dir,summary FROM runs WHERE project=? ORDER BY rowid DESC",
      )
      .all(project);
    const withdrawn = db.prepare("SELECT 1 FROM withdrawn WHERE id=?");
    const matches: ReturnType<typeof extract>["facts"] = [];
    const stale: string[] = [];
    for (const row of rows) {
      let run;
      try {
        run = extract(String(row.dir));
        ensure(
          run.origin.project === project &&
            run.origin.stamp === row.stamp &&
            JSON.stringify(run.facts) === row.summary,
          "Index is stale",
        );
      } catch {
        stale.push(String(row.stamp));
        continue;
      }
      for (const f of run.facts) {
        const src = f.source;
        if (
          src.mode !== query.mode ||
          src.phase !== query.phase ||
          ![src.base, src.phaseRevision, src.head].includes(query.revision)
        )
          continue;
        if (
          query.file &&
          !f.scope.some(
            (p) => p === query.file || query.file!.startsWith(p + "/"),
          )
        )
          continue;
        if (
          f.kind === "experiment" &&
          (!query.hardware ||
            query.hardware.device !== f.environment.device ||
            query.hardware.driver !== f.environment.driver ||
            query.hardware.backend !== f.environment.backend)
        )
          continue;
        if (!withdrawn.get(f.id)) matches.push(f);
      }
    }
    return { matches, stale };
  } finally {
    db.close();
  }
}
