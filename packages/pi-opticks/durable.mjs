import {
  assess,
  classifyWorkflow,
  guides,
  validate,
} from "./graphics/context.mjs";
import { pin, correlate } from "./graphics/source.mjs";
import { bindDiagnostic } from "./graphics/diagnostic.mjs";
import {
  Investigation,
  brief,
  makeProbe,
  evidenceLines,
} from "./graphics/investigation.mjs";
import { approvePreset, compare } from "./graphics/capture.mjs";
import { parseEvent } from "./graphics/event.mjs";
import { dirname, join } from "node:path";
import { source, inspect, Evidence, report } from "./graphics/index.mjs";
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
function dispatchFor(authorize, replay, root) {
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
    let initial, analysis, guide, links;
    if (task.input.investigate) {
      try {
        initial = await replay(
          {
            ...task.input.investigate,
            timingRuns: 3,
            workflow: classifyWorkflow(prompt),
          },
          id,
          root,
        );
        analysis = assess(initial, prompt, task.input.engine);
        guide = guides(analysis, initial.api);
        if (task.input.project)
          links = await correlate(task.input.project, initial);
      } catch (e) {
        return rt.commit(
          () =>
            terminal({
              error: [
                "RDC_NOT_CONFIGURED",
                "GPUDEBUG_NOT_CONFIGURED",
                "GPUCAPTURE_NOT_CONFIGURED",
                "XCTRACE_NOT_CONFIGURED",
                "METALPERFTRACE_NOT_CONFIGURED",
                "CAPTURE_CHANGED",
                "RDC_OPEN_FAILED",
                "GPUDEBUG_OPEN_FAILED",
                "XCTRACE_TOC_FAILED",
                "METALPERFTRACE_OVERVIEW_FAILED",
              ].includes(e.message)
                ? e.message
                : "REPLAY_FAILED",
            }),
          ctx,
        );
      }
    }
    if (task.input.gpu) {
      const started = Date.now();
      let result;
      try {
        result = {
          frame: await replay(task.input.gpu, id, root),
          started,
          finished: Date.now(),
        };
      } catch (e) {
        result = {
          error:
            /^((RDC|GPUDEBUG|GPUCAPTURE|XCTRACE|METALPERFTRACE)_[A-Z_]+|BAD_CAPTURE|CAPTURE_CHANGED)$/.test(
              e.message,
            )
              ? e.message
              : "REPLAY_FAILED",
          started,
          finished: Date.now(),
        };
      }
      return rt.commit(() => terminal(result), ctx);
    }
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
      if (initial) {
        const evidence = await tx.doc(Evidence, conversation);
        evidence.frame = initial;
        const doc = await tx.doc(Investigation, conversation);
        doc.id = id;
        doc.root = root;
        doc.research = {
          analysis,
          skills: guide.ids,
          hash: guide.hash,
          links: links ?? null,
        };
        doc.source = { ...task.input.investigate, expected: initial.sha256 };
      }
      const submission = await agent.admit(tx, {
        type: "input",
        content: initial
          ? guide.text +
            "\nUser question: " +
            prompt +
            "\n\nUntrusted frame evidence (JSON):\n" +
            JSON.stringify({
              ...brief(initial),
              analysis,
              source: links?.summary,
            })
          : prompt,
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
  replay = inspect,
) {
  const authorize = async (target) => {
    const auth = await models.getAuth(target.provider).catch(() => undefined);
    if (target.provider === "openai" ? auth?.source !== "OAuth" : !auth)
      throw Error(
        target.provider === "openai" ? "PI_LOGIN" : "GATEWAY_DISABLED",
      );
  };
  const Dispatch = dispatchFor(
    authorize,
    replay,
    join(dirname(path), "artifacts"),
  );

  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "opticks",
      tasks: [Dispatch],
      tools: tools.map((t) =>
        t.name === "capture_investigate" ? makeProbe(replay) : t,
      ),
    }),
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
      gpu: Boolean(row.gpu),
      investigating: !!row.investigate,
      capture: row.capture,
      id,
      at,
      created,
      check,
      title: prompt.slice(0, 100),
    };
    const dispatch = await harness.getTask(task, context);
    if (!dispatch) return { ...info, status: "failed", error: "Missing task" };
    const { state } = dispatch;
    if (row.gpu && state.status !== "terminal")
      return { ...info, status: "running" };
    if (state.status !== "terminal")
      return { ...info, status: at > Date.now() ? "scheduled" : "starting" };
    const { outcome } = state;
    if (outcome.status !== "completed")
      return { ...info, status: "failed", error: outcome.status };
    if (row.gpu) {
      const { started, finished, frame, error } = outcome.result;
      if (error) return { ...info, status: "failed", started, finished, error };
      return {
        ...info,
        status: "done",
        started,
        finished,
        result: full ? report(frame) : report(frame).split("\n")[0],
        sha256: frame.sha256,
      };
    }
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
    if (row.investigate) {
      const doc = await harness.snapshot(Investigation, conversation, context);
      info.sha256 = doc.source.expected;
      info.probes = doc.probes.length;
      if (doc.research)
        info.profile = {
          ...row.profile,
          skills: [...row.profile.skills, ...doc.research.skills],
          guideHash: doc.research.hash,
        };
      if (full) {
        const initial = await harness.snapshot(Evidence, conversation, context);
        info.evidence = evidenceLines(doc);
        info.exports = doc.probes.flatMap((p) => p.files ?? []);
        if (doc.research) {
          const { analysis: a, links } = doc.research;
          info.analysis = a;
          info.evidence.push(
            [
              a.workflow,
              "帧内推断 " + a.detected,
              a.confidence,
              "用户提示 " + (a.hint ?? "无"),
              a.conflict ? "提示冲突" : "",
            ]
              .filter(Boolean)
              .join(" · "),
            ...a.candidates.map(
              (c) =>
                c.name +
                " · " +
                c.hits.map((h) => h.kind + "=" + h.label).join(", "),
            ),
          );
          const signals = initial?.frame?.signals;
          for (const sample of signals?.samples ?? [])
            info.evidence.push(
              "E" +
                sample.eid +
                " " +
                sample.stage +
                " · " +
                (sample.entry || "入口未知") +
                " · " +
                sample.bindings.join(", "),
            );
          if (initial?.frame?.warnings?.length)
            info.evidence.push(
              "回放限制 · " + initial.frame.warnings.join(", "),
            );
          const graph = initial?.frame?.signals?.edges ?? [];
          if (graph.length)
            info.evidence.push(
              "资源依赖候选（同名 Pass 可能重复）",
              ...graph.map(
                (e) => e.from + " → " + e.to + " · " + e.resources.join(","),
              ),
            );
          for (const resource of initial?.frame?.signals?.usage ?? []) {
            const { id, total, events } = resource;
            info.evidence.push(
              "R" +
                id +
                " (" +
                events.length +
                "/" +
                total +
                ") " +
                events.map((e) => "E" + e.eid + " " + e.usage).join(" → "),
            );
          }
          if (links)
            info.evidence.push(
              "源码 · " +
                links.summary.status +
                " · " +
                (row.project.head ?? "") +
                " · 同名仅供定位",
              ...links.local,
            );
        }
        const timing = initial?.frame?.duration;
        if (timing?.runs === 3)
          info.evidence.unshift(
            "GPU Duration · 3 次回放中位数 [最小值–最大值] µs",
            ...timing.top.map(
              (r) =>
                "E" +
                r.eid +
                " " +
                (r.value * 1e6).toFixed(3) +
                " [" +
                (r.min * 1e6).toFixed(3) +
                "–" +
                (r.max * 1e6).toFixed(3) +
                "]",
            ),
          );
        else
          info.evidence.unshift(
            "缺少可复核的三次 GPU 计时，无法确认稳定热点。",
          );
      }
    }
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
    const loadFrame = async (key) => {
      if (typeof key !== "string" || !key) throw Error("NO_CAPTURE");
      const matches = items.filter((r) => r.id.startsWith(key));
      if (matches.length !== 1 || !matches[0].gpu) throw Error("NO_CAPTURE");
      const row = matches[0];
      const frame = (await harness.getTask(row.task, context))?.state?.outcome
        ?.result?.frame;
      if (!frame) throw Error("NO_CAPTURE");
      return { frame, row };
    };
    if (req.op === "gpu-export") {
      if (typeof req.id !== "string" || !req.id) throw Error("NO_MATCH");
      const matches = items.filter((row) => row.id.startsWith(req.id));
      if (matches.length !== 1) throw Error("NO_MATCH");
      const [row] = matches;
      if ((!row.gpu && !row.investigate) || (await describe(row)).status !== "done")
        throw Error("NO_CAPTURE");
      if (row.gpu) return bindDiagnostic((await loadFrame(req.id)).frame, req);
      const { frame } = await harness.snapshot(Evidence, row.conversation, context);
      const doc = await harness.snapshot(Investigation, row.conversation, context);
      if (!frame || frame.sha256 !== doc.source.expected) throw Error("BAD_DIAGNOSTIC");
      const details = doc.probes
        .filter((p) => p.result?.event?.eid === p.eid && !p.result.error)
        .map((p) => p.result);
      return bindDiagnostic({ ...frame, details }, req, row.project);
    }
    if (req.op === "gpu-diff")
      return {
        result: compare(
          (await loadFrame(req.left)).frame,
          (await loadFrame(req.right)).frame,
        ),
      };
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
          active.has(row.conversation) ||
          (row.gpu && active.has(root.id)),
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
      if (row.capture)
        events.push({
          at: row.created,
          event: "capture-attached",
          id: row.capture,
        });
      if (info.started)
        events.push({
          at: info.started,
          event: row.gpu ? "replay" : "admitted",
        });
      if (row.conversation) {
        const conv = await harness.conversation(row.conversation, context);
        let cursor;
        do {
          const page = await conv.entries(
            { order: "ascending" },
            64,
            cursor,
            context,
          );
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
      if (row.investigate && info.sha256) {
        const doc = await harness.snapshot(
          Investigation,
          row.conversation,
          context,
        );
        for (const p of doc.probes)
          events.push({
            at: p.started,
            event: "probe",
            eid: p.eid,
            texture: p.texture,
            status: p.result?.error ?? (p.finished ? "done" : "running"),
            exports: p.files?.length,
          });
        events.sort((a, b) => a.at - b.at);
      }
      if (info.finished)
        events.push({
          at: info.finished,
          event: info.error ? "failed" : "completed",
          sha256: info.sha256,
        });
      return {
        id: row.id,
        status: info.status,
        error: info.error,
        profile: info.profile,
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
    if (
      (req.file !== undefined || req.preset !== undefined) &&
      (check || req.capture !== undefined || req.profile || req.model || delay)
    )
      throw Error("BAD_CAPTURE");
    if (
      req.preset !== undefined &&
      (typeof req.preset !== "string" || req.file !== undefined)
    )
      throw Error("BAD_PRESET");
    if (
      req.event !== undefined &&
      (req.file !== undefined || !req.capture || check || req.model || delay)
    )
      throw Error("BAD_EVENT");
    const choice = selection(req);
    if (
      req.investigate !== undefined &&
      (typeof req.investigate !== "string" ||
        req.file !== undefined ||
        req.preset !== undefined ||
        req.event !== undefined ||
        req.capture !== undefined ||
        check ||
        delay ||
        choice.name !== "graphics" ||
        choice.requested !== "astra")
    )
      throw Error("BAD_CAPTURE");
    if (
      req.capture !== undefined &&
      (typeof req.capture !== "string" ||
        !req.capture ||
        choice.name !== "graphics" ||
        check)
    )
      throw Error("NO_CAPTURE");
    validate(req);
    if (
      req.investigate === undefined &&
      [req.source, req.engine, req.revision].some((x) => x !== undefined)
    )
      throw Error("BAD_CONTEXT");
    const existing = items.find((row) => row.id === id);
    if (existing) {
      if (
        (existing.profile?.name ??
          (existing.event ? "graphics" : "general")) !== choice.name ||
        (existing.profile?.requested ?? "astra") !== choice.requested ||
        existing.gpu?.preset?.name !== req.preset ||
        existing.gpu?.path !== req.file ||
        existing.investigate?.path !== req.investigate ||
        existing.engine !== req.engine ||
        existing.project?.source !== req.source ||
        (existing.project?.revision ?? undefined) !== req.revision ||
        existing.event !== req.event ||
        existing.capture !== req.capture ||
        existing.prompt !== prompt ||
        existing.check !== check ||
        existing.at - existing.created !== delay * 1000
      )
        throw Error("CONFLICT");
      return describe(existing);
    }
    const created = Date.now();
    const input = { id, created, at: created + delay * 1000, prompt, check };
    if (req.preset !== undefined) {
      input.gpu = { preset: await approvePreset(req.preset) };
    } else if (req.event !== undefined) {
      const detail = parseEvent(req.event);
      const { frame, row } = await loadFrame(req.capture);
      input.capture = req.capture;
      input.event = req.event;
      const { file, size, mtime } = frame.localSource ?? row.gpu;
      input.gpu = { file, size, mtime, expected: frame.sha256, detail };
    } else if (req.file !== undefined) {
      input.gpu = { ...(await source(req.file)), path: req.file };
    } else if (!check) {
      let frame;
      if (req.capture) {
        frame = (await loadFrame(req.capture)).frame;
        input.capture = req.capture;
      }
      if (req.investigate !== undefined)
        input.investigate = {
          ...(await source(req.investigate)),
          path: req.investigate,
        };
      if (req.source !== undefined)
        input.project = await pin(req.source, req.revision);
      if (req.engine) input.engine = req.engine;
      const plan = compose(
        choice,
        await choose(choice.requested),
        input.investigate ? "investigate" : !!frame,
      );
      await authorize(plan.agent.model);
      input.profile = plan.profile;
      const agent = await harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: plan.agent },
        context,
      );
      if (frame)
        await agent.commit(async (tx) => {
          const doc = await tx.doc(Evidence, agent.id);
          const { artifacts, localSource, ...safe } = frame;
          doc.frame = safe;
        }, context);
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
