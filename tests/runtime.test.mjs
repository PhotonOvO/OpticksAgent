import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PiRuntime } from "../dist/runtime/pi.js";
import { CodexRuntime, parseStream } from "../dist/runtime/codex.js";
import {
  BudgetedRuntime,
  budgetSettings,
  quotaResetAt,
} from "../dist/routing.js";
import { OperationalError } from "../dist/domain.js";
import { approved, fork } from "../examples/fixture.mjs";

const stream = [
  { type: "thread.started" },
  { type: "turn.started" },
  {
    type: "item.completed",
    item: { type: "agent_message", text: JSON.stringify(approved) },
  },
  { type: "turn.completed", usage: { input_tokens: 200 } },
];
const encode = (es) => es.map((e) => JSON.stringify(e)).join("\n");
test("Codex JSONL allows read-only exploration events but rejects truncated, non-JSON, write and multiple-result replies", () => {
  assert.deepEqual(parseStream(encode(stream)).data, approved);
  const explored = [
    stream[0],
    stream[1],
    {
      type: "item.completed",
      item: { type: "command_execution", command: "cat src/a.ts" },
    },
    ...stream.slice(2),
  ];
  assert.deepEqual(parseStream(encode(explored)).data, approved);
  for (const events of [
    stream.slice(0, -1),
    [...stream, stream[2]],
    [...stream.slice(0, 2), stream[2], stream[2], stream[3]],
    [
      stream[1],
      { type: "item.completed", item: { type: "file_change" } },
      ...stream.slice(2),
    ],
  ]) {
    assert.throws(() => parseStream(encode(events)));
  }
  assert.throws(() => parseStream("approved"));
});
test("Codex commentary messages stay out of the result and stream defects are operational faults", () => {
  // Codex 0.177 emits a commentary agent_message before exploring the worktree.
  const commentary = [
    stream[0],
    stream[1],
    {
      type: "item.completed",
      item: {
        type: "agent_message",
        phase: "commentary",
        text: "Opening the file",
      },
    },
    {
      type: "item.completed",
      item: { type: "command_execution", command: "cat a" },
    },
    { ...stream[2], item: { ...stream[2].item, phase: "final_answer" } },
    stream[3],
  ];
  assert.deepEqual(parseStream(encode(commentary)).data, approved);
  // A write-mode engineer session may report apply_patch edits; read-only
  // judge/phase streams must still reject them.
  const edited = [
    stream[0],
    stream[1],
    { type: "item.completed", item: { type: "file_change", path: "a.mjs" } },
    { ...stream[2], item: { ...stream[2].item, phase: "final_answer" } },
    stream[3],
  ];
  assert.deepEqual(
    parseStream(encode(edited), { allowEdits: true }).data,
    approved,
  );
  assert.throws(() => parseStream(encode(edited)));
  // Two final answers are still ambiguous.
  const twoFinal = [
    stream[0],
    stream[1],
    { ...stream[2], item: { ...stream[2].item, phase: "final_answer" } },
    { ...stream[2], item: { ...stream[2].item, phase: "final_answer" } },
    stream[3],
  ];
  for (const events of [
    twoFinal,
    stream.slice(0, -1),
    [...stream, stream[2]],
  ]) {
    assert.throws(
      () => parseStream(encode(events)),
      (e) => e instanceof OperationalError && e.fault === "format",
    );
  }
});
test(
  "Codex adapter via local fixture executable, no model contacted",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "fake-cli-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const exe = join(dir, "codex");
    writeFileSync(
      exe,
      `#!/usr/bin/env node
const a=process.argv.slice(2)
for(const flag of ['exec','--json','--ephemeral','read-only','--output-schema','gpt-6.3-astra']) if(!a.includes(flag))process.exit(1)
if(JSON.parse(require('fs').readFileSync(0,'utf8')).evidence.head!=='abc')process.exit(2)
console.log(` +
        JSON.stringify(encode(stream)) +
        ")\n",
      { mode: 0o755 },
    );
    const rt = new CodexRuntime(exe);
    const req = {
      role: "phase",
      model: "gpt-6.3-astra",
      input: { head: "abc" },
      timeoutMs: 5000,
    };
    assert.deepEqual((await rt.ask(req)).data, approved);
    await assert.rejects(rt.ask({ ...req, role: "engineer" }));
    // Read-only full-repository exploration runs inside the isolated worktree.
    const workspace = join(dir, "worktree");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "marker.txt"), "visible");
    const exe2 = join(dir, "codex-explore");
    writeFileSync(
      exe2,
      `#!/usr/bin/env node
const a=process.argv.slice(2)
const fs=require('fs')
for(const flag of ['exec','--json','--ephemeral','read-only','--output-schema']) if(!a.includes(flag))process.exit(1)
if(a.includes('shell_tool'))process.exit(3)
if(!fs.existsSync('marker.txt'))process.exit(4)
if(JSON.parse(fs.readFileSync(0,'utf8')).evidence.head!=='abc')process.exit(2)
console.log(` +
        JSON.stringify(encode(stream)) +
        ")\n",
      { mode: 0o755 },
    );
    assert.deepEqual(
      (await new CodexRuntime(exe2).ask({ ...req, workspace })).data,
      approved,
    );
  },
);
test("quota reset time is parsed and clamped to the future", () => {
  const now = new Date(2026, 11, 17, 12, 0, 0).getTime();
  const at = quotaResetAt(
    "You've hit your usage limit. try again at 9:37 PM.",
    now,
  );
  assert.ok(at && at > now);
  assert.equal(new Date(at).getHours(), 21);
  // A time already past today rolls over to tomorrow.
  const soon = quotaResetAt("try again at 9:00 AM", now);
  assert.ok(soon && soon > now && new Date(soon).getDate() === 18);
  assert.equal(quotaResetAt("no time here", now), undefined);
});
test("strategic channel prefers Codex, then metered Pi, then free Pi under a spend cap", async () => {
  const settings = {
    ...budgetSettings({}),
    capUsd: 30,
    paidModel: "gemini/gemini-4-neon",
    freeModel: "deepseek/deepseek-v4-flash",
    codexModel: "gpt-6.3-astra",
    paidPattern: "gemini-4-neon",
    cooldownMs: 60_000,
    key: "k",
  };
  const stub = (fail = false) => ({
    calls: [],
    async ask(r) {
      this.calls.push(r.model);
      if (fail)
        throw new OperationalError(
          "transport",
          "You've hit your usage limit. try again at 2:30 PM.",
        );
      return { data: { ok: true }, usage: { tokens: 1 } };
    },
  });
  const req = (model) => ({ role: "judge", model, input: {}, timeoutMs: 1000 });

  // Under the cap with a healthy Codex: Codex serves, Pi is untouched.
  const pi = stub(),
    codex = stub();
  const rt = new BudgetedRuntime(pi, codex, settings, async () => 12.5);
  let reply = await rt.ask(req("gpt-6.3-astra"));
  assert.deepEqual(codex.calls, ["gpt-6.3-astra"]);
  assert.deepEqual(pi.calls, []);
  assert.equal(reply.usage.servedModel, "gpt-6.3-astra");

  // Codex quota exhausted: fall back to the metered Pi model and remember it.
  const pi2 = stub(),
    codex2 = stub(true);
  const rt2 = new BudgetedRuntime(
    pi2,
    codex2,
    settings,
    async () => 12.5,
    () => 1000,
  );
  reply = await rt2.ask(req("gpt-6.3-astra"));
  assert.equal(reply.usage.servedModel, "gemini/gemini-4-neon");
  await rt2.ask(req("gpt-6.3-astra"));
  assert.equal(codex2.calls.length, 1, "cooldown skips Codex on the next call");

  // Past the cap: the metered Pi model is skipped and the free model answers.
  const pi3 = stub(),
    codex3 = stub(true);
  const rt3 = new BudgetedRuntime(
    pi3,
    codex3,
    settings,
    async () => 31.2,
    () => 1000,
  );
  reply = await rt3.ask(req("gemini/gemini-4-neon"));
  assert.deepEqual(pi3.calls, ["deepseek/deepseek-v4-flash"]);
  assert.equal(reply.usage.servedModel, "deepseek/deepseek-v4-flash");
  assert.match(reply.usage.routing.join(" "), /spend cap 30 USD/);

  // An unreachable gateway keeps the metered model usable instead of failing.
  const pi4 = stub();
  const rt4 = new BudgetedRuntime(pi4, stub(), settings, async () => {
    throw Error("offline");
  });
  reply = await rt4.ask(req("gemini/gemini-4-neon"));
  assert.equal(reply.usage.servedModel, "gemini/gemini-4-neon");

  // The free routine model never degrades further.
  const pi5 = stub(),
    codex5 = stub();
  const rt5 = new BudgetedRuntime(pi5, codex5, settings, async () => 99);
  reply = await rt5.ask(req("deepseek/deepseek-v4-flash"));
  assert.deepEqual(pi5.calls, ["deepseek/deepseek-v4-flash"]);
  assert.equal(reply.usage.servedModel, "deepseek/deepseek-v4-flash");
});
test("read tools may not escape the session workspace", async () => {
  const { guardToolCall } = await import("../dist/runtime/pi.js");
  const grant = { files: [], scope: ["render"], protected: [], locked: [] };
  const ws = "/tmp/opticks-ws/worktree";
  assert.equal(
    guardToolCall(grant, ws, "grep", { pattern: "x", path: "." }),
    undefined,
  );
  assert.equal(
    guardToolCall(grant, ws, "grep", { pattern: "x", path: "render/Pass.h" }),
    undefined,
  );
  for (const bad of ["..", "../..", "/mnt/g", "/etc"]) {
    assert.match(
      guardToolCall(grant, ws, "grep", { pattern: "x", path: bad }) ?? "",
      /Outside workspace path/,
    );
    assert.match(
      guardToolCall(grant, ws, "read", { path: bad }) ?? "",
      /Outside workspace path/,
    );
  }
});
test("Pi SDK uses real in-memory sessions with local SSE, exposes only request_decision to engineer", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const data of req) body += data;
    const b = JSON.parse(body);
    requests.push(b);
    const useTool = requests.length === 2;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish_reason = null) =>
      res.write(
        "data: " +
          JSON.stringify({
            id: "id",
            object: "chat.completion.chunk",
            created: 1234,
            model: b.model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      );
    send({ role: "assistant" });
    if (useTool)
      send({
        tool_calls: [
          {
            index: 0,
            id: "raise",
            type: "function",
            function: {
              name: "request_decision",
              arguments: JSON.stringify({ proposal: JSON.stringify(fork) }),
            },
          },
        ],
      });
    else send({ content: JSON.stringify(approved) });
    send({}, useTool ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const rt = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: join(dir, "models.json"),
  });
  const id = "deepseek-v4-flash";
  rt.registerProvider("deepseek", {
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    api: "openai-completions",
    apiKey: "offline-local",
    models: [
      {
        id,
        name: id,
        reasoning: false,
        input: ["text"],
        contextWindow: 65536,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  const pi = new PiRuntime(rt),
    req = {
      role: "review",
      model: "deepseek/" + id,
      input: {},
      timeoutMs: 6000,
    };
  await assert.rejects(pi.ask({ ...req, model: "openai/gpt-6.3-astra" }));
  await assert.rejects(
    pi.ask({ ...req, model: "deepseek/local-flash" }),
    /not permitted/,
  );
  assert.deepEqual((await pi.ask(req)).data, approved);
  assert.equal(requests[0].tools?.length ?? 0, 0);
  assert.deepEqual((await pi.ask({ ...req, role: "engineer" })).data, fork);
  assert.deepEqual(
    requests[1].tools.map((t) => t.function.name),
    ["request_decision"],
  );
  const schema = { type: "object", required: ["claims"] };
  await pi.ask({
    ...req,
    role: "research",
    input: { stage: "extract", schema },
  });
  await pi.ask({ ...req, role: "qa", input: { brief: "test cases" } });
  for (const r of requests.slice(-2)) assert.equal(r.tools?.length ?? 0, 0);
  assert.match(
    JSON.stringify(requests.at(-2).messages),
    /only the named study stage/,
  );
  assert.doesNotMatch(
    JSON.stringify(requests.at(-2).messages),
    /draft object|proposed plan/,
  );
  assert.match(JSON.stringify(requests.at(-1).messages), /acceptance cases/);
});

test("Pi native engineer session exposes coding tools and blocks out-of-scope writes via extension", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "worktree");
  mkdirSync(join(workspace, "src"), { recursive: true });
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const data of req) body += data;
    const b = JSON.parse(body);
    requests.push(b);
    const n = requests.length;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish_reason = null) =>
      res.write(
        "data: " +
          JSON.stringify({
            id: "id",
            object: "chat.completion.chunk",
            created: 1234,
            model: b.model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      );
    send({ role: "assistant" });
    if (n === 1)
      send({
        tool_calls: [
          {
            index: 0,
            id: "w1",
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({ path: "blocked.txt", content: "x" }),
            },
          },
        ],
      });
    else if (n === 2)
      send({
        tool_calls: [
          {
            index: 0,
            id: "w2",
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({
                path: "src/ok.mjs",
                content: "export const ok = 1\n",
              }),
            },
          },
        ],
      });
    else
      send({
        content: JSON.stringify({
          kind: "done",
          choice: null,
          summary: "Wrote the module",
        }),
      });
    send({}, n < 3 ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const rt = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: join(dir, "models.json"),
  });
  const id = "deepseek-v4-flash";
  rt.registerProvider("deepseek", {
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    api: "openai-completions",
    apiKey: "offline-local",
    models: [
      {
        id,
        name: id,
        reasoning: false,
        input: ["text"],
        contextWindow: 65536,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  const pi = new PiRuntime(rt);
  const result = await pi.ask({
    role: "engineer",
    model: "deepseek/" + id,
    input: { task: { id: "parse", files: [] }, decisionRequired: false },
    timeoutMs: 8000,
    workspace,
    grant: {
      files: [],
      scope: ["src"],
      protected: [".github/**"],
      locked: ["src/locked.mjs"],
    },
    checks: [],
    env: {},
    checkSeconds: 30,
    maxTurns: 8,
  });
  assert.equal(result.data.kind, "done");
  assert.equal(existsSync(join(workspace, "blocked.txt")), false);
  assert.equal(
    readFileSync(join(workspace, "src/ok.mjs"), "utf8"),
    "export const ok = 1\n",
  );
  const names = requests[0].tools.map((x) => x.function.name).sort();
  assert.deepEqual(names, [
    "edit",
    "grep",
    "read",
    "request_decision",
    "run_check",
    "write",
  ]);
  assert.match(
    JSON.stringify(requests[1].messages),
    /Undeclared write blocked\.txt/,
  );
});
