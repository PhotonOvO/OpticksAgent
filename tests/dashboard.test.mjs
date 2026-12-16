import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { collect, render, runDashboard } from "../dist/dashboard.js";

const sha = (text) => createHash("sha256").update(text).digest("hex");

function makeState(t, snapshot, events) {
  const dir = mkdtempSync(join(tmpdir(), "opticks-dash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "objects"));
  const db = new DatabaseSync(join(dir, "run.sqlite"));
  db.exec(
    "CREATE TABLE snapshot(id INTEGER PRIMARY KEY, value TEXT);" +
      "CREATE TABLE event(seq INTEGER PRIMARY KEY, at TEXT, kind TEXT, task TEXT, object TEXT);",
  );
  db.prepare("INSERT INTO snapshot(id, value) VALUES (1, ?)").run(
    JSON.stringify(snapshot),
  );
  const insert = db.prepare(
    "INSERT INTO event(seq, at, kind, task, object) VALUES (?, ?, ?, ?, ?)",
  );
  events.forEach((ev, i) => {
    const payload = JSON.stringify({ snapshot: sha(String(i)), data: ev.data });
    const digest = sha(payload);
    writeFileSync(join(dir, "objects", digest), payload);
    insert.run(
      i + 1,
      new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      ev.kind,
      ev.task ?? null,
      digest,
    );
  });
  db.close();
  return dir;
}

const baseSnapshot = {
  status: "RUNNING",
  mode: "live",
  head: "a".repeat(40),
  calls: 3,
  plan: {
    base: "b".repeat(40),
    intent: "Prove the dashboard prices each model.",
    constraints: ["read only"],
    limits: { calls: 10 },
    models: {
      routine: "deepseek/deepseek-v4-flash",
      engineering: "gemini/gemini-4-neon",
      strategic: "gpt-6.3-astra",
    },
    phases: [
      {
        id: "p1",
        goal: "ship it",
        authorized: true,
        tasks: [
          {
            id: "t1",
            title: "T1 do the thing",
            checks: [["node", "check.mjs"]],
            dependsOn: [],
            decision: "auto",
          },
        ],
      },
    ],
  },
  tasks: { t1: { status: "RUNNING" } },
  decisions: [],
  lessons: [],
};

test("dashboard aggregates model usage and prices per model family", (t) => {
  const dir = makeState(t, baseSnapshot, [
    {
      kind: "CALL",
      task: "t1",
      data: { role: "engineer", model: "gemini/gemini-4-neon", n: 1 },
    },
    {
      kind: "REPLY",
      task: "t1",
      data: {
        role: "engineer",
        kind: "done",
        usage: {
          servedModel: "gemini/gemini-4-neon",
          tokens: {
            input: 1000,
            output: 200,
            cacheRead: 100,
            cacheWrite: 0,
            total: 1300,
          },
        },
      },
    },
    {
      kind: "CALL",
      task: "t1",
      data: { role: "judge", model: "gpt-6.3-astra", n: 2 },
    },
    {
      kind: "REPLY",
      task: "t1",
      data: {
        role: "judge",
        kind: "done",
        usage: {
          servedModel: "gpt-6.3-astra",
          input_tokens: 300000,
          cached_input_tokens: 100000,
          cache_write_input_tokens: 0,
          output_tokens: 1000,
        },
      },
    },
    {
      kind: "CALL",
      task: "t1",
      data: { role: "engineer", model: "deepseek/deepseek-v4-flash", n: 3 },
    },
    {
      kind: "REPLY",
      task: "t1",
      data: {
        role: "engineer",
        kind: "done",
        usage: {
          servedModel: "deepseek/deepseek-v4-flash",
          tokens: {
            input: 500,
            output: 50,
            cacheRead: 0,
            cacheWrite: 0,
            total: 550,
          },
        },
      },
    },
  ]);
  const data = collect(dir);
  const byModel = Object.fromEntries(
    data.usage.models.map((m) => [m.model, m]),
  );
  // neon: (1000*3 + 200*15 + 100*0.15) / 1e6
  assert.ok(Math.abs(byModel["gemini/gemini-4-neon"].cost - 0.006015) < 1e-9);
  // gpt >272K tier: fresh=200000, cr=100000
  assert.ok(Math.abs(byModel["gpt-6.3-astra"].cost - 2.171) < 1e-9);
  assert.equal(byModel["deepseek/deepseek-v4-flash"].cost, 0);
  assert.equal(byModel["deepseek/deepseek-v4-flash"].free, true);
  assert.ok(Math.abs(data.usage.total_cost - (0.006015 + 2.171)) < 1e-9);
  const page = render(data, true);
  assert.match(page, /data-theme='light'/);
  assert.match(page, /模型用量与费用/);
  assert.match(page, /gemini\/gemini-4-neon/);
  assert.match(page, /按 API 标准价估算/);
  assert.match(page, /暂停刷新/);
  assert.match(page, /下一步怎么办/);
});

test("dashboard --once writes a standalone page and rejects a missing state", async (t) => {
  const dir = makeState(t, baseSnapshot, []);
  const out = join(dir, "panel.html");
  await runDashboard(dir, { once: out });
  const html = readFileSync(out, "utf8");
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /data:font\/ttf;base64,/);
  assert.doesNotMatch(html, /\/assets\/saira\.ttf/);
  await assert.rejects(
    runDashboard(join(dir, "missing"), { once: out }),
    /no run\.sqlite/,
  );
});
