import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  fixture,
  Offline,
  respond,
  fork,
  advice,
  approved,
} from "../examples/fixture.mjs";
import { run, create, verify, Controller, boundedDiff } from "../dist/controller.js";
import { Journal, affected, revoke, extend } from "../dist/store.js";
import {
  digest,
  parsePlan,
  validateChoice,
  rank,
  approve,
  OperationalError,
} from "../dist/domain.js";
import { Workspace, git, checkedPath, commitMessage } from "../dist/workspace.js";

function setup(t, fn) {
  const f = fixture(fn);
  t.after(f.cleanup);
  f.init();
  return f;
}
function single(p) {
  p.phases.length = 1;
  p.phases[0].tasks.length = 1;
  p.phases[0].checks = [["node", "parse.test.mjs"]];
}
function inspect(f, fn) {
  const j = new Journal(f.dir);
  try {
    return fn(j, j.load());
  } finally {
    j.close();
  }
}
test("a cumulative diff over the review budget keeps the stat and whole file sections", () => {
  const file = (n) => `diff --git a/f${n}.txt b/f${n}.txt\n` + ("+x\n".repeat(50));
  const diff = Array.from({ length: 10 }, (_, i) => file(i)).join("");
  assert.equal(boundedDiff(diff, diff.length + 10), diff);
  const small = boundedDiff(diff, 600);
  assert.ok(small.length < diff.length);
  assert.match(small, /compacted to fit/);
  assert.match(small, /f0\.txt/);
  // Sections that fit are whole diffs, not half hunks.
  assert.ok(small.includes("diff --git a/f0.txt b/f0.txt"));
});
test("hosted commit messages follow the repository convention without task or decision ids", (t) => {
  // Explicit conventional message wins, subject and body split cleanly.
  const explicit = commitMessage({
    id: "A111",
    title: "A111 destructor order",
    commit:
      "feat(rhi): assert the destructor order\n\nDrain uploads and frame slots first, then release the surface.\n",
  });
  assert.equal(explicit.subject, "feat(rhi): assert the destructor order");
  assert.equal(
    explicit.body,
    "Drain uploads and frame slots first, then release the surface.",
  );
  // Without an explicit message the task id and decision marker are stripped.
  const derived = commitMessage({ id: "T9", title: "A108 migrate frame consumers [D4]" });
  assert.equal(derived.subject, "feat: migrate frame consumers");
  assert.doesNotMatch(derived.subject, /A108|D4|T9/);
});
test("strict plan, scope, dependency and budget validation", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  for (const change of [
    (p) => (p.limits.calls = "0"),
    (p) => (p.limits.calls = 0),
    (p) => (p.phases[0].goal = ""),
    (p) => (p.phases[0].tasks[0].dependsOn = ["format"]),
    (p) => (p.phases[0].tasks[0].files = ["../escape"]),
    (p) => (p.models.routine = "openai/gpt"),
    (p) => (p.phases[0].tasks[0].files = ["package.json"]),
    (p) => (p.environment = { groups: ["bad"], allow: [] }),
    (p) => (p.repository = "weird"),
  ]) {
    const p = structuredClone(f.plan);
    change(p);
    assert.throws(() => parsePlan(p));
  }
  assert.throws(
    () => create(f.plan, f.repo, f.dir, "live", "wrong"),
    /Approval/,
  );
  assert.equal(existsSync(f.dir), false);
});
test("strict approval rejects prose, string flags, and non-conformance", () => {
  for (const s of [
    "not approved",
    { ...approved, approve: "true" },
    { ...approved, conforms: false },
    { ...approved, approve: false },
  ])
    assert.throws(() => approve(s));
});
test("uncertainty is a range, vetoes and rejected alternatives cannot disappear", () => {
  const [, b] = rank(fork);
  assert.ok(b.high > b.low);
  const bad = structuredClone(fork);
  bad.options[0].violations = ["breaks compatibility"];
  assert.throws(() => validateChoice(bad, advice));
  assert.throws(() => validateChoice(fork, { ...advice, rejections: [] }));
  assert.throws(() =>
    rank({ ...fork, options: [fork.options[0], fork.options[0]] }),
  );
});
test("two real Git phases, source-bound Q&A, review, verification and idempotent resume", async (t) => {
  const f = setup(t),
    rt = new Offline();
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE");
  assert.equal(s.phases.length, 2);
  assert.equal(s.calls, 11);
  const judges = rt.calls.filter((x) => x.role === "judge");
  assert.equal(judges.length, 2);
  assert.equal(judges[0].input.head, judges[1].input.head);
  assert.match(
    judges[1].input.sources.find((x) => x.path === "policy.md").text,
    /overflow/,
  );
  const reviewer = rt.calls.find((x) => x.role === "review");
  assert.equal(reviewer.input.adopted.advice.choice, "A");
  assert.match(reviewer.input.candidate.diff, /Number.isSafeInteger/);
  assert.equal(git(f.repo, "rev-parse", "HEAD"), f.plan.base);
  assert.equal(git(f.repo, "status", "--porcelain"), "");
  assert.equal(new Workspace(f.dir).head(), s.head);
  assert.equal((await run(f.dir, rt, "offline")).calls, 11);
  await assert.rejects(run(f.dir, rt, "live"), /mode mismatch/);
  inspect(f, (j, state) => {
    assert.equal(verify(j).phases, 2);
    assert.deepEqual(affected(state, "D1").tasks, ["parse", "format"]);
    revoke(j, state, "D1", "Prefer reusable grammar");
    assert.equal(state.tasks.label.status, "DONE");
    assert.equal(state.tasks.format.status, "READY");
    assert.equal(state.phases.length, 0);
    assert.equal(state.decisions[0].status, "REVOKED");
  });
});
test("rejected review consumes retries but never starves independent work", async (t) => {
  const f = setup(t);
  const rt = new Offline((r) =>
    r.role === "review" && r.input.task.id === "parse"
      ? { ...approved, approve: false, reason: "Change is not acceptable" }
      : respond(r),
  );
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "PARTIAL_DEFERRED");
  assert.equal(s.tasks.parse.status, "EXHAUSTED");
  assert.equal(s.tasks.label.status, "DONE");
  assert.equal(s.tasks.format.status, "READY");
  assert.equal(s.phases.length, 0);
  assert.ok(s.lessons.length >= 2);
  assert.equal(
    git(
      new Workspace(f.dir).repo,
      "ls-tree",
      "--name-only",
      s.head,
      "parse.mjs",
    ),
    "",
  );
  // The retry sees the rejected candidate diff instead of restarting blind.
  const retries = rt.calls.filter(
    (c) => c.role === "engineer" && c.input.task.id === "parse",
  );
  assert.ok(retries.length > 1);
  assert.ok(
    retries.some((c) => c.input.previousAttempt && c.input.previousAttempt.diff.includes("parse.mjs")),
    "rejected candidate diff is carried into the next attempt",
  );
});
test("external wait does not spend model calls, resume rechecks availability", async (t) => {
  const f = setup(
    t,
    (p, root) =>
      (p.phases[0].tasks[0].external = [
        "node",
        "-e",
        "process.exit(require('fs').existsSync(process.argv[1])?0:1)",
        join(root, "ready"),
      ]),
  );
  const rt = new Offline();
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.tasks.parse.status, "WAIT_EXTERNAL");
  assert.equal(s.tasks.label.status, "DONE");
  assert.equal(s.calls, 2);
  assert.equal((await run(f.dir, rt, "offline")).calls, 2);
  writeFileSync(join(f.root, "ready"), "yes");
  assert.equal((await run(f.dir, rt, "offline")).status, "COMPLETE");
});
test("pause, exclusive writer, exact budget debit and denied next phase", async (t) => {
  const f = setup(t, (p) => {
    p.limits.calls = 1;
  });
  inspect(f, () => assert.throws(() => new Journal(f.dir), /owns/));
  writeFileSync(join(f.dir, "PAUSE"), "");
  const rt = new Offline();
  assert.equal((await run(f.dir, rt, "offline")).status, "PAUSED");
  assert.equal((await run(f.dir, rt, "offline", true)).status, "CALL_LIMIT");
  assert.equal(rt.calls.length, 1);
  const other = setup(t, (p) => (p.phases[0].authorized = false));
  assert.equal(
    (await run(other.dir, rt, "offline")).status,
    "WAIT_AUTHORIZATION",
  );
  assert.equal(rt.calls.length, 1);
});
test("no unrelated write or evidence request can escape the contract", async (t) => {
  const f = setup(t, single);
  const rt = new Offline((r) =>
    r.role === "judge"
      ? { ...advice, action: "evidence", sources: ["private.key"] }
      : respond(r),
  );
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.tasks.parse.status, "EXHAUSTED");
  assert.equal(s.head, f.plan.base);
  const g = setup(t, single);
  const other = await run(
    g.dir,
    new Offline((r) =>
      r.input.adopted && r.role === "engineer"
        ? { ...respond(r), changes: [{ path: "parse.test.mjs", content: "" }] }
        : respond(r),
    ),
    "offline",
  );
  assert.match(other.tasks.parse.reason, /Undeclared/);
  if (process.platform !== "win32") {
    symlinkSync(g.root, join(g.repo, "link"));
    assert.throws(() => checkedPath(g.repo, "link/file"), /Symlink/);
  }
});
test("crash after ref update resumes PREPARED without repeating paid work", async (t) => {
  const f = setup(t, single),
    rt = new Offline(),
    j = new Journal(f.dir);
  try {
    const c = new Controller(j, j.load(), rt);
    const advance = c.ws.advance.bind(c.ws);
    c.ws.advance = (...args) => {
      advance(...args);
      throw Error("simulated crash");
    };
    await assert.rejects(c.run(), /simulated crash/);
    assert.ok(j.load().prepared);
  } finally {
    j.close();
  }
  const n = rt.calls.length;
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE");
  assert.equal(rt.calls.length, n + 1);
  const patch = execFileSync(process.execPath, [
    "dist/cli.js",
    "export",
    "--state",
    f.dir,
  ]);
  execFileSync("git", ["apply", "--check"], { input: patch, cwd: f.repo });
});
test("phase rejection never yields COMPLETE, corrupt evidence and changed snapshot fail verification", async (t) => {
  const f = setup(t, single);
  const s = await run(
    f.dir,
    new Offline((r) =>
      r.role === "phase" ? { ...approved, approve: false } : respond(r),
    ),
    "offline",
  );
  assert.equal(s.status, "GATE_FAILED");
  assert.equal(s.phases.length, 0);
  inspect(f, (j, state) => {
    const file = join(f.dir, "objects", j.events()[0].object);
    const old = readFileSync(file);
    writeFileSync(file, "{}");
    assert.throws(() => verify(j), /Evidence mismatch/);
    writeFileSync(file, old);
    state.status = "COMPLETE";
    j.db.prepare("UPDATE snapshot SET value=?").run(JSON.stringify(state));
    assert.throws(() => verify(j), /diverges/);
  });
});
test("a later candidate breaking a previously accepted check blocks the next phase", async (t) => {
  const f = setup(t, (p) => {
    p.limits.repairs = 0;
    p.phases[1].tasks[0].files.push("label.mjs");
    p.phases[1].tasks[0].checks = [["node", "--check", "format.mjs"]];
    p.phases[1].checks = [["node", "--check", "format.mjs"]];
  });
  const rt = new Offline((r) => {
    const out = respond(r);
    if (r.role === "engineer" && r.input.task.id === "format")
      out.changes.push({
        path: "label.mjs",
        content: "export const label = 'bad'\n",
      });
    return out;
  });
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "GATE_FAILED");
  assert.equal(s.phases.length, 1);
});
test("final regression schedules a bounded repair with original acceptance checks", async (t) => {
  const f = setup(t, (p) => {
    p.phases[1].tasks[0].files.push("label.mjs");
    p.phases[1].tasks[0].checks = [["node", "--check", "format.mjs"]];
  });
  const rt = new Offline((r) => {
    const out = respond(r);
    if (r.role === "engineer" && r.input.task.id === "format") {
      if (r.input.repairChecks)
        return {
          ...out,
          changes: [
            { path: "label.mjs", content: "export const label = 'count'\n" },
          ],
        };
      out.changes.push({
        path: "label.mjs",
        content: "export const label = 'bad'\n",
      });
    }
    return out;
  });
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE");
  assert.equal(s.repairs.length, 1);
  assert.equal(s.repairs[0].task, "format");
  // The repair is resolved by the integration that carried it, so a status
  // panel can tell an open repair from an already resolved one.
  assert.ok(s.repairs[0].resolved, "repair records the resolving commit");
  assert.equal(s.stopped.status, "COMPLETE");
  assert.equal(s.stopped.reason, undefined);
});
test("new approval can extend budget and phases without changing task authority", (t) => {
  const f = setup(t, (p) => (p.phases[1].authorized = false));
  inspect(f, (j, s) => {
    const next = structuredClone(s.plan);
    next.phases[1].authorized = true;
    next.limits.calls += 4;
    const wrong = structuredClone(next);
    wrong.phases[1].tasks[0].files.push("other.mjs");
    assert.throws(
      () => extend(j, s, wrong, digest({ repo: f.repo, plan: wrong })),
      /Only additional/,
    );
    extend(j, s, next, digest({ repo: f.repo, plan: next }));
    assert.equal(j.load().plan.phases[1].authorized, true);
    // Resource limits may widen (a bigger context budget), never shrink.
    const wider = structuredClone(next);
    wider.limits.maxContextBytes = 480000;
    extend(j, j.load(), wider, digest({ repo: f.repo, plan: wider }));
    assert.equal(j.load().plan.limits.maxContextBytes, 480000);
    // A phase scope may widen (never narrow), e.g. to authorize a header the
    // reviewer requires.
    const scoped = structuredClone(wider);
    scoped.phases[0].scope = [...(scoped.phases[0].scope ?? []), "extra"];
    extend(j, j.load(), scoped, digest({ repo: f.repo, plan: scoped }));
    assert.deepEqual(j.load().plan.phases[0].scope, ["extra"]);
    const narrowedScope = structuredClone(scoped);
    narrowedScope.phases[0].scope = [];
    assert.throws(
      () => extend(j, j.load(), narrowedScope, digest({ repo: f.repo, plan: narrowedScope })),
      /Scope narrowing/,
    );
    // The owner may also re-route a model through extend (new approval hash).
    const rerouted = structuredClone(scoped);
    rerouted.models.engineering = "deepseek/deepseek-v4-flash";
    extend(j, j.load(), rerouted, digest({ repo: f.repo, plan: rerouted }));
    assert.equal(j.load().plan.models.engineering, "deepseek/deepseek-v4-flash");
    // Prompt-side guidance (no write authority) may be updated too.
    const guided = structuredClone(rerouted);
    guided.design = rerouted.design + " Extra owner guidance.";
    extend(j, j.load(), guided, digest({ repo: f.repo, plan: guided }));
    assert.match(j.load().plan.design, /Extra owner guidance/);
    const narrower = structuredClone(scoped);
    narrower.limits.maxContextBytes = 96000;
    assert.throws(
      () => extend(j, j.load(), narrower, digest({ repo: f.repo, plan: narrower })),
      /Budget decrease/,
    );
    assert.equal(j.load().plan.limits.calls, next.limits.calls);
  });
});
test("revocation results in a new decision, preserves previous evidence and skips unrelated work", async (t) => {
  const f = setup(t, single);
  const first = await run(f.dir, new Offline(), "offline");
  inspect(f, (j, s) => revoke(j, s, "D1", "Use a character scan"));
  const rt = new Offline((r) => {
    const out = structuredClone(respond(r));
    if (out.kind === "decision")
      out.options[0].design = "Scan character codes to validate decimal digits";
    if (out.kind === "edit")
      out.changes[0].content =
        "export function parse(s) { if (!s.length || [...s].some(c=>c<'0'||c>'9') || !Number.isSafeInteger(+s)) throw Error('bad'); return +s }\n";
    return out;
  });
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE");
  assert.notEqual(first.head, s.head);
  assert.deepEqual(
    s.decisions.map((d) => d.status),
    ["REVOKED", "ADOPTED"],
  );
  assert.equal(s.decisions[0].commit, first.head);
  assert.match(rt.calls[0].input.lastFailure, /character scan/);
});

test("controlled replan inserts scoped prerequisites and keeps frozen acceptance", async (t) => {
  const base = (p) => {
    single(p);
    p.phases[0].scope = ["sub"];
    p.phases[0].tasks[0].files = ["sub/parse.mjs"];
    p.phases[0].tasks[0].context = ["parse.test.mjs"];
    p.phases[0].tasks[0].checks = [["node", "--check", "sub/parse.mjs"]];
    p.phases[0].checks = [["node", "--check", "sub/parse.mjs"]];
  };
  const f = setup(t, base);
  let replanned = false;
  const rt = new Offline((r) => {
    if (
      r.role === "engineer" &&
      r.input.task.id === "parse" &&
      !r.input.adopted &&
      !replanned
    ) {
      replanned = true;
      return {
        kind: "replan",
        phase: "P1",
        tasks: [
          {
            id: "helper",
            title: "Add helper module first",
            files: ["sub/helper.mjs"],
            checks: [["node", "--check", "sub/helper.mjs"]],
          },
        ],
        reason: "The parser needs a shared helper before validation",
      };
    }
    if (r.role === "engineer" && r.input.task.id === "helper")
      return {
        kind: "edit",
        choice: null,
        summary: "Add helper",
        changes: [
          { path: "sub/helper.mjs", content: "export const helper = 1\n" },
        ],
      };
    return respond(r);
  });
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE");
  assert.equal(s.replans.length, 1);
  assert.equal(s.tasks.helper.status, "DONE");
  assert.ok(s.plan.phases[0].tasks.some((x) => x.id === "helper"));
  assert.deepEqual(
    s.plan.phases[0].tasks.find((x) => x.id === "parse").dependsOn,
    ["helper"],
  );
  assert.deepEqual(s.plan.phases[0].checks, [
    ["node", "--check", "sub/parse.mjs"],
  ]);
  inspect(f, (j) => verify(j));
});
test("replan outside the module scope is rejected without mutating the approved plan", async (t) => {
  const f = setup(t, (p) => {
    single(p);
    p.phases[0].scope = ["sub"];
    p.phases[0].tasks[0].files = ["sub/parse.mjs"];
    p.phases[0].tasks[0].checks = [["node", "--check", "sub/parse.mjs"]];
    p.phases[0].checks = [["node", "--check", "sub/parse.mjs"]];
  });
  const rt = new Offline((r) =>
    r.role === "engineer" && !r.input.adopted
      ? {
          kind: "replan",
          phase: "P1",
          tasks: [
            {
              id: "rogue",
              title: "Write outside scope",
              files: ["other/x.mjs"],
              checks: [["node", "--check", "other/x.mjs"]],
            },
          ],
          reason: "Invalid boundary crossing",
        }
      : respond(r),
  );
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.tasks.parse.status, "EXHAUSTED");
  assert.equal(s.replans.length, 0);
  assert.match(s.tasks.parse.reason, /scope/);
  assert.equal(s.plan.phases[0].tasks.length, 1);
});
test("phase module scope allows new files while protected paths stay locked", async (t) => {
  const f = setup(t, (p) => {
    single(p);
    p.phases[0].tasks[0].files = [];
    p.phases[0].tasks[0].decision = "auto";
    p.phases[0].scope = ["src"];
    p.phases[0].tasks[0].checks = [["node", "--check", "src/new.mjs"]];
    p.phases[0].checks = [["node", "--check", "src/new.mjs"]];
  });
  const rt = new Offline((r) =>
    r.role === "engineer"
      ? {
          kind: "edit",
          choice: null,
          summary: "New module",
          changes: [{ path: "src/new.mjs", content: "export const x = 1\n" }],
        }
      : respond(r),
  );
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE");
  assert.match(
    git(new Workspace(f.dir).repo, "show", s.head + ":src/new.mjs"),
    /export const x = 1/,
  );
  const g = setup(t, (p) => {
    single(p);
    p.phases[0].tasks[0].files = [];
    p.phases[0].tasks[0].decision = "auto";
    p.phases[0].scope = [".github"];
    p.phases[0].tasks[0].checks = [["node", "--check", ".github/ci.yml"]];
    p.phases[0].checks = [["node", "--check", ".github/ci.yml"]];
  });
  const blocked = await run(
    g.dir,
    new Offline((r) =>
      r.role === "engineer"
        ? {
            kind: "edit",
            choice: null,
            summary: "Edit CI",
            changes: [{ path: ".github/ci.yml", content: "x: 1\n" }],
          }
        : respond(r),
    ),
    "offline",
  );
  assert.equal(blocked.tasks.parse.status, "EXHAUSTED");
  assert.match(blocked.tasks.parse.reason, /Protected/);
});
test("operational faults retry independently without polluting lessons", async (t) => {
  const f = setup(t, single);
  let failed = false;
  const rt = new Offline((r) => {
    if (r.role === "engineer" && !failed) {
      failed = true;
      throw new OperationalError("network", "connect ETIMEDOUT");
    }
    return respond(r);
  });
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE");
  assert.equal(s.lessons.length, 0);
  assert.equal(s.tasks.parse.tries, 0);
  inspect(f, (j) => {
    assert.ok(j.events().some((e) => e.kind === "FAULT"));
  });
});
test("decisions and failures persist as structured markdown with applicability conditions", async (t) => {
  const f = setup(t);
  const s = await run(f.dir, new Offline(), "offline");
  assert.equal(s.status, "COMPLETE");
  const decisionFile = join(f.dir, "knowledge", "decisions", "D1.md");
  assert.ok(existsSync(decisionFile));
  const md = readFileSync(decisionFile, "utf8");
  assert.match(md, /^---/);
  assert.match(md, /## 适用条件/);
  assert.match(md, /parse\.mjs/);
  assert.match(md, /## 落选方案/);
  const g = setup(t, (p) => {
    single(p);
    p.phases[0].tasks[0].decision = "auto";
  });
  const failed = await run(
    g.dir,
    new Offline((r) =>
      r.role === "engineer"
        ? {
            kind: "edit",
            choice: null,
            summary: "Bad implementation",
            changes: [
              {
                path: "parse.mjs",
                content: "export function parse(){throw Error('bad')}\n",
              },
            ],
          }
        : respond(r),
    ),
    "offline",
  );
  assert.equal(failed.tasks.parse.status, "EXHAUSTED");
  assert.ok(failed.lessons.length >= 1);
  assert.match(failed.lessons[0].markdown, /## 适用条件/);
  assert.ok(
    existsSync(
      join(g.dir, "knowledge", "lessons", failed.lessons[0].id + ".md"),
    ),
  );
});
test("revocation restores downstream tasks by re-verification without reimplementation", async (t) => {
  const f = setup(t);
  const first = await run(f.dir, new Offline(), "offline");
  assert.equal(first.status, "COMPLETE");
  inspect(f, (j, s) => revoke(j, s, "D1", "Prefer a character scan"));
  const rt = new Offline((r) => {
    const out = structuredClone(respond(r));
    if (out.kind === "decision")
      out.options[0].design = "Scan character codes to validate decimal digits";
    if (out.kind === "edit" && r.input.task?.id === "parse" && r.input.adopted)
      out.changes[0].content =
        "export function parse(s) { if (!s.length || [...s].some(c=>c<'0'||c>'9') || !Number.isSafeInteger(+s)) throw Error('bad'); return +s }\n";
    return out;
  });
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE");
  assert.equal(
    rt.calls.filter(
      (x) => x.role === "engineer" && x.input.task?.id === "format",
    ).length,
    0,
  );
  assert.equal(s.tasks.format.status, "DONE");
  assert.ok(!s.tasks.format.reverify);
});
test("shared object store and plan-declared environment whitelist", async (t) => {
  process.env.OPTICKS_TEST_VAR = "yes";
  process.env.OPTICKS_DENIED = "secret";
  t.after(() => {
    delete process.env.OPTICKS_TEST_VAR;
    delete process.env.OPTICKS_DENIED;
  });
  const f = setup(t, (p) => {
    single(p);
    p.repository = "shared";
    p.environment = {
      groups: ["path", "base", "locale", "temp"],
      allow: ["OPTICKS_TEST_VAR"],
    };
    p.phases[0].tasks[0].decision = "auto";
    const envCheck = [
      ["node", "-e", "if(process.env.OPTICKS_TEST_VAR!=='yes')process.exit(1)"],
      ["node", "-e", "if(process.env.OPTICKS_DENIED)process.exit(1)"],
    ];
    p.phases[0].tasks[0].checks = envCheck;
    p.phases[0].checks = envCheck;
  });
  assert.ok(
    existsSync(
      join(f.dir, "repository", ".git", "objects", "info", "alternates"),
    ),
  );
  const s = await run(f.dir, new Offline(), "offline");
  assert.equal(s.status, "COMPLETE");
});
