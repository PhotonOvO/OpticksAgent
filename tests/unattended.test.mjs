import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, Offline } from "../examples/fixture.mjs";
import { run } from "../dist/controller.js";
import { digest, parsePlan } from "../dist/domain.js";
import { Journal, extend } from "../dist/store.js";

function scenario(t, configure) {
  const f = fixture(configure);
  t.after(f.cleanup);
  f.init();
  return f;
}

test("only approved Pi IDs can enter new plans", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  for (const [role, id] of [
    ["routine", "deepseek/other-flash"],
    ["engineering", "gemini/gemini-unapproved"],
    ["strategic", "google/gemini-4-neon"],
  ]) {
    const p = structuredClone(f.plan);
    p.models[role] = id;
    assert.throws(() => parsePlan(p));
  }
});

// Each restart gets a fresh runtime. Only the journal can carry state forward.
for (const [status, configure, paused] of [
  ["WAIT_AUTHORIZATION", (p) => (p.phases[0].authorized = false)],
  ["CALL_LIMIT", (p) => (p.limits.calls = 1)],
  ["PAUSED", () => {}, true],
]) {
  test(`restart preserves ${status} without additional model calls`, async (t) => {
    const f = scenario(t, configure);
    if (paused) writeFileSync(join(f.dir, "PAUSE"), "");
    const first = await run(f.dir, new Offline(), "offline");
    assert.equal(first.status, status);
    assert.equal(first.calls, status === "CALL_LIMIT" ? 1 : 0);
    const fresh = new Offline();
    const next = await run(f.dir, fresh, "offline");
    assert.equal(next.status, status);
    assert.equal(fresh.calls.length, 0);
    for (const key of ["calls", "head", "approval", "deadline"])
      assert.equal(next[key], first[key], key);
  });
}

for (const [name, change] of [
  ["replace a task check", (p) => (p.phases[0].tasks[0].checks = [["node", "--version"]])],
  ["drop a phase check", (p) => p.phases[0].checks.pop()],
  ["reduce the retry limit", (p) => p.limits.attempts--],
  ["reuse a stale approval", null],
]) {
  test(`a budget extension cannot silently ${name}`, (t) => {
    const f = scenario(t);
    const journal = new Journal(f.dir);
    try {
      const state = journal.load();
      const original = structuredClone(state);
      const valid = structuredClone(state.approvedPlan);
      valid.limits.calls++;
      const approve = (plan) => digest({ repo: f.repo, plan });
      const invalid = structuredClone(valid);
      change?.(invalid);
      const hash = change ? approve(invalid) : state.approval;
      assert.throws(() => extend(journal, state, invalid, hash));
      assert.deepEqual(state, original);
      assert.deepEqual(journal.load(), original);
      // The rejected attempt must not prevent a subsequent legitimate extension.
      extend(journal, state, valid, approve(valid));
      assert.deepEqual(journal.load().approvedPlan, valid);
    } finally {
      journal.close();
    }
  });
}
