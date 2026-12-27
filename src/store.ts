import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  digest,
  ensure,
  hash,
  validateReplan,
  type Plan,
  type Fork,
  type Advice,
  type Task,
} from "./domain.js";
import type { Lesson } from "./knowledge.js";

export type Status =
  | "READY"
  | "DONE"
  | "WAIT_EXTERNAL"
  | "WAIT_DECISION"
  | "EXHAUSTED";
export interface Decision {
  id: string;
  task: string;
  base: string;
  fork: Fork;
  rounds: number;
  extra: string[];
  status: "OPEN" | "ADOPTED" | "REVOKED" | "SUPERSEDED";
  advice?: Advice;
  commit?: string;
  reason?: string;
}
export interface Progress {
  status: Status;
  tries: number;
  faults?: number;
  reason?: string;
  decision?: string;
  commit?: string;
  redo?: boolean;
  // Downstream of a revoked decision: restore DONE when re-verification passes.
  reverify?: boolean;
  repairChecks?: string[][];
  // Module directories a regression repair may touch: every scope up to the
  // phase whose gate failed, since the regression can come from any commit.
  repairScope?: string[];
  // Last committed candidate, kept so a rejected attempt can be repaired
  // instead of restarting from the base commit.
  lastCandidate?: { sha: string; names: string[]; diff: string };
}
export interface ReplanRecord {
  phase: string;
  requester: string;
  tasks: Task[];
  at: string;
}
export interface State {
  version: 2;
  // Current plan, including tasks inserted by validated replans.
  plan: Plan;
  // Frozen snapshot of the plan approved by the owner.
  approvedPlan: Plan;
  replans: ReplanRecord[];
  repo: string;
  approval: string;
  mode: "live" | "offline";
  head: string;
  status: string;
  tasks: Record<string, Progress>;
  decisions: Decision[];
  repairs: { phase: string; task: string; proof: string; resolved?: string }[];
  stopped?: { status: string; reason?: string; at: string };
  lessons: Lesson[];
  phases: { id: string; head: string; proof: string }[];
  calls: number;
  deadline: number;
  prepared?: { task: string; base: string; next: string; proof: string };
}
export function initial(plan: Plan, repo: string, mode: State["mode"]): State {
  const approvedPlan = structuredClone(plan);
  return {
    version: 2,
    plan: structuredClone(plan),
    approvedPlan,
    replans: [],
    repo,
    approval: digest({ repo, plan: approvedPlan }),
    mode,
    head: plan.base,
    status: "READY",
    calls: 0,
    repairs: [],
    lessons: [],
    deadline: Date.now() + plan.limits.seconds * 1000,
    decisions: [],
    phases: [],
    tasks: Object.fromEntries(
      plan.phases.flatMap((p) =>
        p.tasks.map((t) => [t.id, { status: "READY", tries: 0 }]),
      ),
    ),
  };
}
// A separate SQLite lock keeps the writer exclusive while allowing read-only status queries.
// SQLite releases this transaction even on abnormal process termination.
export class Journal {
  db: DatabaseSync;
  private lock?: DatabaseSync;
  constructor(
    readonly dir: string,
    readonly readOnly = false,
  ) {
    const path = join(dir, "run.sqlite");
    if (!readOnly) {
      mkdirSync(join(dir, "objects"), { recursive: true, mode: 0o700 });
      this.lock = new DatabaseSync(join(dir, "writer.sqlite"));
      try {
        this.lock.exec("BEGIN IMMEDIATE");
      } catch {
        this.lock.close();
        throw Error("Another controller owns this run");
      }
    }
    this.db = new DatabaseSync(path, { readOnly });
    if (!readOnly)
      this.db.exec(`
   PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS snapshot(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS event(seq INTEGER PRIMARY KEY, at TEXT, kind TEXT, task TEXT, object TEXT, chain TEXT);
  `);
  }
  load(): State | undefined {
    const r = this.db.prepare("SELECT value FROM snapshot WHERE id=1").get();
    if (!r) return;
    const s = JSON.parse(String(r.value)) as State;
    ensure(
      s.version === 2 &&
        digest({ repo: s.repo, plan: s.approvedPlan }) === s.approval,
      "Invalid plan digest or state version",
    );
    const last = this.db
      .prepare("SELECT object FROM event ORDER BY seq DESC LIMIT 1")
      .get();
    ensure(
      last && this.read(String(last.object)).snapshot === digest(s),
      "Snapshot diverges from journal",
    );
    return s;
  }
  private put(data: unknown) {
    const bytes = JSON.stringify(data);
    const key = hash(bytes),
      path = join(this.dir, "objects", key);
    if (!existsSync(path))
      writeFileSync(path, bytes, { flag: "wx", mode: 0o600, flush: true });
    ensure(hash(readFileSync(path)) === key, "Corrupt object " + key);
    return key;
  }
  read(key: string): { snapshot: string; data: any } {
    ensure(/^[0-9a-f]{64}$/.test(key), "Bad object ID");
    const b = readFileSync(join(this.dir, "objects", key));
    ensure(hash(b) === key, "Evidence mismatch: " + key);
    return JSON.parse(b.toString());
  }
  save(
    s: State,
    kind: string,
    task: string | null = null,
    data: unknown = null,
  ) {
    const object = this.put({ snapshot: digest(s), data });
    const at = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prev =
        this.db
          .prepare("SELECT chain FROM event ORDER BY seq DESC LIMIT 1")
          .get()?.chain ?? "";
      this.db
        .prepare(
          "INSERT INTO event(at,kind,task,object,chain) VALUES(?,?,?,?,?)",
        )
        .run(at, kind, task, object, digest([prev, at, kind, task, object]));
      this.db
        .prepare("INSERT OR REPLACE INTO snapshot VALUES(1,?)")
        .run(JSON.stringify(s));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return object;
  }
  events() {
    return this.db.prepare("SELECT * FROM event ORDER BY seq").all();
  }
  hasSimulatedReplies() {
    return this.events().some(
      (row) =>
        row.kind === "REPLY" &&
        this.read(String(row.object)).data.usage?.simulated === true,
    );
  }
  verify() {
    const events = this.events();
    ensure(events.length, "Empty evidence");
    let prev = "";
    for (const e of events) {
      this.read(String(e.object));
      ensure(
        e.chain === digest([prev, e.at, e.kind, e.task, e.object]),
        "Event mismatch at " + e.seq,
      );
      prev = String(e.chain);
    }
    ensure(this.load(), "No state");
    return events.length;
  }
  close() {
    this.db.close();
    this.lock?.close();
  }
}
export function affected(s: State, id: string) {
  const d = s.decisions.find((d) => d.id === id);
  ensure(d, "Unknown decision");
  const phases = s.plan.phases;
  const n = phases.findIndex((p) => p.tasks.some((t) => t.id === d.task));
  ensure(n >= 0, "Missing originating phase");
  const tasks = phases.flatMap((p) => p.tasks);
  const impacted = new Set([d.task]);
  // Later phases depend on the previous phase exit. Revalidate all, rewrite only direct dependents.
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of tasks)
      if (!impacted.has(t.id) && t.dependsOn.some((x) => impacted.has(x))) {
        impacted.add(t.id);
        changed = true;
      }
  }
  return {
    index: n,
    tasks: [...impacted],
    recheck: phases.slice(n).map((p) => p.id),
  };
}
export function revoke(j: Journal, s: State, id: string, reason: string) {
  ensure(!s.prepared, "Recover pending integration before revocation");
  const d = s.decisions.find((d) => d.id === id);
  ensure(
    d && ["ADOPTED", "OPEN"].includes(d.status) && reason.trim(),
    "Need an active decision and a reason",
  );
  const scope = affected(s, id);
  for (const key of scope.tasks) {
    const previous = s.tasks[key]!;
    const other = s.decisions.find((x) => x.id === previous.decision);
    if (other) {
      other.status = other === d ? "REVOKED" : "SUPERSEDED";
      other.reason = reason;
    }
    if (key !== d.task && previous.status === "DONE")
      // Downstream tasks whose code is still integrated only need to pass
      // re-verification on the new integration head.
      s.tasks[key] = { status: "READY", tries: 0, reverify: true, reason };
    else s.tasks[key] = { status: "READY", tries: 0, redo: true, reason };
  }
  s.phases.splice(scope.index);
  s.status = "REPLAN";
  j.save(s, "REVOKE", d.task, { id, reason, scope });
  return scope;
}
function replayReplans(s: State, base: Plan): Plan {
  const plan = structuredClone(base);
  for (const r of s.replans) {
    const index = plan.phases.findIndex((p) => p.id === r.phase);
    ensure(index >= 0, "Replan phase missing: " + r.phase);
    const phase = plan.phases[index]!;
    const requester = phase.tasks.find((t) => t.id === r.requester);
    ensure(requester, "Replan requester missing: " + r.requester);
    const tasks = structuredClone(r.tasks);
    validateReplan(plan, index, r.requester, tasks);
    phase.tasks.push(...tasks.map((t) => structuredClone(t)));
    requester.dependsOn = [...requester.dependsOn, ...tasks.map((t) => t.id)];
  }
  return plan;
}
export function verifyPlanEvolution(s: State) {
  const replay = replayReplans(s, s.approvedPlan);
  ensure(
    digest(replay) === digest(s.plan),
    "Current plan is not a valid evolution of the approved plan",
  );
}
// Explicitly authorize additional phases or extend a budget without changing
// already reviewed targets or the original start time. Owner approval may
// re-route models or widen a phase scope.
export function extend(j: Journal, s: State, next: Plan, approval: string) {
  ensure(
    !s.prepared && digest({ repo: s.repo, plan: next }) === approval,
    "Approval mismatch",
  );
  const allowed = structuredClone(s.approvedPlan);
  for (const [i, p] of allowed.phases.entries()) {
    if (next.phases[i]?.authorized) p.authorized = true;
    // The owner may widen a phase module scope (a superset only): a narrower
    // or reordered scope would remove already reviewed write authority.
    const wider = next.phases[i]?.scope ?? [];
    const current = new Set(p.scope);
    ensure(
      [...current].every((d) => wider.includes(d)),
      "Scope narrowing unsupported",
    );
    p.scope = [...wider];
  }
  const extra = next.limits.seconds - s.approvedPlan.limits.seconds;
  // Resource limits may only widen: they never change targets, files, checks
  // or model routes, so raising them is not new authority over the project.
  for (const key of [
    "calls",
    "seconds",
    "maxContextBytes",
    "sessionTurns",
    "callSeconds",
    "checkSeconds",
    "runtimeRetries",
    "attempts",
    "repairs",
    "replans",
  ] as const)
    ensure(
      next.limits[key] >= s.approvedPlan.limits[key],
      "Budget decrease unsupported: " + key,
    );
  allowed.limits = { ...next.limits };
  // Owner approval also covers a model route change (e.g. metered Gemini to the
  // free DeepSeek flash for engineering work) and prompt-side guidance that
  // carries no write authority: intent, design, constraints and future.
  allowed.models = structuredClone(next.models);
  allowed.intent = next.intent;
  allowed.design = next.design;
  allowed.constraints = [...next.constraints];
  allowed.future = [...next.future];
  ensure(
    digest(allowed) === digest(next) && s.approval !== approval,
    "Only additional phase authorization and budget increases are allowed",
  );
  const evolved = replayReplans(s, next);
  const previous = s.approval;
  s.approvedPlan = structuredClone(next);
  s.plan = evolved;
  s.approval = approval;
  s.deadline += extra * 1000;
  j.save(s, "EXTEND", null, { previous, approval, next });
}
