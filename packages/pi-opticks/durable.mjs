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
  Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { targets, tools, catalog, selection, compose } from "./profiles.mjs";
import { gatewayCredential, registerGateway, route } from "./routing.mjs";
const model = targets.astra;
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
export function modelsForHost() {
  const deny = async () => {
    throw Error("PI_LOGIN");
  };
  const models = createModels({
    authContext: { env: async () => undefined, fileExists: async () => false },
    credentials: {
      read: async (id) => (id === "openai" ? login() : gatewayCredential(id)),
      list: async () => [{ providerId: "openai", type: "oauth" }],
      modify: deny,
      delete: deny,
    },
  });
  models.setProvider(openaiProvider());
  registerGateway(models);
  if (
    models.getModel(model.provider, model.modelId)?.baseUrl !==
    "https://api.openai.com/v1"
  )
    throw Error("PROVIDER");
  return models;
}

const terminal = (result) => ({
  status: "terminal",
  outcome: { status: "completed", result },
});
function dispatchFor(authorize) {
  return defineTask({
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
      await authorize(task.input.profile?.model ?? model);
    } catch {
      return rt.commit(
        () =>
          terminal({
            error:
              task.input.profile?.model.provider === "openai" ||
              !task.input.profile
                ? "PI_LOGIN"
                : "GATEWAY_AUTH_OR_BUDGET",
          }),
        ctx,
      );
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
}
export async function openProject(
  path,
  models = modelsForHost(),
  choose = route,
) {
  const authorize = async (target) => {
    const auth = await models.getAuth(target.provider).catch(() => undefined);
    if (target.provider === "openai" ? auth?.source !== "OAuth" : !auth)
      throw Error(
        target.provider === "openai" ? "PI_LOGIN" : "GATEWAY_DISABLED",
      );
  };
  const Dispatch = dispatchFor(authorize);

  const registry = createRegistry();
  registry.install(
    defineExtension({ name: "opticks", tasks: [Dispatch], tools }),
  );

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
    const target = row.profile?.model ?? model;
    const info = {
      profile: row.profile,
      id,
      at,
      created,
      check,
      title: prompt.slice(0, 100),
    };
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
      msg.model !== target.modelId ||
      msg.provider !== target.provider
    )
      return {
        ...info,
        status: "failed",
        error: "Incomplete or unexpected model response",
      };
    return {
      ...info,
      status: "done",
      finished: msg.timestamp,
      model: msg.model,
      usage: {
        requestedModel: targets[row.profile?.requested ?? "astra"].modelId,
        servedModel: msg.model,
        routing: row.profile?.reason ?? "subscription",
      },
      started: outcome.result.startedAt,
      result: full ? text : text.slice(0, 100),
    };
  }
  async function query(req) {
    if (req.op === "profiles") return catalog();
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
    if (req.op === "report" || req.op === "trace") {
      const matches = req.id
        ? items.filter((row) => row.id.startsWith(req.id))
        : items.slice(-1);
      if (matches.length !== 1) throw Error("NO_MATCH");
      const row = matches[0];
      if (req.op === "report") return describe(row, true);
      const info = await describe(row);
      const events = [{ at: row.created, event: "submitted" }];
      if (row.at > row.created)
        events.push({ at: row.at, event: "scheduled-for" });
      if (info.started) events.push({ at: info.started, event: "admitted" });
      if (row.conversation) {
        const conv = await harness.conversation(row.conversation, context);
        let cursor;
        do {
          const page = await conv.entries({}, 64, cursor, context);
          for (const entry of page.items)
            for (const m of entry.model ?? []) {
              if (m.role === "assistant")
                events.push({
                  at: m.timestamp,
                  event: "model",
                  provider: m.provider,
                  model: m.model,
                  stop: m.stopReason,
                  tokens: m.usage?.totalTokens,
                  calls: m.content
                    .filter((c) => c.type === "toolCall")
                    .map((c) => c.name),
                });
              if (m.role === "toolResult")
                events.push({
                  at: m.timestamp,
                  event: "tool",
                  tool: m.toolName,
                  status: m.isError ? "error" : "ok",
                });
            }
          cursor = page.next;
        } while (cursor);
      }
      if (info.finished) events.push({ at: info.finished, event: "completed" });
      return {
        id: row.id,
        status: info.status,
        error: info.error,
        profile: row.profile,
        events,
      };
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
    const choice = selection(req);
    const existing = items.find((row) => row.id === id);
    if (existing) {
      if (
        (existing.profile?.name ?? "general") !== choice.name ||
        (existing.profile?.requested ?? "astra") !== choice.requested ||
        existing.prompt !== prompt ||
        existing.check !== check ||
        existing.at - existing.created !== delay * 1000
      )
        throw Error("CONFLICT");
      return describe(existing);
    }
    const created = Date.now();
    const input = { id, created, at: created + delay * 1000, prompt, check };
    if (!check) {
      const plan = compose(choice, await choose(choice.requested));
      await authorize(plan.agent.model);
      input.profile = plan.profile;
      const agent = await harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: plan.agent },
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
