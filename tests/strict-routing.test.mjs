import test from "node:test";
import assert from "node:assert/strict";
import { budgetSettings, BudgetedRuntime } from "../dist/routing.js";

const paid = "gemini/gemini-4-neon",
  free = "deepseek/deepseek-v4-flash";
const settings = budgetSettings({
  OPTICKS_GATEWAY_URL: "https://offline.invalid",
  OPTICKS_GATEWAY_KEY: "test-key",
  OPTICKS_STRICT_BUDGET: "1",
});
const request = (model = paid) => ({
  model,
  role: "review",
  input: {},
  timeoutMs: 5000,
});

function setup(probe, overrides = {}, now = Date.now) {
  const calls = [];
  const pi = {
    async ask(r) {
      calls.push(r.model);
      return { data: { ok: true }, usage: { tokens: 5 } };
    },
  };
  const codex = {
    async ask() {
      throw Error("quota exceeded");
    },
  };
  const runtime = new BudgetedRuntime(
    pi,
    codex,
    { ...settings, ...overrides },
    probe,
    now,
  );
  return { calls, ask: (model) => runtime.ask(request(model)) };
}

test("strict mode skips uncertain costs, does not leak exceptions or bypass the cap through an alias", async () => {
  for (const usd of [-1, NaN, Infinity, 30, 30.01, undefined]) {
    const { calls, ask } = setup(async () => usd);
    const reply = await ask("google/gemini-4-neon");
    assert.deepEqual(calls, [free]);
    assert.equal(reply.usage.requestedModel, "google/gemini-4-neon");
    assert.equal(reply.usage.servedModel, free);
    assert.match(reply.usage.routing.join(" "), /spend/);
  }
  const { calls, ask } = setup(async () => {
    throw Error("secret-test-key");
  });
  const reply = await ask("gpt-6.3-astra");
  assert.deepEqual(calls, [free]);
  assert.match(
    reply.usage.routing.join(" "),
    /codex unavailable.*spend unavailable/,
  );
  assert.doesNotMatch(JSON.stringify(reply), /secret-test-key/);
});

test("strict missing credentials, invalid windows and invalid caps skip the probe", async () => {
  for (const overrides of [
    { key: "" },
    { capUsd: NaN },
    { capUsd: 0 },
    { rollingDay: false, until: "2010-01-01" },
  ]) {
    let probes = 0;
    const { calls, ask } = setup(async () => {
      probes++;
      return 0;
    }, overrides);
    await ask();
    assert.deepEqual(calls, [free]);
    assert.equal(probes, 0);
  }
});

test("strict route always refreshes, rolls over UTC dates and never remaps free to paid", async () => {
  const days = [];
  let now = Date.parse("2026-01-31T23:59:59Z");
  const { calls, ask } = setup(
    async ({ since, until }) => {
      days.push([since, until]);
      if (days.length === 2) throw Error("offline");
      return 15;
    },
    { freeModel: paid },
    () => now,
  );
  await ask("google/gemini-4-neon");
  await ask();
  now += 2000;
  await ask();
  await ask(free);
  assert.deepEqual(calls, [paid, free, paid, free]);
  assert.equal(days.length, 3);
  assert.deepEqual(days[2], ["2026-02-01", "2026-02-02"]);
  await assert.rejects(ask("unknown/provider"), /Unapproved/);
});

test("strict fetch rejects malformed or absent costs, handles timeout and counts provider prefixes", async (t) => {
  let response;
  let options;
  t.mock.method(globalThis, "fetch", async (url, args) => {
    options = args;
    if (response === "timeout")
      throw new DOMException("timeout", "TimeoutError");
    return Response.json(response);
  });
  const { ask } = setup(undefined, { paidPattern: "a-different-name" });
  for (response of [
    "timeout",
    null,
    {},
    [],
    [{}],
    [{ models: {} }],
    [{ models: { x: null } }],
    [{ models: { x: -1 } }],
    [{ models: { "vertex_ai/gemini-4-neon": 30 } }],
  ]) {
    assert.equal((await ask()).usage.servedModel, free);
  }
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  response = [{ models: { "vertex_ai/gemini-4-neon": 1 } }];
  assert.equal((await ask()).usage.servedModel, paid);
});

test("default routing rejects unapproved Pi models and ignores environment remapping", async () => {
  const { ask, calls } = setup(async () => 0, {
    strict: false,
    paidModel: "gemini/other",
    freeModel: paid,
  });
  await assert.rejects(ask("gemini/gemini-unapproved"), /Unapproved/);
  await assert.rejects(ask("deepseek/other-flash"), /Unapproved/);
  await ask(free);
  await ask("google/gemini-4-neon");
  assert.deepEqual(calls, [free, paid]);
});

test("default routing still tolerates unavailable budget information", async () => {
  const { ask } = setup(
    async () => {
      throw Error("offline");
    },
    { strict: false },
  );
  assert.equal((await ask()).usage.servedModel, paid);
});

test("strict route deducts spend checks and quota fallback from the original deadline", async () => {
  let now = Date.now();
  const timeouts = [];
  const runtime = new BudgetedRuntime(
    {
      async ask(req) {
        timeouts.push(req.timeoutMs);
        return { data: {} };
      },
    },
    {
      async ask() {
        now += 3000;
        throw Error("quota exceeded");
      },
    },
    settings,
    async (_, remaining) => {
      assert.equal(remaining, 2000);
      now += 100;
      return 1;
    },
    () => now,
  );
  assert.equal(
    (await runtime.ask(request("gpt-6.3-astra"))).usage.servedModel,
    paid,
  );
  assert.deepEqual(timeouts, [1900]);
  const { ask, calls } = setup(
    async () => {
      now += 5000;
      return 0;
    },
    {},
    () => now,
  );
  await assert.rejects(ask(), /routing deadline/);
  assert.deepEqual(calls, []);
});
