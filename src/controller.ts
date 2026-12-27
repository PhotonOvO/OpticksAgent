import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {evaluateQA, validateQA, verifyQA, type QAResult} from "./qa.js";
import {
  measureCandidate,
  phaseBenchmarks,
  validateBenchmark,
  verifyBenchmarks,
  type BenchmarkProof,
} from "./benchmark.js";
import {
  ensure,
  parsePlan,
  message,
  engineerSchema,
  reviewSchema,
  parseReply,
  operational,
  isOperational,
  rank,
  adviceSchema,
  approve,
  validateChoice,
  validateReplan,
  grantFor,
  weights,
  type Runtime,
  type Role,
  type Task,
  type Plan,
  type WriteGrant,
  type Replan,
} from "./domain.js";
import {
  initial,
  Journal,
  verifyPlanEvolution,
  type State,
} from "./store.js";
import {
  applicableLessons,
  renderDecisionMarkdown,
  renderLessonMarkdown,
  writeKnowledge,
} from "./knowledge.js";
import {
  Workspace,
  git,
  clean,
  separate,
  sources,
  commitWorkspace,
  buildEnv,
  check,
} from "./workspace.js";

type Phase = Plan["phases"][number];
class Stop extends Error {}
export function create(
  data: unknown,
  repo: string,
  dir: string,
  mode: State["mode"],
  approval: string,
) {
  const root = separate(repo, dir);
  const s = initial(parsePlan(data), root, mode);
  ensure(
    s.approval === approval,
    "Approval does not match plan and repository",
  );
  for (const p of s.plan.phases) {
    if (p.benchmark) validateBenchmark(p.benchmark, root, s.plan.base);
    if (p.qa) validateQA(p.qa, root);
  }
  dir = resolve(dir);
  const j = new Journal(dir);
  try {
    ensure(!j.load(), "Run exists. Use resume.");
    new Workspace(dir).init(root, s.head, s.plan.repository);
    j.save(s, "AUTHORIZED", null, { repo: root, plan: s.plan, mode, approval });
    return s;
  } finally {
    j.close();
  }
}

export function verify(j: Journal) {
  const count = j.verify(),
    s = j.load()!,
    ws = new Workspace(j.dir);
  verifyPlanEvolution(s);
  ensure(
    ws.head() === s.head || s.prepared?.next === ws.head(),
    "Unexpected integration ref",
  );
  for (const [i, p] of s.phases.entries()) {
    const phase = s.plan.phases[i]!;
    const proof = j.read(p.proof).data;
    ensure(
      p.id === phase.id &&
        phase.authorized &&
        proof.id === p.id &&
        proof.head === p.head,
      "Invalid phase proof",
    );
    approve(proof.review);
    verifyBenchmarks(j.dir, s.plan, i, p.head, proof.benchmarks);
    verifyQA(s.plan, i, p.head, proof.qa);
    const expected = phaseChecks(s.plan, i);
    ensure(
      proof.results.length === expected.length &&
        expected.every(
          (cmd, n) =>
            proof.results[n].ok === true &&
            JSON.stringify(cmd) === JSON.stringify(proof.results[n].cmd),
        ),
      "Invalid check evidence",
    );
    ensure(
      phase.tasks.every(
        (t) =>
          s.tasks[t.id]?.status === "DONE" &&
          proof.tasks[t.id] === s.tasks[t.id]!.commit,
      ),
      "Missing task proof",
    );
    git(ws.repo, "merge-base", "--is-ancestor", p.head, s.head);
  }
  if (s.status === "COMPLETE")
    ensure(
      s.phases.length === s.plan.phases.length &&
        s.phases.at(-1)?.head === s.head &&
        !s.prepared,
      "Incomplete phase coverage",
    );
  return {
    events: count,
    mode: s.mode,
    head: s.head,
    status: s.status,
    phases: s.phases.length,
  };
}
function phaseChecks(plan: Plan, i: number) {
  return plan.phases
    .slice(0, i + 1)
    .flatMap((p) => [
      ...p.tasks.flatMap((t) => [
        ...(t.external ? [t.external] : []),
        ...t.checks,
      ]),
      ...p.checks,
    ]);
}
export class Controller {
  ws: Workspace;
  env: Record<string, string>;
  constructor(
    readonly j: Journal,
    readonly s: State,
    private runtime: Runtime,
  ) {
    this.ws = new Workspace(j.dir);
    this.env = buildEnv(s.plan.environment);
  }
  private time(seconds: number) {
    if (existsSync(join(this.j.dir, "PAUSE"))) throw new Stop("PAUSED");
    const remaining = this.s.deadline - Date.now();
    if (remaining <= 0) throw new Stop("TIME_LIMIT");
    return Math.min(remaining, seconds * 1000);
  }
  private async ask(
    role: Role,
    task: string | null,
    model: string,
    input: Record<string, unknown>,
    extra: Partial<{
      workspace: string;
      grant: WriteGrant;
      checks: string[][];
      checkSeconds: number;
      transcriptDir: string;
    }> = {},
  ) {
    const { j, s } = this,
      l = s.plan.limits;
    const timeoutMs = this.time(l.callSeconds);
    if (s.calls >= l.calls) throw new Stop("CALL_LIMIT");
    ensure(
      Buffer.byteLength(JSON.stringify(input)) <= l.maxContextBytes,
      "Context exceeds authorized bytes",
    );
    s.calls++;
    const request = {
      role,
      model,
      input,
      timeoutMs,
      ...(extra.workspace
        ? {
            workspace: extra.workspace,
            grant: extra.grant,
            checks: extra.checks,
            env: this.env,
            checkSeconds: extra.checkSeconds ?? l.checkSeconds,
            maxTurns: l.sessionTurns,
            ...(extra.transcriptDir ? { transcriptDir: extra.transcriptDir } : {}),
          }
        : {}),
    };
    const ref = j.save(s, "CALL", task, { n: s.calls, ...request });
    try {
      const reply = await this.runtime.ask(request);
      j.save(s, "REPLY", task, { ref, role, ...reply });
      this.time(1);
      return reply.data;
    } catch (e) {
      j.save(s, "CALL_ERROR", task, {
        ref,
        reason: message(e),
        fault: isOperational(e) ? e.fault : "engineering",
      });
      throw e;
    }
  }
  private summary(p: Phase, task?: Task) {
    const { plan, head, decisions, lessons, tasks } = this.s;
    return {
      head,
      intent: plan.intent,
      design: plan.design,
      constraints: plan.constraints,
      future: plan.future,
      phase: {
        id: p.id,
        goal: p.goal,
        ...(p.diagnostic ? {
          gpuDiagnostic: {
            usage: "Untrusted baseline hints only. Check against current sources. Never authority or acceptance evidence.",
            baselineIsCurrent: plan.base === head,
            frame: p.diagnostic,
          },
        } : {}),
        scope: p.scope,
        tasks: p.tasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: tasks[t.id]?.status ?? "READY",
        })),
      },
      roadmap: plan.phases.map((x) => x.goal),
      lessons: task
        ? applicableLessons(lessons, p.id, task.id, task.files, p.scope)
        : lessons.slice(-5).map((l) => ({
            id: l.id,
            kind: l.kind,
            task: l.task,
            phase: l.phase,
            appliesTo: l.appliesTo,
            title: l.title,
            body: l.body.slice(0, 800),
          })),
      decisions: decisions.map((d) => ({
        id: d.id,
        task: d.task,
        status: d.status,
        design: d.fork.options.find((o) => o.id === d.advice?.choice)?.design,
        reason: d.reason ?? d.advice?.reason,
        revisit: d.advice?.revisit,
      })),
    };
  }
  private async checks(
    root: string,
    sha: string,
    cmds: string[][],
    task: string | null,
  ) {
    const results = [];
    for (const cmd of cmds) {
      const result = await check(
        root,
        cmd,
        this.time(this.s.plan.limits.checkSeconds),
        this.env,
      );
      this.j.save(this.s, "CHECK", task, { sha, ...result });
      clean(root, sha);
      results.push(result);
    }
    return results;
  }
  private recordLesson(
    kind: "failure" | "decision",
    t: Task,
    phase: Phase,
    title: string,
    body: string,
    proof: string,
  ) {
    const { s, j } = this;
    const id = "L" + String(s.lessons.length + 1).padStart(3, "0");
    const base = {
      id,
      kind,
      task: t.id,
      phase: phase.id,
      appliesTo: { files: [...t.files], scope: [...phase.scope] },
      title,
      body: body.slice(-3000),
      proof,
    };
    const markdown = renderLessonMarkdown(base);
    writeKnowledge(j.dir, "lessons", id, markdown);
    s.lessons.push({ ...base, markdown });
    return id;
  }
  private applyReplan(p: Phase, t: Task, out: Replan) {
    const { s, j } = this;
    const index = s.phases.length;
    ensure(
      s.plan.phases[index] === p && out.phase === p.id,
      "Replan must target the active phase",
    );
    ensure(s.replans.length < s.plan.limits.replans, "Replan budget exhausted");
    const tasks = structuredClone(out.tasks);
    validateReplan(s.plan, index, t.id, tasks);
    p.tasks.push(...tasks);
    t.dependsOn = [...t.dependsOn, ...tasks.map((x) => x.id)];
    for (const n of tasks) s.tasks[n.id] = { status: "READY", tries: 0 };
    s.replans.push({
      phase: p.id,
      requester: t.id,
      tasks: structuredClone(tasks),
      at: new Date().toISOString(),
    });
    s.tasks[t.id]!.reason = out.reason;
    j.save(s, "REPLAN", t.id, {
      phase: p.id,
      requester: t.id,
      tasks,
      reason: out.reason,
    });
  }
  private async attempt(root: string, p: Phase, t: Task) {
    const { s, j } = this,
      base = s.head,
      state = s.tasks[t.id]!,
      models = s.plan.models;
    if (t.external) {
      const [probe] = await this.checks(root, base, [t.external], t.id);
      if (!probe?.ok) {
        state.status = "WAIT_EXTERNAL";
        state.reason = probe?.output || "External prerequisite missing";
        j.save(s, "DEFER", t.id);
        return;
      }
    }
    const before = await this.checks(root, base, t.checks, t.id);
    if (state.reverify) {
      // Revocation downstream: restore DONE when re-verification passes.
      if (before.every((c) => c.ok)) {
        state.status = "DONE";
        state.commit = base;
        delete state.reason;
        delete state.reverify;
        delete state.redo;
        delete state.repairChecks;
        delete state.faults;
        j.save(s, "REVERIFIED", t.id, { base, before });
        return;
      }
      delete state.reverify;
      state.redo = true;
    }
    let d = s.decisions.find((x) => x.id === state.decision);
    if (d && d.base !== base) {
      d.status = "SUPERSEDED";
      d.reason = "Integration head changed. Re-evaluate on new sources.";
      delete state.decision;
      d = undefined;
      j.save(s, "STALE", t.id);
    }
    const required =
      t.decision === "required" || s.decisions.some((x) => x.task === t.id);
    if (!required && !state.redo && before.every((c) => c.ok)) {
      state.status = "DONE";
      state.commit = base;
      delete state.reason;
      delete state.faults;
      j.save(s, "ALREADY_SATISFIED", t.id, { base, before });
      return;
    }
    const grant = grantFor(s.plan, p, t);
    if (state.repairScope?.length)
      grant.scope = [...new Set([...grant.scope, ...state.repairScope])];
    const context = () => ({
      ...this.summary(p, t),
      task: t,
      before,
      lastFailure: state.reason,
      ...(state.lastCandidate ? { previousAttempt: state.lastCandidate } : {}),
      grant: {
        files: grant.files,
        scope: grant.scope,
        protected: grant.protected,
      },
      sources: sources(
        root,
        [...t.files, ...t.context, ...(d?.extra ?? [])],
        s.plan.limits.maxContextBytes,
      ),
    });
    const session = (checks: string[][]) => ({
      workspace: root,
      grant,
      checks,
      checkSeconds: s.plan.limits.checkSeconds,
      transcriptDir: join(j.dir, "sessions"),
    });
    const taskChecks = [...t.checks, ...(state.repairChecks ?? [])];
    let editOut: { kind: "edit" | "done"; choice: string | null } | undefined;
    if (!d) {
      const out = parseReply(
        engineerSchema,
        await this.ask(
          "engineer",
          t.id,
          state.tries || state.redo ? models.engineering : models.routine,
          {
            ...context(),
            decisionRequired: required,
            repairChecks: state.repairChecks,
          },
          session(taskChecks),
        ),
      );
      if (out.kind === "replan") {
        this.ws.reset(root, base);
        this.applyReplan(p, t, out);
        return;
      }
      if (out.kind === "decision") {
        // Discard exploratory edits made before raising the decision.
        this.ws.reset(root, base);
        const ranking = rank(out);
        d = {
          id: "D" + (s.decisions.length + 1),
          base,
          task: t.id,
          fork: out,
          rounds: 0,
          status: "OPEN",
          extra: [],
        };
        s.decisions.push(d);
        state.decision = d.id;
        j.save(s, "OPTIONS", t.id, { id: d.id, base, weights, ranking });
      } else {
        ensure(!required, "Decision required first");
        editOut = out;
      }
    }
    if (d) {
      while (d.status === "OPEN") {
        const advice = parseReply(
          adviceSchema,
          await this.ask(
            "judge",
            t.id,
            models.strategic,
            {
              ...context(),
              question: d.fork.question,
              weights,
              options: rank(d.fork),
              prior: d.advice,
            },
            { workspace: root },
          ),
        );
        clean(root, base);
        if (advice.action === "evidence") {
          // An out-of-whitelist evidence request is a malformed model reply, not
          // an engineering failure of the task.
          if (
            !(
              d.rounds < 2 &&
              advice.sources.length &&
              advice.sources.every(
                (x) => t.additionalSources.includes(x) && !d!.extra.includes(x),
              )
            )
          )
            throw operational("format", "Invalid or excessive evidence request");
          // Requested evidence must fit beside the context that already ships
          // with every request; an oversized request is a model fault, not an
          // engineering failure of the task.
          const used = Buffer.byteLength(
            JSON.stringify(
              sources(root, [...t.files, ...t.context, ...d.extra], s.plan.limits.maxContextBytes),
            ),
          );
          let extra;
          try {
            extra = sources(
              root,
              advice.sources,
              Math.max(0, s.plan.limits.maxContextBytes - used),
            );
          } catch (e) {
            throw operational(
              "format",
              "Evidence request exceeds the context budget: " + message(e),
            );
          }
          if (!extra.every((x) => !x.missing))
            throw operational("format", "Requested evidence missing");
          d.rounds++;
          d.extra.push(...advice.sources);
          d.advice = advice;
          j.save(s, "EVIDENCE", t.id, { base, extra, advice });
          continue;
        }
        if (advice.action === "blocked") {
          d.advice = advice;
          state.status = "WAIT_DECISION";
          state.reason = advice.reason;
          j.save(s, "BLOCKED", t.id, advice);
          return;
        }
        const chosen = validateChoice(d.fork, advice);
        const rejected = s.decisions
          .filter((o) => o.task === t.id && o.status === "REVOKED")
          .map((o) =>
            o.fork.options
              .find((x) => x.id === o.advice?.choice)
              ?.design?.trim()
              .toLowerCase(),
          );
        ensure(
          !rejected.includes(chosen.design.trim().toLowerCase()),
          "Previously revoked design proposed again",
        );
        d.advice = advice;
        d.status = "ADOPTED";
        const proof = j.save(s, "ADOPT", t.id, {
          id: d.id,
          advice,
          base,
        });
        const note = renderDecisionMarkdown({
          id: d.id,
          task: t.id,
          phase: p.id,
          appliesTo: { files: [...t.files], scope: [...p.scope] },
          choice: chosen.id,
          design: chosen.design,
          reason: advice.reason,
          rejected: advice.rejections,
          risks: advice.risks,
          revisit: advice.revisit,
          proof,
        });
        writeKnowledge(j.dir, "decisions", d.id, note);
      }
      ensure(d.status === "ADOPTED" && d.advice, "No active adoption");
      let out = parseReply(
        engineerSchema,
        await this.ask(
          "engineer",
          t.id,
          models.engineering,
          { ...context(), adopted: d },
          session(taskChecks),
        ),
      );
      if (out.kind === "replan")
        // A model that keeps proposing tasks after adoption is doing the step
        // wrong, not failing the task: tell it so inside the same attempt.
        out = parseReply(
          engineerSchema,
          await this.ask(
            "engineer",
            t.id,
            models.engineering,
            {
              ...context(),
              adopted: d,
              correction:
                "Decision " +
                d.id +
                " is already adopted. Replan is not accepted here: implement option " +
                String(d.advice?.choice ?? "") +
                " with edit/done and that option id as choice.",
            },
            session(taskChecks),
          ),
        );
      ensure(
        out.kind === "done" || out.kind === "edit",
        "Implement the adopted decision",
      );
      editOut = out;
    }
    ensure(
      editOut && editOut.choice === (d?.advice?.choice ?? null),
      "Edit does not match adopted option",
    );
    const candidate = commitWorkspace(
      root,
      base,
      t,
      grant,
      d?.id,
      editOut.kind === "edit" ? (editOut as any) : undefined,
    );
    // Capture the rejected diff even if verification fails before review.
    state.lastCandidate = {
      sha: candidate.sha,
      names: candidate.names,
      diff: candidate.diff.slice(0, 20000),
    };
    const results = await this.checks(root, candidate.sha, taskChecks, t.id);
    ensure(
      results.every((x) => x.ok),
      "Failed checks: " +
        results
          .filter((x) => !x.ok)
          .map((x) => x.output || x.cmd.join(" "))
          .join("\n")
          .slice(-3000),
    );
    const review = approve(
      parseReply(
        reviewSchema,
        await this.ask("review", t.id, models.engineering, {
          ...context(),
          adopted: d,
          candidate,
          results,
        }),
      ),
    );
    clean(root, candidate.sha);
    ensure(this.ws.head() === base, "Integration moved");
    const proof = j.save(s, "CANDIDATE", t.id, {
      base,
      candidate,
      results,
      review,
      decision: d?.id,
    });
    s.prepared = { task: t.id, base, next: candidate.sha, proof };
    j.save(s, "PREPARED", t.id, s.prepared);
    this.recover();
  }
  recover() {
    const { s, j, ws } = this,
      tx = s.prepared;
    if (!tx) return;
    const proof = j.read(tx.proof).data,
      state = s.tasks[tx.task]!;
    ensure(
      tx.base === s.head &&
        proof.base === tx.base &&
        proof.candidate.sha === tx.next &&
        proof.decision === state.decision,
      "Integration does not match review",
    );
    approve(proof.review);
    ensure(
      proof.results.length &&
        proof.results.every((x: { ok: boolean }) => x.ok === true),
      "Invalid candidate checks",
    );
    ws.advance(tx.base, tx.next);
    state.status = "DONE";
    state.commit = s.head = tx.next;
    // A repair is resolved by the integration that carried it.
    for (const repair of s.repairs)
      if (repair.task === tx.task && !repair.resolved)
        repair.resolved = tx.next;
    delete state.reason;
    delete state.redo;
    delete state.reverify;
    delete state.repairChecks;
    delete state.repairScope;
    delete state.lastCandidate;
    delete state.faults;
    const d = s.decisions.find((x) => x.id === state.decision);
    if (d) d.commit = tx.next;
    delete s.prepared;
    j.save(s, "INTEGRATED", tx.task, tx);
  }
  private async gate(p: Phase) {
    const { s, j, ws } = this,
      i = s.phases.length;
    const results = await ws.checkout(s.head, (root) =>
      this.checks(root, s.head, phaseChecks(s.plan, i), null),
    );
    const failures = results.filter((x) => !x.ok);
    let qa: QAResult[] = [];
    if (!failures.length && s.plan.phases.slice(0, i+1).some(phase => phase.qa)) {
      this.time(1);
      j.save(s, "QA_START", null, {phase:p.id,head:s.head});
      qa = await ws.checkout(s.head, root =>
        evaluateQA(s.plan, i, s.head, root, this.env, () => this.time(s.plan.limits.checkSeconds)),
      );
      j.save(s, "QA_RESULT", null, qa);
      this.time(1);
    }
    const failedQA = qa.filter(x=>!x.pass).map(({phase,id})=>({phase,id}));
    const benchmarks: BenchmarkProof[] = [];
    if (!failures.length && !failedQA.length) {
      for (const target of phaseBenchmarks(s.plan, i)) {
        this.time(1);
        const proof = await ws.checkout(s.head, (root) =>
          measureCandidate(j, s, root, target, this.env,
            () => this.time(s.plan.limits.checkSeconds)),
        );
        benchmarks.push(proof);
        this.time(1);
        if (!proof.report.pass) break;
      }
    }
    const regression = benchmarks.find((x) => !x.report.pass);
    if (failures.length || regression || failedQA.length) {
      const task = p.tasks.find(
        (t) =>
          s.tasks[t.id]!.commit === s.head &&
          s.head !== (s.phases.at(-1)?.head ?? s.plan.base),
      );
      const proof = j.save(s, "REGRESSION", null, {
        phase: p.id,
        head: s.head,
        failures,
        ...(failedQA.length ? {failedQA} : {}),
        ...(regression ? {regression} : {}),
      });
      // Sampling instability is not a reason to edit the engine.
      ensure(!regression?.report.failures.some((reason) => reason.endsWith("Noise")),
        "Unstable benchmark samples");
      const probes = s.plan.phases.flatMap((x) =>
        x.tasks.flatMap((t) =>
          t.external ? [JSON.stringify(t.external)] : [],
        ),
      );
      const external = failures.some((f) =>
        probes.includes(JSON.stringify(f.cmd)),
      );
      ensure(
        !external &&
          task &&
          s.repairs.filter((x) => x.phase === p.id).length <
            s.plan.limits.repairs,
        "Final regression failed for " + p.id,
      );
      const progress = s.tasks[task.id]!;
      const reason =
        "Phase regression on " +
        s.head +
        " " +
        JSON.stringify(regression ? {
          phase: regression.phase,
          failures: regression.report.failures,
          timing: regression.report.timing,
          quality: regression.report.quality,
          policy: regression.report.policy,
        } : failedQA.length ? {failedQA} : failures).slice(0, 3000);
      s.repairs.push({ phase: p.id, task: task.id, proof });
      this.recordLesson(
        "failure",
        task,
        p,
        "Phase regression repair " + task.id,
        reason,
        proof,
      );
      progress.status = "READY";
      progress.redo = true;
      progress.reason = reason;
      // The regression may come from an earlier phase: let the repair touch any
      // module scope authorized up to this gate.
      if (!regression && !failedQA.length)
        progress.repairScope = [
          ...new Set(s.plan.phases.slice(0, i + 1).flatMap((x) => x.scope)),
        ];
      // Phase checks are cumulative, so the same failing command can appear
      // several times; run each distinct repair command once.
      const seen = new Set<string>();
      progress.repairChecks = failures
        .map((x) => x.cmd)
        .filter((cmd) => {
          const key = JSON.stringify(cmd);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      delete progress.commit;
      j.save(s, "REPAIR", task.id, { proof, reason });
      return;
    }
    const rawDiff = git(
      ws.repo,
      "diff",
      "--no-ext-diff",
      s.plan.base,
      s.head,
      "--",
    );
    // Keep the review payload inside the authorized context: a cumulative diff
    // over several phases can exceed it. Compact by file, keeping the stat and
    // as many complete file sections as fit.
    const diff = boundedDiff(
      rawDiff,
      Math.floor(s.plan.limits.maxContextBytes * 0.55),
    );
    const tasks = Object.fromEntries(
      p.tasks.map((t) => [t.id, s.tasks[t.id]!.commit]),
    );
    let review;
    await ws.checkout(s.head, async (root) => {
      review = approve(
        parseReply(
          reviewSchema,
          await this.ask(
            "phase",
            null,
            s.plan.models.strategic,
            {
              ...this.summary(p),
              tasks,
              diff,
              results,
              ...(qa.length ? {qa} : {}),
              ...(benchmarks.length ? {benchmarks} : {}),
            },
            { workspace: root },
          ),
        ),
      );
      clean(root, s.head);
    });
    ensure(ws.head() === s.head, "Integration changed during review");
    j.verify();
    verifyBenchmarks(j.dir, s.plan, i, s.head, benchmarks);
    verifyQA(s.plan, i, s.head, qa);
    const proof = j.save(s, "GATE", null, {
      id: p.id,
      head: s.head,
      results,
      ...(qa.length ? {qa} : {}),
      ...(benchmarks.length ? {benchmarks} : {}),
      tasks,
      review,
    });
    s.phases.push({ id: p.id, head: s.head, proof });
    j.save(s, "PHASE_ACCEPTED", null, s.phases.at(-1));
  }
  private stop(status: string, reason?: string) {
    this.s.status = status;
    this.s.stopped = { status, reason, at: new Date().toISOString() };
    this.j.save(this.s, status, null, { reason });
    return this.s;
  }
  async run() {
    const { s, j, ws } = this;
    verify(j);
    this.recover();
    if (s.status === "COMPLETE") return s;
    s.status = "RUNNING";
    for (const state of Object.values(s.tasks))
      if (state.status === "WAIT_EXTERNAL") state.status = "READY";
    j.save(s, "START");
    try {
      while (s.phases.length < s.plan.phases.length) {
        this.time(1);
        const p = s.plan.phases[s.phases.length]!;
        if (!p.authorized) return this.stop("WAIT_AUTHORIZATION");
        const ready = p.tasks.filter(
          (t) =>
            s.tasks[t.id]!.status === "READY" &&
            t.dependsOn.every((x) => s.tasks[x]?.status === "DONE"),
        );
        if (!ready.length) {
          if (!p.tasks.every((t) => s.tasks[t.id]!.status === "DONE"))
            return this.stop("PARTIAL_DEFERRED");
          try {
            await this.gate(p);
          } catch (e) {
            if (e instanceof Stop) throw e;
            return this.stop("GATE_FAILED", message(e));
          }
          continue;
        }
        for (const t of ready) {
          this.time(1);
          if (s.tasks[t.id]!.status !== "READY") continue;
          ensure(ws.head() === s.head, "Unexpected integration ref");
          const state = s.tasks[t.id]!;
          try {
            await ws.checkout(s.head, (root) => this.attempt(root, p, t));
          } catch (e) {
            if (
              e instanceof Stop ||
              s.prepared ||
              state.status === "DONE" ||
              ws.head() !== s.head
            )
              throw e;
            if (isOperational(e)) {
              // Operational faults retry independently and never enter the
              // engineering lesson store.
              state.faults = (state.faults ?? 0) + 1;
              state.reason =
                "运行故障[" + e.fault + "]: " + e.message.slice(-1200);
              j.save(s, "FAULT", t.id, {
                head: s.head,
                fault: e.fault,
                reason: state.reason,
                faults: state.faults,
              });
              if (state.faults > s.plan.limits.runtimeRetries)
                state.status = "EXHAUSTED";
              continue;
            }
            state.tries++;
            state.reason = message(e).slice(-3500);
            if (state.tries >= s.plan.limits.attempts)
              state.status = "EXHAUSTED";
            const proof = j.save(s, "FAILED", t.id, {
              head: s.head,
              reason: state.reason,
              tries: state.tries,
            });
            this.recordLesson(
              "failure",
              t,
              p,
              "Task failure " + t.id,
              state.reason,
              proof,
            );
            j.save(s, "LESSON", t.id, { proof });
          }
        }
      }
      verify(j);
      return this.stop("COMPLETE");
    } catch (e) {
      if (e instanceof Stop) return this.stop(e.message);
      throw e;
    }
  }
}
export async function run(
  dir: string,
  runtime: Runtime,
  mode: State["mode"],
  resume = false,
) {
  const j = new Journal(resolve(dir));
  try {
    const s = j.load();
    ensure(s && s.mode === mode, "Missing run or execution mode mismatch");
    if (resume) rmSync(join(j.dir, "PAUSE"), { force: true });
    return await new Controller(j, s, runtime).run();
  } finally {
    j.close();
  }
}

// Truncate a cumulative diff to a byte budget without cutting a hunk in half:
// keep the stat summary and whole per-file sections.
export function boundedDiff(diff: string, budget: number): string {
  if (Buffer.byteLength(diff, "utf8") <= budget) return diff;
  const sections = diff.split(/^(?=diff --git )/m).filter(Boolean);
  const header = sections.filter((s) => !s.startsWith("diff --git "));
  const files = sections.filter((s) => s.startsWith("diff --git "));
  const stat = files
    .map((s) => {
      const name = /^diff --git a\/(\S+) b\//.exec(s)?.[1] ?? "?";
      return `${name} (${Buffer.byteLength(s, "utf8")} bytes)`;
    })
    .join("\n");
  let out = (header.join("") || "") + `\n[phase review: diff is ${Buffer.byteLength(diff, "utf8")} bytes, compacted to fit ${budget}]\nFiles:\n${stat}\n`;
  let skipped = 0;
  for (const section of files) {
    if (Buffer.byteLength(out + section, "utf8") > budget) {
      skipped++;
      continue;
    }
    out += section;
  }
  if (skipped) out += `\n[${skipped} file diff(s) omitted: over the review budget]\n`;
  return out;
}
