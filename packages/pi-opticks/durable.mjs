import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  ModelRuntime,
  readStoredCredential,
} from "@earendil-works/pi-coding-agent";
import {
  AssistantEntry,
  createRegistry,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";

const model = { provider: "openai", modelId: "gpt-6.3-astra" };
const Runs = defineDoc({
  kind: "opticks.runs",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  checkpointWhen: () => true,
});

// Use only Pi's OpenAI subscription. Pi owns the file lock and rotating
// credentials. Never persist tokens in Durable or fall back to an API key.
function storedLogin() {
  const c = readStoredCredential("openai");
  if (
    c?.type !== "oauth" ||
    !c.access ||
    c.access.startsWith("sk-") ||
    !Number.isFinite(c.expires)
  )
    throw Error("PI_LOGIN");
  return c;
}
async function login() {
  let c = storedLogin();
  if (c.expires <= Date.now() + 360000) {
    const pi = await ModelRuntime.create({
      modelsPath: null,
      refreshOnCreate: false,
    });
    try {
      const auth = await pi.getAuth("openai", { minOAuthValidityMs: 360000 });
      if (auth?.source !== "OAuth") throw Error("PI_LOGIN");
      c = storedLogin();
    } catch {
      throw Error("PI_LOGIN");
    } finally {
      await pi.dispose();
    }
  }
  return c;
}
function modelsForHost() {
  const deny = async () => {
    throw Error("PI_LOGIN");
  };
  const models = createModels({
    authContext: { env: async () => undefined, fileExists: async () => false },
    credentials: {
      read: async (id) => (id === "openai" ? login() : undefined),
      list: async () => [{ providerId: "openai", type: "oauth" }],
      modify: deny,
      delete: deny,
    },
  });
  models.setProvider(openaiProvider());
  if (
    models.getModel(model.provider, model.modelId)?.baseUrl !==
    "https://api.openai.com/v1"
  )
    throw Error("PROVIDER");
  return models;
}

const Clock = defineTool({
  name: "host_clock",
  description: "Read current UTC time on the background host, in ISO 8601.",
  parameters: obj({}),
  replay: "safe",
  async execute() {
    return { output: [{ type: "text", text: new Date().toISOString() }] };
  },
});

const terminal = (result) => ({
  status: "terminal",
  outcome: { status: "completed", result },
});
const Dispatch = defineTask({
  name: "opticks.dispatch",
  version: 1,
  initial: () => ({ phase: "start" }),
  phases: {
    async start(task, rt, ctx) {
      if (task.input.at > Date.now())
        return rt.sleepUntil(task.input.at, { phase: "deliver" }, ctx);
      return deliver(task, rt, ctx);
    },
    deliver,
  },
  abort: (_, rt, ctx) =>
    rt.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      ctx,
    ),
});

async function deliver(task, rt, ctx) {
  const { check, conversation, prompt, id } = task.input;
  if (check)
    return rt.commit(
      () => terminal({ checkedAt: Date.now(), pid: process.pid }),
      ctx,
    );
  try {
    await login();
  } catch {
    return rt.commit(() => terminal({ error: "PI_LOGIN" }), ctx);
  }
  const agent = await rt.conversation(conversation, ctx);
  if (!agent) throw Error("Conversation missing");
  // Schedule the model and persist the resulting handle together. Reopening
  // the harness cannot create a second submission after this commit.
  return rt.commit(async (tx) => {
    const submission = await agent.admit(tx, {
      type: "input",
      content: prompt,
      requestId: id,
    });
    return terminal({ submission, startedAt: Date.now() });
  }, ctx);
}

export async function openProject(path) {
  const registry = createRegistry();
  registry.install(
    defineExtension({ name: "opticks", tasks: [Dispatch], tools: [Clock] }),
  );
  const models = modelsForHost();
  const harness = await Harness.open(
    await openNodeSqliteStorage(path),
    {
      registry,
      models,
      settings: { retry: { enabled: false } },
    },
    context,
  );
  const root = await harness.root(context);
  await root.commit(async (tx) => {
    await tx.doc(Runs, root.id);
  }, context);
  harness.resume();

  async function describe(row, full = false) {
    const { id, at, created, prompt, check, task, conversation } = row;
    const info = { id, at, created, check, title: prompt.slice(0, 100) };
    const dispatch = await harness.getTask(task, context);
    if (!dispatch) return { ...info, status: "failed", error: "Missing task" };
    const { state } = dispatch;
    if (state.status !== "terminal")
      return { ...info, status: at > Date.now() ? "scheduled" : "starting" };
    const { outcome } = state;
    if (outcome.status !== "completed")
      return { ...info, status: "failed", error: outcome.status };
    if (check) {
      const { checkedAt, pid } = outcome.result;
      return {
        ...info,
        status: "done",
        finished: checkedAt,
        result: "Host " + pid + " · " + new Date(checkedAt).toISOString(),
      };
    }
    if (outcome.result.error)
      return { ...info, status: "failed", error: outcome.result.error };
    const sub = await harness.submission(outcome.result.submission, context);
    const record = await sub.status(context);
    if (record.status === "unanswered")
      return { ...info, status: "failed", error: record.reason };
    if (record.status !== "done")
      return { ...info, status: "running", started: outcome.result.startedAt };
    const conv = await harness.conversation(conversation, context);
    const entry = await conv.commit(
      (tx) => tx.entry(AssistantEntry, record.answer),
      context,
    );
    const msg = entry.model[0];
    const text = msg.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("")
      .trim();
    if (
      !text ||
      msg.stopReason !== "stop" ||
      msg.model !== model.modelId ||
      msg.provider !== model.provider
    )
      return {
        ...info,
        status: "failed",
        error: "Incomplete or unexpected model response",
      };
    return {
      ...info,
      status: "done",
      model: msg.model,
      started: outcome.result.startedAt,
      result: full ? text : text.slice(0, 100),
    };
  }
  async function query(req) {
    const items = (await harness.snapshot(Runs, root.id, context)).items;
    if (req.op === "list") {
      const active = new Set(
        (await harness.inspect(context)).tasks.map(
          (t) => t.record.conversationId,
        ),
      );
      const rows = items.filter(
        (row, i) =>
          i >= items.length - 25 ||
          row.at > Date.now() ||
          active.has(row.conversation),
      );
      return Promise.all(rows.reverse().map((row) => describe(row)));
    }
    if (req.op === "report") {
      const matches = req.id
        ? items.filter((row) => row.id.startsWith(req.id))
        : items.slice(-1);
      if (matches.length !== 1) throw Error("NO_MATCH");
      return describe(matches[0], true);
    }
    const { id, delay, check, prompt } = req;
    if (
      req.op !== "submit" ||
      !/^[0-9a-f-]{36}$/.test(id) ||
      typeof check !== "boolean" ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 8000 ||
      !Number.isInteger(delay) ||
      delay < 0 ||
      delay > 86400
    )
      throw Error("BAD_REQUEST");
    const existing = items.find((row) => row.id === id);
    if (existing) {
      if (
        existing.prompt !== prompt ||
        existing.check !== check ||
        existing.at - existing.created !== delay * 1000
      )
        throw Error("CONFLICT");
      return describe(existing);
    }
    if (!check) {
      if (
        (await models.getAuth("openai").catch(() => undefined))?.source !==
        "OAuth"
      )
        throw Error("PI_LOGIN");
    }
    const created = Date.now();
    const input = { id, created, at: created + delay * 1000, prompt, check };
    if (!check) {
      const agent = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model,
            thinkingLevel: "low",
            maxTurns: 4,
            instructions:
              "Answer the user's standalone background request. No project files, shell or prior chat are available. Do not claim to have modified or inspected any files.",
          },
        },
        context,
      );
      input.conversation = agent.id;
    }
    const row = await root.commit(async (tx) => {
      const doc = await tx.doc(Runs, root.id);
      const task = await tx.createTask(Dispatch, input, {
        ownership: { kind: "conversation" },
      });
      const row = { ...input, task };
      doc.items.push(row);
      return row;
    }, context);
    return describe(row);
  }
  return {
    query,
    close: () => harness.close(context),
    idle: async () => {
      const view = await harness.inspect(context);
      return !view.tasks.length && !view.submissions.length;
    },
  };
}
