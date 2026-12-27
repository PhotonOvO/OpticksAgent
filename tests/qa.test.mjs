import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fixture, Offline, respond } from "../examples/fixture.mjs";
import { attachQA, proposeQA, qaRequest } from "../dist/qa.js";
import { digest, parsePlan } from "../dist/domain.js";
import { create, run, verify } from "../dist/controller.js";
import { Journal, extend } from "../dist/store.js";

const vectors = {
  cases: [
    { id: "zeros", purpose: "leading zeros", input: "0042", expected: "42" },
    {
      id: "negative",
      purpose: "reject negative",
      input: "-2",
      expected: "error",
    },
  ],
};
function setup(t) {
  const f = fixture((p) => {
    p.phases.length = 1;
    p.phases[0].tasks.length = 1;
    p.phases[0].tasks[0].decision = "auto";
    p.phases[0].checks = [["node", "parse.test.mjs"]];
  });
  t.after(f.cleanup);
  const driver = join(f.root, "driver.mjs");
  writeFileSync(
    driver,
    `
    import { pathToFileURL } from "node:url";
    import { resolve } from "node:path";
    const {id,input,expected}=JSON.parse(process.argv[2]);
    if(expected!==undefined)process.exit(1);
    const {parse}=await import(pathToFileURL(resolve("parse.mjs")));
    let observed="error";
    try { observed=String(parse(input)); } catch {}
    console.log(JSON.stringify({id,observed}));
  `,
  );
  return { ...f, driver };
}
function start(f, tests) {
  const plan = attachQA(f.plan, "P1", f.driver, tests);
  assert.equal(plan.phases[0].authorized, false);
  plan.phases[0].authorized = true;
  create(plan, f.repo, f.dir, "offline", digest({ repo: f.repo, plan }));
}

test("isolated QA receives no tools, approval rights or workspace and emits data only", async (t) => {
  const f = setup(t);
  const brief = "Format the decimal result or error";
  const approve = digest(qaRequest(f.plan, "P1", brief));
  const rt = {
    async ask(r) {
      assert.equal(r.role, "qa");
      assert.equal(r.workspace, undefined);
      assert.equal(r.grant, undefined);
      assert.equal(r.model, "deepseek/deepseek-v4-flash");
      return { data: vectors };
    },
  };
  await assert.rejects(
    proposeQA(f.plan, "P1", "different", rt, approve),
    /mismatch/,
  );
  const proposal = await proposeQA(f.plan, "P1", brief, rt, approve);
  assert.deepEqual(proposal.vectors, vectors);
  for (const v of [
    { ...vectors, cmd: ["sh"] },
    { cases: [] },
    { cases: [vectors.cases[0], vectors.cases[0]] },
  ]) {
    await assert.rejects(
      proposeQA(
        f.plan,
        "P1",
        brief,
        {
          async ask() {
            return { data: v };
          },
        },
        approve,
      ),
    );
  }
  const input = join(f.root, "vectors.json"),
    out = join(f.root, "draft.json");
  writeFileSync(input, JSON.stringify(proposal));
  const result = spawnSync(
    process.execPath,
    [
      "dist/cli.js",
      "qa-attach",
      "--runner",
      f.driver,
      "--input",
      input,
      "--output",
      out,
      "--id",
      "P1",
      "--plan",
      join(f.root, "plan.json"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const draft = parsePlan(JSON.parse(readFileSync(out, "utf8")));
  assert.deepEqual(draft.phases[0].qa.vectors, vectors);
  assert.equal(draft.phases[0].authorized, false);
});

test("QA independently checks actual candidate code and freezes cases and driver", async (t) => {
  const f = setup(t);
  start(f, vectors);
  const rt = new Offline();
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "COMPLETE", s.stopped?.reason);
  assert.equal(rt.calls.find((r) => r.role === "phase").input.qa.length, 2);
  assert.ok(!JSON.stringify(rt.calls).includes("leading zeros"));
  const j = new Journal(f.dir);
  try {
    verify(j);
    const plan = structuredClone(s.plan);
    plan.limits.calls++;
    plan.phases[0].qa.vectors.cases.pop();
    assert.throws(
      () => extend(j, s, plan, digest({ repo: f.repo, plan })),
      /Only additional/,
    );
    appendFileSync(f.driver, "\n// edited");
    assert.throws(() => verify(j), /driver changed/);
  } finally {
    j.close();
  }
});

test("normal checks passing cannot bypass a locked QA failure or leak expected values", async (t) => {
  const f = setup(t);
  f.plan.limits.repairs = 0;
  start(f, { cases: [{ ...vectors.cases[0], expected: "not-the-answer" }] });
  const rt = new Offline(respond);
  const s = await run(f.dir, rt, "offline");
  assert.equal(s.status, "GATE_FAILED");
  assert.equal(s.phases.length, 0);
  assert.equal(
    rt.calls.some((r) => r.role === "phase"),
    false,
  );
  assert.ok(!JSON.stringify(rt.calls).includes("not-the-answer"));
});
