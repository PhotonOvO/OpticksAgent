import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, Offline } from "../examples/fixture.mjs";
import { create, verify } from "../dist/controller.js";
import { digest } from "../dist/domain.js";
import { Journal } from "../dist/store.js";
import { runWorker, supervise } from "../dist/supervisor.js";

function setup(t, configure = () => {}) {
  const f = fixture((p, root) => {
    p.phases.length = 1;
    p.phases[0].tasks.length = 1;
    p.phases[0].checks = [["node", "parse.test.mjs"]];
    p.models.routine = p.models.engineering = "deepseek/deepseek-v4-flash";
    configure(p, root);
  });
  t.after(f.cleanup);
  const approval = digest({ repo: f.repo, plan: f.plan });
  // Live-mode state is required. Any runnable task below uses an injected
  // offline runtime. Real CLI invocations only exercise blocked states.
  create(f.plan, f.repo, f.dir, "live", approval);
  return { ...f, approval };
}

function inspect(f, fn) {
  const journal = new Journal(f.dir);
  try {
    return fn(journal, journal.load());
  } finally {
    journal.close();
  }
}

function worker(script, ...args) {
  return spawn(
    process.execPath,
    ["--input-type=module", "-e", script, ...args],
    {
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
}

test("new live runs require a complete approval and cannot replace existing state", (t) => {
  const f = fixture((p) => {
    p.models.routine = p.models.engineering = "deepseek/deepseek-v4-flash";
    p.phases[0].authorized = false;
  });
  t.after(f.cleanup);
  const args = [
    "dist/supervisor.js",
    "--state",
    f.dir,
    "--repo",
    f.repo,
    "--plan",
    join(f.root, "plan.json"),
  ];
  const invoke = (...extra) =>
    spawnSync(process.execPath, [...args, ...extra], {
      encoding: "utf8",
      timeout: 20_000,
    });
  assert.equal(invoke().status, 1);
  assert.equal(invoke("--approve", "incorrect").status, 1);
  assert.ok(!existsSync(f.dir));
  const hash = digest({ repo: f.repo, plan: f.plan });
  const result = invoke("--approve", hash);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "WAIT_AUTHORIZATION");
  assert.equal(invoke("--approve", hash).status, 1);
  inspect(f, (j, s) => {
    assert.equal(verify(j).status, "READY");
    assert.equal(s.approval, hash);
    assert.equal(s.calls, 0);
  });
});

test("waiting for an external dependency polls without spending restart or model budget", async (t) => {
  const f = setup(t, (p) => {
    p.phases[0].tasks[0].external = ["node", "-e", "process.exit(1)"];
  });
  let starts = 0;
  const outcome = await supervise(
    f.dir,
    { maxRestarts: 0, pollMs: 1_000 },
    (dir, approval) => {
      if (++starts === 2) writeFileSync(join(f.dir, "PAUSE"), "");
      return worker(
        `
      import { Offline } from "./examples/fixture.mjs";
      import { runWorker } from "./dist/supervisor.js";
      const [, dir, approval] = process.argv;
      process.send(await runWorker(dir,approval,new Offline()));
    `,
        dir,
        approval,
      );
    },
  );
  assert.deepEqual(outcome, { status: "PAUSED", restarts: 0 });
  assert.equal(starts, 2);
  inspect(f, (j, s) => {
    assert.equal(s.calls, 0);
    assert.equal(s.tasks.parse.status, "WAIT_EXTERNAL");
    assert.equal(j.events().filter((e) => e.kind === "DEFER").length, 1);
  });
});

test("final accepted phase can finish after a crash on the exact call budget", async (t) => {
  const f = setup(t, (p) => {
    p.limits.calls = 1;
    const phase = p.phases[0],
      task = phase.tasks[0];
    phase.checks = task.checks = [["node", "--version"]];
    task.decision = "auto";
  });
  let launches = 0;
  const outcome = await supervise(f.dir, { backoffMs: 100 }, (dir, approval) =>
    worker(
      `
    import { Offline } from "./examples/fixture.mjs";
    import { Journal } from "./dist/store.js";
    import { runWorker } from "./dist/supervisor.js";
    const [, dir, approval, inject] = process.argv;
    if (inject==="crash") {
      const save = Journal.prototype.save;
      Journal.prototype.save = function(...args) {
        const result = save.apply(this,args);
        if (args[1]==="PHASE_ACCEPTED") process.kill(process.pid,"SIGKILL");
        return result;
      };
    }
    process.send(await runWorker(dir,approval,new Offline()));
  `,
      dir,
      approval,
      launches++ ? "resume" : "crash",
    ),
  );
  assert.deepEqual(outcome, { status: "COMPLETE", restarts: 1 });
  inspect(f, (j, s) => {
    assert.equal(s.calls, 1);
    assert.equal(verify(j).status, "COMPLETE");
    assert.equal(j.events().filter((e) => e.kind === "CALL").length, 1);
    assert.equal(
      j.events().filter((e) => e.kind === "PHASE_ACCEPTED").length,
      1,
    );
  });
});

for (const interrupt of ["disconnect", "SIGTERM"]) {
  test(
    "worker cleans up an in-flight external check on " + interrupt,
    {
      skip: interrupt === "SIGTERM" && process.platform === "win32",
      timeout: 20_000,
    },
    async (t) => {
      const f = setup(t, (p, root) => {
        p.phases[0].tasks[0].external = [
          "node",
          "-e",
          `
        const fs=require("node:fs");
        fs.writeFileSync(process.argv[1],"started");
        setTimeout(()=> { fs.writeFileSync(process.argv[2],"orphan"); process.exit(1); },2000);
      `,
          join(root, "started"),
          join(root, "orphan"),
        ];
      });
      const child = spawn(
        process.execPath,
        ["dist/supervisor.js", "--worker", f.dir, f.approval],
        {
          windowsHide: true,
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        },
      );
      const closed = new Promise((resolve) => child.once("exit", resolve));
      try {
        const deadline = Date.now() + 10000;
        while (!existsSync(join(f.root, "started"))) {
          assert.ok(
            Date.now() < deadline && child.exitCode === null,
            "check did not start",
          );
          await delay(25);
        }
        if (interrupt === "disconnect") child.disconnect();
        else child.kill("SIGTERM");
        await closed;
        await delay(2100);
        assert.equal(existsSync(join(f.root, "orphan")), false);
        inspect(f, (_, s) => assert.equal(s.calls, 0));
      } finally {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
        await closed;
      }
    },
  );
}

for (const injection of ["before", "after"]) {
  test(
    "supervisor survives process death " +
      injection +
      " updating the integration ref",
    async (t) => {
      const f = setup(t);
      let launches = 0;
      const outcome = await supervise(
        f.dir,
        { backoffMs: 100 },
        (dir, approval) =>
          worker(
            `
      import { Offline } from "./examples/fixture.mjs";
      import { Workspace } from "./dist/workspace.js";
      import { runWorker } from "./dist/supervisor.js";
      const [, dir, approval, inject] = process.argv;
      if (inject !== "none") {
        const advance = Workspace.prototype.advance;
        Workspace.prototype.advance = function(...args) {
          if (inject === "after") advance.apply(this,args);
          process.kill(process.pid,"SIGKILL");
        };
      }
      process.send(await runWorker(dir, approval, new Offline()));
    `,
            dir,
            approval,
            launches++ ? "none" : injection,
          ),
      );
      assert.deepEqual(outcome, { status: "COMPLETE", restarts: 1 });
      assert.equal(launches, 2);
      inspect(f, (journal, s) => {
        assert.equal(verify(journal).status, "COMPLETE");
        const events = journal.events();
        assert.equal(events.filter((e) => e.kind === "PREPARED").length, 1);
        assert.equal(events.filter((e) => e.kind === "INTEGRATED").length, 1);
        const prepared = events.findIndex((e) => e.kind === "PREPARED");
        const after = events
          .slice(prepared + 1)
          .filter((e) => e.kind === "CALL");
        assert.deepEqual(
          after.map((e) => journal.read(e.object).data.role),
          ["phase"],
        );
        assert.equal(s.calls, events.filter((e) => e.kind === "CALL").length);
      });
      assert.deepEqual(await supervise(f.dir), {
        status: "COMPLETE",
        restarts: 0,
      });
    },
  );
}

test("CLI respects PAUSE and refuses an offline state without clearing the flag", (t) => {
  const f = setup(t);
  const pause = join(f.dir, "PAUSE");
  writeFileSync(pause, "pause");
  const result = spawnSync(
    process.execPath,
    ["dist/supervisor.js", "--state", f.dir],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 2, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "PAUSED");
  assert.ok(existsSync(pause));
  inspect(f, (j, s) => {
    assert.equal(s.calls, 0);
    assert.equal(j.events().length, 1);
  });
  const offline = fixture();
  t.after(offline.cleanup);
  offline.init();
  const rejected = spawnSync(
    process.execPath,
    ["dist/supervisor.js", "--state", offline.dir],
    { encoding: "utf8" },
  );
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /existing live run/);
});

test("worker validates approval, exclusive writer, deadlines, budgets and unsafe checkpoints", async (t) => {
  const f = setup(t);
  const runtime = new Offline();
  const execute = () => runWorker(f.dir, f.approval, runtime);
  await assert.rejects(
    runWorker(f.dir, "unapproved", runtime),
    /approval changed/,
  );
  const lock = new Journal(f.dir);
  try {
    await assert.rejects(execute(), /Another controller/);
  } finally {
    lock.close();
  }
  for (const kind of ["CALL", "REPLY", "CHECK", "BENCHMARK_START", "UNKNOWN"]) {
    inspect(f, (j, s) => {
      s.status = "RUNNING";
      j.save(s, kind);
    });
    await assert.rejects(execute(), /Manual recovery/);
  }
  inspect(f, (j, s) => {
    s.status = "READY";
    s.calls = s.plan.limits.calls;
    j.save(s, "MANUAL_RETRY");
  });
  assert.equal(await execute(), "CALL_LIMIT");
  inspect(f, (j, s) => {
    s.deadline = Date.now() - 1;
    j.save(s, "TIME_LIMIT");
  });
  assert.equal(await execute(), "TIME_LIMIT");
  assert.equal(runtime.calls.length, 0);
});

test("supervisor blocks unauthorized work and stops at the restart bound", async (t) => {
  const f = setup(t, (p) => (p.phases[0].authorized = false));
  assert.deepEqual(await supervise(f.dir), {
    status: "WAIT_AUTHORIZATION",
    restarts: 0,
  });
  await assert.rejects(
    supervise(f.dir, {}, () => worker('process.send("COMPLETE")')),
    /completion was not verified/,
  );
  await assert.rejects(
    supervise(f.dir, { maxRestarts: -1 }),
    /Invalid --max-restarts/,
  );
  let count = 0;
  await assert.rejects(
    supervise(f.dir, { maxRestarts: 1, backoffMs: 100 }, () => {
      count++;
      return worker("process.exit(9)");
    }),
    /restart limit/,
  );
  assert.equal(count, 2);
});

test("interruption stops the worker and releases the supervisor lease", async (t) => {
  const f = setup(t);
  const ac = new AbortController();
  let child;
  const task = supervise(f.dir, { signal: ac.signal }, () => {
    child = worker("setInterval(()=>{},1000)");
    return child;
  });
  try {
    await assert.rejects(supervise(f.dir), /Another supervisor/);
  } finally {
    ac.abort();
    assert.deepEqual(await task, { status: "INTERRUPTED", restarts: 0 });
  }
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  writeFileSync(join(f.dir, "PAUSE"), "");
  assert.equal((await supervise(f.dir)).status, "PAUSED");
});
