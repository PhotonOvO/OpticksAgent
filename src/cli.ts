#!/usr/bin/env node
import { parseArgs } from "node:util";
import { execFileSync, spawnSync } from "node:child_process";
import { resolve, join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { PlanSchema, parsePlan, ensure, message, type Plan } from "./domain.js";
import { create, run, verify } from "./controller.js";
import {
  Journal,
  initial,
  affected,
  extend,
  revoke,
  type State,
} from "./store.js";
import { Workspace, separate } from "./workspace.js";

const print = (x: unknown) => console.log(JSON.stringify(x, null, 2));
const read = (p: string) => readFileSync(p, "utf8");
const summary = (s: State) => ({
  status: s.status,
  mode: s.mode,
  calls: s.calls,
  budget: s.plan.limits.calls,
  deadline: new Date(s.deadline),
  head: s.head,
  phases: s.phases,
  tasks: s.tasks,
  repairs: s.repairs,
  stopped: s.stopped,
});
// Inline python checks are the ones a plan author writes by hand: run them
// once at plan time and reject script errors (a Traceback is a broken check,
// not a red baseline).
function lintChecks(
  plan: Plan,
  repo: string,
): { checked: number; issues: { task: string; cmd: string[]; reason: string }[] } {
  const issues: { task: string; cmd: string[]; reason: string }[] = [];
  const seen = new Set<string>();
  for (const p of plan.phases)
    for (const t of p.tasks)
      for (const cmd of t.checks) {
        if (!/python/i.test(cmd[0] ?? "") || !cmd.includes("-c")) continue;
        const key = JSON.stringify(cmd);
        if (seen.has(key)) continue;
        seen.add(key);
        const r = spawnSync(cmd[0]!, cmd.slice(1), {
          cwd: repo,
          encoding: "utf8",
          timeout: 20000,
        });
        const out = (r.stdout ?? "") + (r.stderr ?? "");
        if (
          r.error ||
          /Traceback \(most recent call last\)|NameError|SyntaxError|IndentationError|ModuleNotFoundError/.test(
            out,
          )
        )
          issues.push({
            task: t.id,
            cmd,
            reason: (r.error?.message ?? out).slice(-400),
          });
      }
  return { checked: seen.size, issues };
}
// Each task costs at least one engineer call and one review; a required
// decision adds a fork and a judge. Budget twice that plus phase reviews.
function suggestCalls(plan: Plan): number {
  let n = 0;
  for (const p of plan.phases) {
    n += 1;
    for (const t of p.tasks) n += t.decision === "required" ? 4 : 2;
  }
  return Math.ceil(n * 2.5);
}
async function main() {
  const str = { type: "string" } as const;
  const {
    positionals: [cmd],
    values: a,
  } = parseArgs({
    allowPositionals: true,
    options: {
      repo: str,
      state: str,
      plan: str,
      approve: str,
      id: str,
      reason: str,
      input: str,
      model: str,
      live: { type: "boolean" },
      watch: { type: "boolean" },
      port: str,
      host: str,
      interval: str,
      token: str,
      once: str,
    },
  });
  if (!cmd || cmd === "help")
    return console.log(
      "opticks-agent research --live --input brief.md --model provider/model\nplan | doctor --repo DIR --plan plan.json\nrun --repo DIR --plan plan.json --state DIR --approve HASH [--watch]\nstatus | verify | events | decisions | lessons | pause | resume | export --state DIR\nextend --state DIR --plan updated.json --approve HASH\nimpact | revoke | retry --state DIR --id ID [--reason TEXT]\ndashboard --state DIR [--port 8768] [--host 0.0.0.0] [--interval 2] [--token T] [--once OUT.html]",
    );
  if (cmd === "research") {
    ensure(
      a.live && a.input && a.model,
      "Use research --live --input brief.md --model provider/id",
    );
    const { PiRuntime } = await import("./runtime/pi.js");
    return print(
      (
        await new PiRuntime().ask({
          role: "research",
          model: a.model,
          timeoutMs: 900000,
          input: {
            brief: read(a.input),
            planSchema: z.toJSONSchema(PlanSchema),
          },
        })
      ).data,
    );
  }
  if (["plan", "run", "doctor"].includes(cmd)) {
    ensure(a.repo && a.plan, "Missing --repo or --plan");
    const plan = parsePlan(JSON.parse(read(a.plan))),
      repo = separate(
        a.repo,
        a.state ?? resolve(a.repo, "../.opticks-preview"),
      );
    const preview = initial(plan, repo, "live");
    if (cmd === "plan") {
      const lint = lintChecks(plan, repo);
      const suggested = suggestCalls(plan);
      print({
        repo,
        plan,
        approval: preview.approval,
        lint,
        budget: {
          configuredCalls: plan.limits.calls,
          suggestedCalls: suggested,
          ok: plan.limits.calls >= suggested,
        },
      });
      if (lint.issues.length) process.exitCode = 1;
      return;
    }
    if (cmd === "doctor") {
      const { catalog } = await import("./runtime/pi.js");
      return print({
        node: process.version,
        git: execFileSync("git", ["--version"], { encoding: "utf8" }).trim(),
        codex: execFileSync("codex", ["--version"], {
          encoding: "utf8",
        }).trim(),
        pi: await catalog([plan.models.routine, plan.models.engineering]),
        strategic: plan.models.strategic,
        accountAccess: "untested",
      });
    }
    ensure(a.state && a.approve, "Require --state and explicit --approve HASH");
    create(plan, repo, a.state, "live", a.approve);
  }
  ensure(a.state, "Missing --state");
  const dir = resolve(a.state);
  ensure(existsSync(join(dir, "run.sqlite")), "Unknown state directory");
  if (cmd === "pause") return writeFileSync(join(dir, "PAUSE"), "pause\n");
  if (cmd === "run" || cmd === "resume") {
    const { LiveRuntime } = await import("./runtime/live.js");
    const runtime = new LiveRuntime();
    let first = true;
    for (;;) {
      const s = await run(dir, runtime, "live", first && cmd === "resume");
      first = false;
      print(summary(s));
      if (
        a.watch &&
        s.status === "PARTIAL_DEFERRED" &&
        Object.values(s.tasks).some((t) => t.status === "WAIT_EXTERNAL")
      ) {
        await new Promise((r) =>
          setTimeout(r, Math.max(1, Math.min(60000, s.deadline - Date.now()))),
        );
        continue;
      }
      if (s.status !== "COMPLETE") process.exitCode = 2;
      return;
    }
  }
  if (cmd === "dashboard") {
    const { runDashboard } = await import("./dashboard.js");
    const port = a.port !== undefined ? Number(a.port) : undefined;
    const interval = a.interval !== undefined ? Number(a.interval) : undefined;
    ensure(
      port === undefined || (Number.isFinite(port) && port >= 0),
      "Invalid --port",
    );
    ensure(
      interval === undefined || (Number.isFinite(interval) && interval > 0),
      "Invalid --interval",
    );
    await runDashboard(dir, {
      port,
      host: a.host,
      interval,
      token: a.token ?? process.env.OPTICKS_DASH_TOKEN,
      once: a.once,
    });
    return;
  }
  const j = new Journal(
    dir,
    !["retry", "revoke", "extend"].includes(cmd ?? ""),
  );
  try {
    const s = j.load();
    ensure(s, "Empty state");
    switch (cmd) {
      case "status":
        return print({
          ...summary(s),
          last: j.read(String(j.events().at(-1)!.object)).data,
        });
      case "events":
        return print(j.events());
      case "verify":
        return print(verify(j));
      case "decisions":
        return print(s.decisions);
      case "lessons":
        return print(s.lessons);
      case "extend": {
        verify(j);
        ensure(a.plan && a.approve, "Use --plan and --approve");
        extend(j, s, parsePlan(JSON.parse(read(a.plan))), a.approve);
        return print(summary(s));
      }
      case "impact":
        return print(affected(s, a.id ?? ""));
      case "revoke":
        verify(j);
        return print(revoke(j, s, a.id ?? "", a.reason ?? ""));
      case "retry": {
        verify(j);
        const task = a.id && s.tasks[a.id];
        ensure(
          task &&
            ["EXHAUSTED", "WAIT_DECISION"].includes(task.status) &&
            a.reason?.trim(),
          "Provide a blocked task ID and --reason",
        );
        task.status = "READY";
        task.tries = 0;
        // A manual retry also resets the operational-fault counter, otherwise
        // one more transport fault would exhaust the task immediately.
        task.faults = 0;
        task.reason = a.reason;
        s.status = "READY";
        j.save(s, "MANUAL_RETRY", a.id!, { reason: a.reason });
        return print(summary(s));
      }
      case "export": {
        verify(j);
        ensure(s.status === "COMPLETE", "Only accepted phases may be exported");
        const ws = new Workspace(dir);
        process.stdout.write(
          execFileSync(
            "git",
            ["diff", "--binary", "--no-ext-diff", s.plan.base, s.head, "--"],
            { cwd: ws.repo, maxBuffer: 32e6 },
          ),
        );
        return;
      }
      default:
        throw Error("Unknown command. Try help");
    }
  } finally {
    j.close();
  }
}
main().catch((e) => {
  console.error(message(e));
  process.exitCode = 1;
});
