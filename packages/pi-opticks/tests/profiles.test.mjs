import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { openProject, modelsForHost } from "../durable.mjs";
import { selection, targets } from "../profiles.mjs";
import { route } from "../routing.mjs";

test("strict model IDs, opt-in and budget routing", async () => {
  assert.throws(() => selection({ profile: "constructor" }), /BAD_PROFILE/);
  assert.throws(() => selection({ model: "deepseek-flash" }), /BAD_PROFILE/);
  assert.equal((await route("astra", {})).selected, "astra");
  await assert.rejects(route("flash", {}), /GATEWAY_DISABLED/);
  const env = { OPTICKS_PI_GATEWAY_KEY: "fixture" };
  await assert.rejects(route("neon", env), /PAID_DISABLED/);
  env.OPTICKS_PI_ALLOW_NEON = "1";
  const spend = (n) => async () =>
    Response.json([{ models: { "vertex_ai/gemini-4-neon": n } }]);
  assert.equal((await route("neon", env, spend(30))).selected, "flash");
  assert.equal((await route("neon", env, spend(1))).selected, "neon");
  assert.equal(
    (await route("neon", env, async () => Response.error())).selected,
    "flash",
  );
});
test("Durable stores scoped skills, exact model, tool calls and redacted trace across reopen", async () => {
  const home = await mkdtemp(join(tmpdir(), "opticks-profile-"));
  const db = join(home, "runs.sqlite");
  const seen = [];
  const models = modelsForHost();
  models.getAuth = async () => ({ source: "OAuth" });
  models.streamSimple = (model, ctx) => {
    seen.push({
      tools: ctx.messages[0].toolsAdded?.map((t) => t.name) ?? [],
      system: ctx.messages[0].sections,
    });
    const tool = ctx.messages.find((m) => m.role === "toolResult");
    const call = !tool && ctx.messages[0].toolsAdded?.length;
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason: call ? "toolUse" : "stop",
      content: call
        ? [
            {
              type: "toolCall",
              name: "gpu_footprint",
              id: "call1",
              arguments: {
                width: 8,
                height: 4,
                bytesPerPixel: 4,
                samples: 1,
                layers: 1,
              },
            },
          ]
        : (tool?.content ?? [{ type: "text", text: "reviewed" }]),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    stream.push({ type: "done", reason: message.stopReason, message });
    return stream;
  };
  const open = () =>
    openProject(db, models, async (selected) => ({
      selected,
      reason: "fixture",
    }));
  let project = await open();
  try {
    const req = {
      op: "submit",
      id: crypto.randomUUID(),
      profile: "graphics",
      prompt: "PRIVATE_PROMPT",
      delay: 0,
      check: false,
    };
    const run = async (input) => {
      await project.query(input);
      for (let n = 0; n < 150; n++) {
        const row = await project.query({ op: "report", id: input.id });
        assert.notEqual(row.status, "failed", JSON.stringify(row));
        if (row.status === "done") return row;
        await wait(30);
      }
      assert.fail("no completion");
    };
    const result = await run(req);
    assert.equal(result.result, "128 bytes");
    assert.deepEqual(seen[0].tools.sort(), ["gpu_footprint", "host_clock"]);
    assert.match(JSON.stringify(seen[0].system), /earliest divergent/);
    await assert.rejects(
      project.query({ ...req, profile: "architect" }),
      /CONFLICT/,
    );
    for (const model of ["flash", "neon"]) {
      const row = await run({
        ...req,
        id: crypto.randomUUID(),
        profile: "reviewer",
        model,
      });
      assert.equal(row.model, targets[model].modelId);
      assert.deepEqual(seen.at(-1).tools, []);
    }
    await project.close();
    project = await open();
    const trace = await project.query({ op: "trace", id: req.id });
    assert.equal(trace.profile.revision, result.profile.revision);
    assert.doesNotMatch(JSON.stringify(trace), /PRIVATE_PROMPT|128 bytes/);
    assert.deepEqual(
      trace.events.filter((e) => e.event === "tool").map((e) => e.status),
      ["ok"],
    );
    assert.equal(trace.events.filter((e) => e.event === "model").length, 2);
  } finally {
    await project.close();
  }
  await rm(home, { recursive: true });
});

test("Pi serializes exact gateway IDs with a dedicated credential", async (t) => {
  const old = { ...process.env };
  process.env.OPTICKS_PI_GATEWAY_KEY = "fixture";
  process.env.OPTICKS_PI_ALLOW_NEON = "1";
  t.after(() => {
    for (const key of ["OPTICKS_PI_GATEWAY_KEY", "OPTICKS_PI_ALLOW_NEON"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("/spend/logs?")) return Response.json([]);
    sent.push([
      String(url),
      new Headers(init.headers).get("authorization") === "Bearer fixture",
      JSON.parse(init.body).model,
    ]);
    const chunk = {
      id: "1",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "OK" },
          finish_reason: "stop",
        },
      ],
    };
    return new Response(
      "data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const models = modelsForHost();
  for (const target of [targets.flash, targets.neon]) {
    const model = models.getModel(target.provider, target.modelId);
    const stream = models.streamSimple(model, {
      messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
    });
    const result = await stream.result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.deepEqual(sent.at(-1), [
      "https://tokenapi.happyelements.net/v1/chat/completions",
      true,
      target.modelId,
    ]);
  }
});
