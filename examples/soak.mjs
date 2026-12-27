import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fixture, Offline } from "./fixture.mjs";
import { digest, hash } from "../dist/domain.js";
import { create, verify } from "../dist/controller.js";
import { Journal } from "../dist/store.js";
import { supervise, runWorker } from "../dist/supervisor.js";
import { Workspace } from "../dist/workspace.js";

// Use an offline journal throughout. Every model call here is
// injected, including calls made by a worker after a crash.
async function worker() {
  const [, , , dir, approval, injection] = process.argv;
  assert.ok(process.send);
  if (injection !== "none") {
    const advance = Workspace.prototype.advance;
    Workspace.prototype.advance = function (...args) {
      if (injection === "after") advance.apply(this, args);
      process.kill(process.pid, "SIGKILL");
    };
  }
  process.send(await runWorker(dir, approval, new Offline(), "offline"));
}
async function main() {
  const { values: a } = parseArgs({
    options: {
      out: { type: "string" },
      seconds: { type: "string" },
      "cycle-seconds": { type: "string", default: "900" },
      "poll-ms": { type: "string", default: "60000" },
    },
  });
  assert.ok(a.out);
  const seconds = Number(a.seconds),
    cycle = Number(a["cycle-seconds"]),
    pollMs = Number(a["poll-ms"]);
  assert.ok(Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 86400);
  assert.ok(Number.isSafeInteger(cycle) && cycle >= 60 && cycle <= 3600);
  assert.ok(
    Number.isSafeInteger(pollMs) && pollMs >= 1000 && pollMs <= cycle * 1000,
  );
  const root = resolve(a.out);
  mkdirSync(root, { mode: 0o700 });
  for (const key of ["TMP", "TEMP", "TMPDIR"]) process.env[key] = root;
  const start = performance.now();
  let cycles = 0,
    probes = 0;
  const record = (kind, fields = {}) => {
    const row = {
      kind,
      utc: new Date().toISOString(),
      elapsedMs: Math.round(performance.now() - start),
      cycles,
      probes,
      ...fields,
    };
    appendFileSync(join(root, "events.jsonl"), JSON.stringify(row) + "\n", {
      flush: true,
    });
    return row;
  };
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const stop = setInterval(() => {
    if (existsSync(join(root, "STOP"))) cancel();
  }, 1000);
  try {
    const files = ["controller", "supervisor", "workspace", "store", "domain"];
    const code = Object.fromEntries(
      files.map((name) => [
        name,
        hash(readFileSync(new URL("../dist/" + name + ".js", import.meta.url))),
      ]),
    );
    record("start", { seconds, cycle, pollMs, code, offline: true });
    do {
      const ready = join(root, "ready-" + cycles);
      const f = fixture((p) => {
        p.phases.length = 1;
        p.phases[0].tasks = [p.phases[0].tasks[1]];
        p.phases[0].tasks[0].external = [
          "node",
          "-e",
          "process.exit(require('fs').existsSync(process.argv[1]) ? 0 : 1)",
          ready,
        ];
        p.phases[0].checks = [["node", "label.test.mjs"]];
        p.limits.seconds = cycle + 180;
        p.models.routine = p.models.engineering = "deepseek/deepseek-v4-flash";
      });
      const approval = digest({ repo: f.repo, plan: f.plan });
      create(f.plan, f.repo, f.dir, "offline", approval);
      const injection = cycles % 2 ? "before" : "after";
      record("cycle", { fixture: basename(f.root), injection });
      const release = Math.min(
        start + seconds * 1000,
        performance.now() + cycle * 1000,
      );
      let launched = false,
        injected = false;
      const result = await supervise(
        f.dir,
        { pollMs, signal: controller.signal, maxRestarts: 1, backoffMs: 100 },
        (dir, approved) => {
          let fault = "none";
          if (launched && !injected && performance.now() >= release) {
            writeFileSync(ready, "ready", { flag: "wx" });
            injected = true;
            fault = injection;
          }
          launched = true;
          probes++;
          record("worker", { fault });
          return spawn(
            process.execPath,
            [import.meta.filename, "--worker", dir, approved, fault],
            {
              stdio: ["ignore", "ignore", "inherit", "ipc"],
              windowsHide: true,
              detached: process.platform !== "win32",
            },
          );
        },
        "offline",
      );
      assert.deepEqual(result, { status: "COMPLETE", restarts: 1 });
      const journal = new Journal(f.dir, true);
      try {
        const verified = verify(journal);
        const events = journal.events();
        assert.equal(verified.status, "COMPLETE");
        assert.equal(verified.mode, "offline");
        assert.equal(events.filter((e) => e.kind === "INTEGRATED").length, 1);
        assert.ok(events.some((e) => e.kind === "DEFER"));
        assert.equal(journal.load().calls, 3);
        cycles++;
        record("verified", { head: verified.head, events: events.length });
      } finally {
        journal.close();
      }
    } while (performance.now() - start < seconds * 1000);
    assert.ok(!controller.signal.aborted);
    const done = record("complete", { offline: true });
    console.log(JSON.stringify(done));
  } catch (error) {
    record(controller.signal.aborted ? "interrupted" : "failed");
    throw error;
  } finally {
    clearInterval(stop);
  }
}
if (process.argv[2] === "--worker") await worker();
else await main();
