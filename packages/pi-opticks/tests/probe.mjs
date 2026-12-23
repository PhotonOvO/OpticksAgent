import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  AssistantEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";

const model = { provider: "openai", modelId: "gpt-6.3-astra" };
const mode = process.argv[2];
assert.ok(
  ["--live", "--offline", "--offline-unsafe"].includes(mode),
  "Specify --offline or --live",
);
const safe = mode !== "--offline-unsafe";
const live = mode === "--live";

async function makeModels() {
  // Do not consult ambient API keys, custom endpoints or the Codex credential store.
  const options = {
    authContext: { env: async () => undefined, fileExists: async () => false },
  };
  if (live) {
    const { readStoredCredential } = await import(
      "@earendil-works/pi-coding-agent"
    );
    const credential = readStoredCredential("openai");
    assert.ok(
      credential?.type === "oauth" &&
        credential.access &&
        !credential.access.startsWith("sk-"),
      "Pi OpenAI subscription login required",
    );
    assert.ok(
      credential.expires > Date.now() + 6 * 60_000,
      "Refresh Pi OAuth before running P0",
    );
    const deny = async () => {
      throw Error("Read-only Pi login");
    };
    options.credentials = {
      read: async (id) => (id === "openai" ? credential : undefined),
      list: async () => [{ providerId: "openai", type: "oauth" }],
      modify: deny,
      delete: deny,
    };
  }
  const models = createModels(options);
  models.setProvider(openaiProvider());
  const target = models.getModel(model.provider, model.modelId);
  assert.equal(target?.baseUrl, "https://api.openai.com/v1");
  if (live) {
    assert.equal((await models.getAuth(target))?.source, "OAuth");
    return models;
  }
  const { offlineStream } = await import("./offline.mjs");
  return Object.assign(models, { streamSimple: offlineStream });
}

async function worker(dir, previous) {
  const registry = createRegistry();
  const tool = defineTool({
    name: "read_probe",
    description: "Read the local test marker. Returns the exact answer.",
    parameters: obj({}),
    ...(safe ? { replay: "safe" } : {}),
    async execute(_, api, context) {
      // The memo is durable before the parent forcibly kills the first process.
      const memo = await api.memo("probe", randomUUID(), context);
      if (!safe) await appendFile(join(dir, "effects"), "executed\n");
      const checkpoint = { task: api.taskId, memo };
      if (!previous) {
        process.send({ checkpoint });
        await new Promise(() => {});
      }
      assert.equal(api.taskId, previous.task);
      const marker = await readFile(join(dir, "marker"), "utf8");
      process.send({ replay: checkpoint });
      return { output: [{ type: "text", text: marker }] };
    },
  });
  registry.install(defineExtension({ name: "probe", tools: [tool] }));
  const models = await makeModels();
  const h = await Harness.open(
    await openNodeSqliteStorage(join(dir, "run.sqlite")),
    { models, registry, settings: { retry: { enabled: false } } },
    ctx,
  );
  try {
    const root = await h.root(ctx, {
      agent: { model, thinkingLevel: "low", maxTurns: 3 },
    });
    let sub;
    if (!previous) {
      sub = await root.submit(
        {
          type: "input",
          content:
            "Call read_probe exactly once. Reply with only the exact marker it returns, no formatting.",
        },
        ctx,
      );
      process.send({ ids: { conversation: root.id, submission: sub.id } });
    } else {
      assert.equal(root.id, previous.ids.conversation);
      sub = await h.submission(previous.ids.submission, ctx);
      assert.ok(sub, "Submission missing");
      const before = await h.inspect(ctx);
      assert.ok(
        before.tasks.some((t) => t.record.id === previous.task),
        "Tool missing",
      );
      h.resume();
    }
    const result = await sub.wait(ctx);
    assert.ok(
      previous && result.status === "done" && result.type === "input",
      "No resumed answer: " + result.status + " " + (result.reason?.kind ?? ""),
    );
    const entry = await root.commit(
      (tx) => tx.entry(AssistantEntry, result.answer),
      ctx,
    );
    const answer = entry.model[0];
    const { messages } = await root.context(ctx);
    const responses = messages.filter((m) => m.role === "assistant");
    assert.equal(responses.length, 2);
    assert.ok(
      responses.every(
        (m) => m.provider === model.provider && m.model === model.modelId,
      ),
    );
    assert.equal(messages.filter((m) => m.role === "user").length, 1);
    const calls = responses.flatMap((m) =>
      m.content.filter((c) => c.type === "toolCall"),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "read_probe");
    const results = messages.filter((m) => m.role === "toolResult");
    assert.equal(results.length, 1);
    assert.equal(results[0].toolCallId, calls[0].id);
    assert.equal(Boolean(results[0].isError), !safe);
    const text = answer.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("")
      .trim();
    if (safe)
      assert.ok(
        text === (await readFile(join(dir, "marker"), "utf8")),
        "Marker mismatch",
      );
    else assert.match(text, /interrupted/i);
    const remaining = await h.inspect(ctx);
    assert.equal(remaining.tasks.length + remaining.submissions.length, 0);
    const usage = (await h.usage(ctx)).models["openai/gpt-6.3-astra"];
    if (live) assert.ok(usage?.output > 0);
    process.send({
      done: {
        turns: responses.length,
        toolCalls: calls.length,
        toolResults: results.length,
        ...(safe ? { markerMatched: true } : { interrupted: true }),
        pending: 0,
        input: usage?.input,
        output: usage?.output,
      },
    });
  } finally {
    await h.close(ctx);
  }
}

function launch(dir, previous) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL(import.meta.url), [mode, dir], {
      timeout: 90000,
      killSignal: "SIGKILL",
    });
    const seen = {};
    child.on("error", reject);
    child.on("message", (msg) => {
      if (msg.checkpoint) child.kill("SIGKILL");
      Object.assign(seen, msg);
    });
    child.on("exit", (code, signal) => {
      if (!previous && signal === "SIGKILL" && seen.checkpoint && seen.ids)
        resolve(seen);
      else if (previous && code === 0 && seen.done) resolve(seen);
      else reject(Error("Worker failed or timed out: " + (signal ?? code)));
    });
    // Keep the original memo in the parent only. The new worker must recover it from SQLite.
    child.send({
      previous: previous && {
        ids: previous.ids,
        task: previous.checkpoint.task,
      },
    });
  });
}

async function run() {
  const dir = await mkdtemp(join(tmpdir(), "opticks-p0-"));
  console.log(
    "Probe:",
    live ? "LIVE Pi OpenAI OAuth gpt-6.3-astra" : "OFFLINE synthetic model",
  );
  try {
    const first = await launch(dir);
    console.log("SIGKILL during read_probe; original worker exited");
    // Only the restarted worker can know the expected answer.
    await writeFile(join(dir, "marker"), "P0-" + randomUUID(), { flag: "wx" });
    const second = await launch(dir, first);
    if (safe) {
      assert.deepEqual(second.replay, first.checkpoint);
      console.log(
        "PASS same conversation, submission, tool task and memo",
        second.done,
      );
    } else {
      assert.equal(second.replay, undefined);
      assert.equal(await readFile(join(dir, "effects"), "utf8"), "executed\n");
      console.log("PASS interrupted tool, single external effect", second.done);
    }
  } catch (error) {
    console.error("Failed probe evidence retained in", dir);
    throw error;
  }
  await rm(dir, { recursive: true, force: true });
}

if (process.send) {
  process.once("message", async ({ previous }) => {
    try {
      await worker(process.argv[3], previous);
      process.disconnect();
    } catch (error) {
      console.error(
        error.name,
        error.code ?? "",
        error.name === "AssertionError"
          ? error.message.slice(0, 160)
          : "Worker error; details suppressed",
      );
      process.exit(1);
    }
  });
} else {
  await run();
}
