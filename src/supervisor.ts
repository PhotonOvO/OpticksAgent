#!/usr/bin/env node
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Controller, create, verify } from "./controller.js";
import { ensure, message, type Runtime } from "./domain.js";
import { Journal, type State } from "./store.js";
import { withCheckCleanup } from "./workspace.js";

type Options = {
  maxRestarts?: number;
  backoffMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  initialize?: { repo: string; plan: string; approve: string };
};

function snapshot(
  dir: string,
  mode: State["mode"],
  completedApproval?: string,
) {
  const j = new Journal(dir, true);
  try {
    const s = j.load();
    ensure(s?.mode === mode, "Expected an existing " + mode + " run");
    ensure(Number.isSafeInteger(s.deadline), "Invalid deadline");
    if (completedApproval !== undefined) {
      ensure(
        s.approval === completedApproval &&
          s.status === "COMPLETE" &&
          verify(j).status === "COMPLETE",
        "Worker completion was not verified",
      );
    }
    return s;
  } finally {
    j.close();
  }
}

// Hold the *same* writer lock from the safety check through integration.
// Neither the CLI's explicit resume (which clears PAUSE) nor a new approval
// is implied by a supervisor restart.
export async function runWorker(
  dir: string,
  approval: string,
  runtime: Runtime,
  mode: State["mode"] = "live",
): Promise<string> {
  ensure(existsSync(join(dir, "run.sqlite")), "Missing state");
  const j = new Journal(dir);
  try {
    verify(j);
    const s = j.load()!;
    ensure(s.mode === mode && s.approval === approval, "Run approval changed");
    if (s.status === "COMPLETE") return s.status;
    if (existsSync(join(dir, "PAUSE"))) return "PAUSED";
    if (s.deadline <= Date.now()) return "TIME_LIMIT";
    const phase = s.plan.phases[s.phases.length];
    if (phase && !phase.authorized) return "WAIT_AUTHORIZATION";
    const last = String(j.events().at(-1)!.kind);
    const finalizing =
      s.status === "RUNNING" &&
      last === "PHASE_ACCEPTED" &&
      s.phases.length === s.plan.phases.length &&
      !s.prepared;
    if (
      s.calls > s.plan.limits.calls ||
      (s.calls === s.plan.limits.calls && !finalizing)
    )
      return "CALL_LIMIT";
    ensure(
      !s.prepared || s.status === "RUNNING",
      "Invalid pending integration",
    );
    if (s.status === "RUNNING") {
      // A CALL or an external check can still have an outstanding effect.
      // Only replay an explicitly prepared transaction, or finalize the last
      // accepted phase. Never infer safety from an abrupt process exit.
      ensure(
        (last === "PREPARED" && s.prepared) || finalizing,
        "Manual recovery required after " + last,
      );
    } else if (s.status === "PARTIAL_DEFERRED") {
      if (!waiting(s)) return s.status;
    } else if (s.status !== "READY" && s.status !== "REPLAN") {
      ensure(
        [
          "PAUSED",
          "GATE_FAILED",
          "WAIT_AUTHORIZATION",
          "TIME_LIMIT",
          "CALL_LIMIT",
        ].includes(s.status),
        "Unknown run status",
      );
      // extend() leaves the previous stop reason in the snapshot. The new
      // approval must independently satisfy the preconditions above.
      if (last !== "EXTEND" || ["PAUSED", "GATE_FAILED"].includes(s.status))
        return s.status;
    }
    const result = await withCheckCleanup(() =>
      new Controller(j, s, runtime).run(),
    );
    return waiting(result) ? "WAIT_EXTERNAL" : result.status;
  } finally {
    j.close();
  }
}

function waiting(s: State) {
  return (
    s.status === "PARTIAL_DEFERRED" &&
    Object.values(s.tasks).some((t) => t.status === "WAIT_EXTERNAL")
  );
}

function launch(dir: string, approval: string): ChildProcess {
  return spawn(
    process.execPath,
    [import.meta.filename, "--worker", dir, approval],
    {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      windowsHide: true,
      detached: process.platform !== "win32",
    },
  );
}

function stop(child: ChildProcess, force = false) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  if (process.platform === "win32") {
    const result = spawnSync(
      "taskkill",
      ["/PID", String(child.pid), "/T", "/F"],
      {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      },
    );
    if (result.status === 0) return;
  } else {
    try {
      process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
      return;
    } catch {
      /* A non-detached worker can still be terminated directly. */
    }
  }
  child.kill(force || process.platform === "win32" ? "SIGKILL" : "SIGTERM");
}

async function watch(
  child: ChildProcess,
  signal: AbortSignal,
  deadline: number,
) {
  let force: NodeJS.Timeout | undefined;
  const abort = () => {
    if (force) return;
    stop(child);
    force = setTimeout(() => stop(child, true), 2000);
  };
  // Give the controller time to persist its own deadline stop and close the journal.
  const timer = setTimeout(
    abort,
    Math.max(5_000, deadline - Date.now() + 5_000),
  );
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await new Promise<string | undefined>((resolve, reject) => {
      let reply: string | undefined;
      child.once("error", reject);
      child.once("message", (value) => {
        if (typeof value === "string") reply = value;
      });
      child.once("close", (code) => {
        if (code === 78) reject(Error("Worker refused or failed to run"));
        else resolve(code === 0 ? reply : undefined);
      });
      if (signal.aborted) abort();
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    signal.removeEventListener("abort", abort);
  }
}

export async function supervise(
  state: string,
  options: Options = {},
  start = launch,
  mode: State["mode"] = "live",
) {
  ensure(
    mode === "live" || (start !== launch && !options.initialize),
    "Offline supervision requires an injected worker",
  );
  const {
    maxRestarts = 3,
    backoffMs = 1_000,
    pollMs = 60_000,
    signal = new AbortController().signal,
  } = options;
  ensure(
    Number.isInteger(maxRestarts) && maxRestarts >= 0 && maxRestarts <= 20,
    "Invalid --max-restarts",
  );
  ensure(
    Number.isInteger(backoffMs) && backoffMs >= 100 && backoffMs <= 60_000,
    "Invalid --backoff-ms",
  );
  ensure(
    Number.isInteger(pollMs) && pollMs >= 1_000 && pollMs <= 600_000,
    "Invalid --poll-ms",
  );
  if (options.initialize) {
    const { repo, plan, approve } = options.initialize;
    ensure(
      !existsSync(state),
      "Use a new state directory or omit initialization options",
    );
    ensure(!signal.aborted, "Initialization cancelled");
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(plan, "utf8"));
    } catch {
      throw Error("Cannot read plan JSON");
    }
    create(data, repo, state, "live", approve);
  }
  const dir = realpathSync(state);
  const { approval, deadline } = snapshot(dir, mode);
  if (options.initialize)
    ensure(approval === options.initialize.approve, "Run approval changed");
  // This separate lease spans worker crashes and poll intervals. A regular
  // controller still arbitrates all journal writes via writer.sqlite.
  const lease = new DatabaseSync(join(dir, "supervisor.sqlite"));
  let restarts = 0;
  try {
    try {
      lease.exec("BEGIN IMMEDIATE");
    } catch {
      throw Error("Another supervisor owns this run");
    }
    for (;;) {
      if (signal.aborted) return { status: "INTERRUPTED", restarts };
      const status = await watch(start(dir, approval), signal, deadline);
      if (signal.aborted) return { status: "INTERRUPTED", restarts };
      if (status === "COMPLETE") snapshot(dir, mode, approval);
      if (status && status !== "WAIT_EXTERNAL") return { status, restarts };
      let wait = pollMs;
      if (!status) {
        if (restarts >= maxRestarts)
          throw Error("Worker restart limit reached");
        wait = Math.min(60_000, backoffMs * 2 ** restarts++);
        console.error(
          JSON.stringify({ event: "worker-crash", restarts, wait }),
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { status: "TIME_LIMIT", restarts };
      await delay(Math.min(wait, remaining), undefined, { signal }).catch(
        (e) => {
          if (!signal.aborted) throw e;
        },
      );
    }
  } finally {
    lease.close();
  }
}

// Never echo arbitrary plan data, command output, or SDK errors to the console.
function diagnostic(error: unknown) {
  const text = message(error);
  if (/^Manual recovery required after [A-Z_]{1,40}$/.test(text)) return text;
  if (/^Invalid --(max-restarts|backoff-ms|poll-ms)$/.test(text)) return text;
  return [
    "Use --state DIR",
    "Provide --repo --plan --approve together",
    "Use a new state directory or omit initialization options",
    "Cannot read plan JSON",
    "Expected an existing live run",
    "Approval does not match plan and repository",
    "Run approval changed",
    "Another controller owns this run",
    "Another supervisor owns this run",
    "Worker refused or failed to run",
    "Worker restart limit reached",
    "Worker completion was not verified",
  ].includes(text)
    ? text
    : "Supervisor stopped. Inspect the plan and run journal locally.";
}

async function main() {
  if (process.argv[2] === "--worker" && process.send) {
    const disconnected = () => process.exit(1);
    process.once("disconnect", disconnected);
    process.once("SIGTERM", disconnected);
    try {
      let runtime: Runtime | undefined;
      const status = await runWorker(process.argv[3]!, process.argv[4]!, {
        async ask(request) {
          runtime ??= new (await import("./runtime/live.js")).LiveRuntime();
          return runtime.ask(request);
        },
      });
      process.send(status);
    } catch (e) {
      console.error(diagnostic(e));
      process.exitCode = 78;
    } finally {
      process.off("disconnect", disconnected);
      process.off("SIGTERM", disconnected);
      if (process.connected) process.disconnect();
    }
    return;
  }
  const { values: a } = parseArgs({
    options: {
      state: { type: "string" },
      repo: { type: "string" },
      plan: { type: "string" },
      approve: { type: "string" },
      "max-restarts": { type: "string", default: "3" },
      "backoff-ms": { type: "string", default: "1000" },
      "poll-ms": { type: "string", default: "60000" },
    },
  });
  ensure(a.state, "Use --state DIR");
  let initialize: Options["initialize"];
  if (a.repo !== undefined || a.plan !== undefined || a.approve !== undefined) {
    ensure(
      a.repo && a.plan && a.approve,
      "Provide --repo --plan --approve together",
    );
    initialize = { repo: a.repo, plan: a.plan, approve: a.approve };
  }
  const ac = new AbortController();
  const cancel = () => ac.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const result = await supervise(a.state, {
      initialize,
      maxRestarts: Number(a["max-restarts"]),
      backoffMs: Number(a["backoff-ms"]),
      pollMs: Number(a["poll-ms"]),
      signal: ac.signal,
    });
    console.log(JSON.stringify(result));
    if (result.status !== "COMPLETE")
      process.exitCode = ac.signal.aborted ? 130 : 2;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  main().catch((e) => {
    console.error(diagnostic(e));
    process.exitCode = 1;
  });
}
