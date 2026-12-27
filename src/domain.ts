import { z } from "zod";
import { createHash } from "node:crypto";

export const PI_FREE = "deepseek/deepseek-v4-flash";
export const PI_PAID = "gemini/gemini-4-neon";
const executionModel = z.enum([PI_FREE, PI_PAID, "gpt-6.3-astra"]);

export const hash = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");
export const digest = (v: unknown) => hash(JSON.stringify(v));
export function ensure(ok: unknown, msg: string): asserts ok {
  if (!ok) throw Error(msg);
}
export const message = (e: unknown) =>
  e instanceof Error ? e.message : String(e);

// Operational faults (transport, malformed model output, timeouts) are retried
// independently and never recorded as engineering lessons.
export type FaultKind = "network" | "format" | "timeout" | "transport";
export class OperationalError extends Error {
  constructor(
    readonly fault: FaultKind,
    msg: string,
  ) {
    super(msg);
    this.name = "OperationalError";
  }
}
export const operational = (fault: FaultKind, msg: string) =>
  new OperationalError(fault, msg);
export const isOperational = (e: unknown): e is OperationalError =>
  e instanceof OperationalError;
export function parseReply<T>(
  schema: { parse(data: unknown): T },
  data: unknown,
): T {
  try {
    return schema.parse(data);
  } catch (e) {
    if (e instanceof z.ZodError)
      throw operational("format", "Invalid structured response: " + e.message);
    throw e;
  }
}

const text = z.string().trim().min(1).max(8000);
const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const path = z
  .string()
  .regex(/^[a-zA-Z0-9_. /@-]+$/)
  .max(280)
  .refine(
    (p) =>
      p
        .split("/")
        .every(
          (s) =>
            s.trim() === s &&
            !!s &&
            ![".", "..", ".git"].includes(s.toLowerCase()) &&
            !s.endsWith("."),
        ),
    "Unsafe relative path",
  );
const check = z.array(z.string().min(1)).min(1);
const task = z.strictObject({
  id,
  title: text,
  dependsOn: z.array(id).default([]),
  files: z.array(path).default([]),
  context: z.array(path).default([]),
  additionalSources: z.array(path).default([]),
  decision: z.enum(["auto", "required"]).default("auto"),
  checks: z.array(check).min(1),
  external: check.optional(),
  // Conventional-commit message for the hosted commit: first line subject,
  // remaining lines body. No task, decision or phase identifiers belong here.
  commit: text.optional(),
});
export const taskSchema = task;
// A capture is untrusted context for an approved phase. It cannot introduce
// tools, checks, file grants, or a verdict. Keep in sync with Pi diagnostic.mjs.
const gpuLabel = z.string().regex(/^[A-Za-z0-9_. -]{0,80}$/);
const index = z.int().nonnegative();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const diagnosticSchema = z.strictObject({
  kind: z.literal("opticks.gpu-diagnostic.v1"),
  revision: sha,
  match: z.literal("declared-match"),
  sha256,
  adapter: z.enum(["renderdoc", "gpudebug", "xctrace", "metalperftrace"]),
  api: gpuLabel.min(1).refine((s) => s.trim().length > 0),
  passes: z.array(z.strictObject({
    name: gpuLabel, begin: index, end: index,
  }).refine((p) => p.end >= p.begin)).max(32),
  dependencies: z.array(z.strictObject({
    from: index, to: index, resources: z.array(z.int().positive()).min(1).max(8),
  })).max(12).optional(),
  events: z.array(z.strictObject({
    eid: index, entry: gpuLabel, bindings: z.array(gpuLabel).max(8),
  })).max(16),
  locations: z.array(z.strictObject({
    symbol: z.string().regex(/^[A-Za-z_]\w{5,79}$/),
    path: path.refine((s) => /^[A-Za-z0-9_./-]{1,200}$/.test(s)),
    line: z.int().positive(),
  })).max(12),
}).refine((value) => {
  const symbols = new Set([
    ...value.passes.map((p) => p.name),
    ...value.events.flatMap((e) => [e.entry, ...e.bindings]),
  ]);
  return value.passes.length + value.events.length > 0 &&
    (value.dependencies ?? []).every((e) => e.from < e.to && e.to < value.passes.length) &&
    value.locations.every((l) => symbols.has(l.symbol)) &&
    Buffer.byteLength(JSON.stringify(value)) <= 24 * 1024;
});
export const benchmarkSchema = z.strictObject({
  runner: text,
  baseline: text,
  policy: text,
  lock: sha256,
  deviceLockDir: text.optional(),
});
export type Benchmark = z.infer<typeof benchmarkSchema>;
// A QA model may propose test vectors. Only an owner can choose the
// executable, change the phase, or authorize a new plan.
export const qaVectors = z.strictObject({
  cases: z.array(z.strictObject({
    id,
    purpose: z.string().trim().min(1).max(320),
    input: z.string().max(2048),
    expected: z.string().max(2048),
  })).min(1).max(32),
}).refine(({cases}) => new Set(cases.map(c => c.id)).size === cases.length &&
  new Set(cases.map(c => c.input)).size === cases.length &&
  cases.every(c => Buffer.byteLength(JSON.stringify(c)) <= 8192),
  "QA vectors must be distinct and bounded");
export const qaSchema = z.strictObject({
  driver: text,
  sha256,
  vectors: qaVectors,
});
const phase = z.strictObject({
  id,
  goal: text,
  authorized: z.boolean(),
  diagnostic: diagnosticSchema.optional(),
  benchmark: benchmarkSchema.optional(),
  qa: qaSchema.optional(),
  // Module directories authorized for business refactoring and new files.
  scope: z.array(path).default([]),
  tasks: z.array(task).min(1),
  checks: z.array(check).min(1),
});
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
export const envGroupNames = ["base", "path", "locale", "temp"] as const;
export const environmentSchema = z.strictObject({
  groups: z.array(z.enum(envGroupNames)).default([...envGroupNames]),
  allow: z.array(envName).default([]),
});
export type EnvironmentConfig = z.infer<typeof environmentSchema>;
export const PlanSchema = z.strictObject({
  version: z.literal(1),
  base: sha,
  intent: text,
  constraints: z.array(text),
  design: text,
  future: z.array(text).default([]),
  // Explicit protected patterns (acceptance tests, build/policy configuration).
  protected: z.array(path).default([]),
  // Large local repositories can share the source object database.
  repository: z.enum(["isolated", "shared"]).default("isolated"),
  environment: environmentSchema.default({
    groups: [...envGroupNames],
    allow: [],
  }),
  phases: z.array(phase).min(1),
  limits: z.strictObject({
    calls: z.int().positive(),
    seconds: z.int().positive().max(604800),
    repairs: z.int().min(0).max(3).default(1),
    attempts: z.int().min(1).max(8).default(3),
    runtimeRetries: z.int().min(0).max(5).default(2),
    replans: z.int().min(0).max(5).default(2),
    sessionTurns: z.int().positive().max(200).default(24),
    callSeconds: z.int().positive().max(3600).default(300),
    checkSeconds: z.int().positive().max(3600).default(120),
    maxContextBytes: z.int().min(2048).max(600000).default(96000),
  }),
  models: z.strictObject({
    routine: executionModel,
    engineering: executionModel,
    strategic: z.enum(["gpt-6.3-astra", PI_PAID]),
  }),
});
export type Plan = z.infer<typeof PlanSchema>;
export type Task = z.infer<typeof task>;
export type Phase = Plan["phases"][number];

// Paths that are never writable unless a stricter host policy allows them.
export const defaultProtected = [
  ".git",
  ".github/**",
  ".gitlab-ci.yml",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "plan.json",
];
export function protectedPatterns(plan: Pick<Plan, "protected">): string[] {
  return [...defaultProtected, ...plan.protected];
}
export function lockedInputs(plan: Plan): string[] {
  const out = new Set<string>();
  for (const cmd of plan.phases.flatMap((x) => [
    ...x.checks,
    ...x.tasks.flatMap((t) => [
      ...t.checks,
      ...(t.external ? [t.external] : []),
    ]),
  ]))
    for (const arg of cmd) {
      if (cmd[0] === "node" && cmd[1] === "--check") continue;
      out.add(arg.replace(/^\.\//, "").toLowerCase());
    }
  return [...out];
}
// Glob matcher supporting *, ** and ?. A pattern without wildcards also
// covers every file below that directory.
export function matchesPattern(pattern: string, file: string) {
  const p = pattern.replace(/^\.\//, "").toLowerCase();
  const f = file.replace(/^\.\//, "").toLowerCase();
  if (!/[*?]/.test(p)) return f === p || f.startsWith(p + "/");
  const re = new RegExp(
    "^" +
      p
        .split("**")
        .map((seg) =>
          seg
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, "[^/]*")
            .replace(/\?/g, "[^/]"),
        )
        .join(".*") +
      "$",
  );
  return re.test(f);
}
export interface WriteGrant {
  files: string[];
  scope: string[];
  protected: string[];
  locked: string[];
}
export function grantFor(plan: Plan, p: Phase, t: Task): WriteGrant {
  return {
    files: [...t.files],
    scope: [...p.scope],
    protected: protectedPatterns(plan),
    locked: lockedInputs(plan),
  };
}
export function relativePathSafe(file: string) {
  const parts = file.replace(/^\.\//, "").split("/");
  return (
    parts.length > 0 &&
    parts.every(
      (s) =>
        s &&
        s.trim() === s &&
        !["..", ".git"].includes(s.toLowerCase()) &&
        !s.includes("\\"),
    )
  );
}
// Returns the denial reason, or undefined when the path may be written.
export function writeDenial(grant: WriteGrant, file: string) {
  const f = file.replace(/^\.\//, "");
  if (!relativePathSafe(f)) return "Invalid path " + file;
  const listed = grant.files.some((x) => x.toLowerCase() === f.toLowerCase());
  const inScope = grant.scope.some(
    (d) =>
      f.toLowerCase() === d.toLowerCase() ||
      f.toLowerCase().startsWith(d.toLowerCase() + "/"),
  );
  if (!listed && !inScope) return "Undeclared write " + file;
  if (grant.protected.some((p) => matchesPattern(p, f)))
    return "Protected path " + file;
  if (grant.locked.some((p) => matchesPattern(p, f)))
    return "Protected check input " + file;
  return undefined;
}
export function parsePlan(data: unknown) {
  const p = PlanSchema.parse(data);
  const locked = lockedInputs(p);
  const guarded = protectedPatterns(p);
  const seen = new Set<string>(),
    phases = new Set<string>();
  for (const phase of p.phases) {
    ensure(
      !phase.diagnostic || phase.diagnostic.revision === p.base,
      "Capture revision must match the approved base",
    );
    ensure(!phases.has(phase.id), "Duplicate phase " + phase.id);
    phases.add(phase.id);
    ensure(
      new Set(phase.scope.map((s) => s.toLowerCase())).size ===
        phase.scope.length,
      "Duplicate module scope",
    );
    const pending = [...phase.tasks];
    while (pending.length) {
      const i = pending.findIndex((t) => t.dependsOn.every((d) => seen.has(d)));
      ensure(i >= 0, "Cyclic, missing or forward dependency in " + phase.id);
      const t = pending.splice(i, 1)[0]!;
      ensure(
        !seen.has(t.id) && !Object.hasOwn(Object.prototype, t.id),
        "Duplicate or reserved task " + t.id,
      );
      ensure(
        new Set(t.files.map((f) => f.toLowerCase())).size === t.files.length,
        "Duplicate output paths",
      );
      ensure(
        t.files.length > 0 || phase.scope.length > 0,
        "Task needs explicit files or a phase module scope: " + t.id,
      );
      ensure(
        t.files.every(
          (file) =>
            !locked.some((l) => matchesPattern(l, file)) &&
            !guarded.some((g) => matchesPattern(g, file)),
        ),
        "Check inputs and protected paths must be read-only",
      );
      seen.add(t.id);
    }
  }
  return p;
}
// Validate a controlled replan before it is applied. Existing tasks, phase
// goals and acceptance commands stay frozen; new tasks are appended inside the
// phase module scope and must become prerequisites of the requesting task.
export function validateReplan(
  plan: Plan,
  phaseIndex: number,
  requesterId: string,
  newTasks: Task[],
) {
  const phase = plan.phases[phaseIndex];
  ensure(phase, "Unknown replan phase");
  ensure(
    newTasks.length >= 1 && newTasks.length <= 8,
    "Invalid replan task count",
  );
  ensure(
    phase.scope.length > 0,
    "Replan requires an authorized phase module scope",
  );
  const existing = new Map<string, { t: Task; phase: number }>();
  for (const [pi, p] of plan.phases.entries())
    for (const t of p.tasks) existing.set(t.id, { t, phase: pi });
  ensure(existing.has(requesterId), "Unknown replan requester");
  ensure(
    phase.tasks.some((t) => t.id === requesterId),
    "Replan must target a task in the active phase",
  );
  const ids = new Set<string>();
  const guarded = protectedPatterns(plan);
  const locked = lockedInputs(plan);
  for (const t of newTasks) {
    ensure(
      !existing.has(t.id) &&
        !ids.has(t.id) &&
        !Object.hasOwn(Object.prototype, t.id),
      "Duplicate replan task " + t.id,
    );
    ensure(t.files.length > 0, "Replan task needs explicit files " + t.id);
    ensure(
      t.files.every((f) =>
        phase.scope.some((d) => f === d || f.startsWith(d + "/")),
      ),
      "Replan task outside phase module scope: " + t.id,
    );
    ensure(
      t.files.every(
        (f) =>
          !guarded.some((g) => matchesPattern(g, f)) &&
          !locked.some((l) => matchesPattern(l, f)),
      ),
      "Replan task touches a protected path: " + t.id,
    );
    ensure(
      !t.dependsOn.includes(requesterId),
      "Replan task cannot depend on the blocked task",
    );
    ids.add(t.id);
  }
  const newIds = new Set(newTasks.map((t) => t.id));
  for (const t of newTasks)
    for (const dep of t.dependsOn) {
      const known = existing.get(dep);
      ensure(
        known ? known.phase <= phaseIndex : newIds.has(dep),
        "Unknown or forward replan dependency " + dep,
      );
    }
  const combined: Task[] = [
    ...plan.phases.flatMap((p) => p.tasks),
    ...newTasks,
  ].map((t) =>
    t.id === requesterId ? { ...t, dependsOn: [...t.dependsOn, ...newIds] } : t,
  );
  // Kahn's algorithm for cycle detection over the evolved graph.
  const indeg = new Map<string, number>();
  const edges = new Map<string, string[]>();
  for (const t of combined) {
    indeg.set(t.id, 0);
    edges.set(t.id, []);
  }
  for (const t of combined)
    for (const dep of t.dependsOn) {
      ensure(indeg.has(dep), "Missing dependency " + dep);
      indeg.set(t.id, indeg.get(t.id)! + 1);
      edges.get(dep)!.push(t.id);
    }
  const queue = [...indeg.entries()].filter(([, n]) => n === 0).map(([k]) => k);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift()!;
    visited++;
    for (const next of edges.get(id)!) {
      indeg.set(next, indeg.get(next)! - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }
  ensure(visited === combined.length, "Replan creates a dependency cycle");
}
const option = z.strictObject({
  id,
  name: text,
  design: text,
  tradeoff: text,
  revert: text,
  violations: z.array(text),
  scores: z.array(z.number().min(0).max(5).nullable()).length(6),
});
export const forkSchema = z.strictObject({
  kind: z.literal("decision"),
  question: text,
  options: z.array(option).min(2).max(3),
});
export const editSchema = z.strictObject({
  kind: z.literal("edit"),
  choice: z.string().nullable(),
  changes: z
    .array(z.strictObject({ path, content: z.string().max(180000) }))
    .min(1)
    .max(32),
  summary: text,
});
// Native tool-driven sessions edit the worktree directly and finish with done.
export const doneSchema = z.strictObject({
  kind: z.literal("done"),
  choice: z.string().nullable(),
  summary: text,
});
export const replanSchema = z.strictObject({
  kind: z.literal("replan"),
  phase: id,
  tasks: z.array(task).min(1).max(8),
  reason: text,
});
export const engineerSchema = z.discriminatedUnion("kind", [
  forkSchema,
  editSchema,
  doneSchema,
  replanSchema,
]);
export type Replan = z.infer<typeof replanSchema>;
export const reviewSchema = z.strictObject({
  approve: z.boolean(),
  conforms: z.boolean(),
  reason: text,
});
export const adviceSchema = z.strictObject({
  action: z.enum(["choose", "evidence", "blocked"]),
  choice: z.string().nullable(),
  reason: text,
  risks: z.array(text),
  revisit: z.array(text),
  // Evidence requests are matched against the task whitelist and resolved through
  // checkedPath, so a malformed model path must not be a schema-level hard error.
  sources: z.array(z.string().trim().min(1).max(280)),
  rejections: z.array(z.strictObject({ id, reason: text })),
});
export type Fork = z.infer<typeof forkSchema>;
export type Advice = z.infer<typeof adviceSchema>;
export type Edit = z.infer<typeof editSchema>;
export type Done = z.infer<typeof doneSchema>;
export type Role = "engineer" | "review" | "judge" | "phase" | "research" | "qa";
export interface Request {
  role: Role;
  model: string;
  input: Record<string, unknown>;
  timeoutMs: number;
  // Native engineer session: isolated worktree root and its write boundary.
  workspace?: string;
  grant?: WriteGrant;
  checks?: string[][];
  env?: Record<string, string>;
  checkSeconds?: number;
  maxTurns?: number;
  // Directory where the session transcript is persisted (audit after failure).
  transcriptDir?: string;
}
export interface Reply {
  data: unknown;
  usage?: unknown;
}
export interface Runtime {
  ask(r: Request): Promise<Reply>;
}
export const weights = [25, 25, 20, 15, 10, 5];
export function rank(fork: Fork) {
  ensure(
    new Set(fork.options.map((o) => o.id)).size === fork.options.length,
    "Ambiguous IDs",
  );
  ensure(
    new Set(fork.options.map((o) => o.design.trim().toLowerCase())).size ===
      fork.options.length,
    "Duplicate designs",
  );
  return fork.options
    .map((o) => {
      const score = (fallback: number) =>
        o.scores.reduce<number>(
          (a, s, i) => a + ((s ?? fallback) * weights[i]!) / 5,
          0,
        );
      return {
        ...o,
        eligible: o.violations.length === 0,
        low: score(0),
        high: score(5),
      };
    })
    .sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.low - a.low);
}
export function validateChoice(fork: Fork, reply: Advice) {
  const selected = rank(fork).find((o) => o.id === reply.choice);
  ensure(
    reply.action === "choose" && selected?.eligible,
    "Missing or ineligible choice",
  );
  const others = fork.options.filter((o) => o.id !== selected.id);
  ensure(
    reply.rejections.length === others.length &&
      others.every((o) => reply.rejections.some((r) => r.id === o.id)),
    "Missing tradeoff for an alternative",
  );
  return selected;
}
export function approve(data: unknown) {
  const r = reviewSchema.parse(data);
  ensure(
    r.approve === true && r.conforms === true,
    "Review rejected: " + r.reason,
  );
  return r;
}
export function strictJSON(s: string) {
  const trimmed = s.trim();
  try {
    return JSON.parse(trimmed) as unknown;
  } catch (e) {
    throw operational("format", "Model returned invalid JSON: " + message(e));
  }
}
