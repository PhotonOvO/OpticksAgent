import { defineDoc, defineTool } from "@earendil-works/pi-durable";
import { int, obj } from "@earendil-works/pi-schema";
import { inspect } from "./index.mjs";

// This document is private to the host. Never serialize it as model context.
export const Investigation = defineDoc({
  kind: "opticks.gpu-investigation",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ probes: [] }),
  checkpointWhen: () => true,
});
const maxProbes = 4;
const reply = (value) => ({
  output: [{ type: "text", text: JSON.stringify(value) }],
});
export function brief(frame) {
  const { sha256, api, events, drawCalls, passCount, duration, warnings } =
    frame;
  return {
    sha256,
    api,
    events,
    drawCalls,
    passCount,
    signals: frame.signals,
    duration,
    warnings,
    passes: frame.passes.slice(0, 32),
    draws: frame.draws?.slice(-8),
  };
}

export function makeProbe(replay = inspect) {
  return defineTool({
    name: "capture_investigate",
    deferred: true,
    replay: "safe",
    description:
      "Replay one EID of the attached capture. Returns pipeline, active-stage reflection, bindings, resolved descriptors, counters, output statistics. Use texture=0 to export the pass color/depth target automatically, or a texture ID from this event's descriptors. PNG remains local. Four unique probes per investigation.",
    parameters: obj({ eid: int(), texture: int() }),
    async execute({ eid, texture }, api, ctx) {
      if (
        ![eid, texture].every(
          (v) => Number.isSafeInteger(v) && v >= 0 && v <= 0xffffffff,
        ) ||
        !eid
      )
        return reply({ error: "INVALID_EVENT" });
      const reservation = await api.commit(async (tx) => {
        const doc = await tx.doc(Investigation, api.conversationId);
        if (!doc.source) return { error: "NO_CAPTURE" };
        const prior = doc.probes.find(
          (p) => p.eid === eid && p.texture === texture,
        );
        if (prior?.result) return { cached: prior.result };
        if (prior && prior.task !== api.taskId) return { error: "IN_PROGRESS" };
        if (!prior) {
          if (doc.probes.length >= maxProbes) return { error: "PROBE_LIMIT" };
          doc.probes.push({
            task: api.taskId,
            eid,
            texture,
            started: Date.now(),
          });
        }
        return {
          input: { ...doc.source, detail: { eid, investigate: true, texture } },
          id: doc.id,
          root: doc.root,
        };
      }, ctx);
      if (reservation.error) return reply(reservation);
      if (reservation.cached) return reply(reservation.cached);
      let result,
        files = [];
      try {
        const frame = await replay(
          reservation.input,
          reservation.id,
          reservation.root,
        );
        if (frame.sha256 !== reservation.input.expected)
          throw Error("CAPTURE_CHANGED");
        const {
          event,
          pipeline,
          bindings,
          descriptors,
          shader,
          invocations,
          textureStats,
          targets,
          warnings,
        } = frame;
        files = (frame.artifacts ?? []).map((a) => a.path);
        result = JSON.parse(
          JSON.stringify({
            event,
            pipeline,
            bindings,
            descriptors,
            shader,
            invocations,
            textureStats,
            targets,
            warnings,
            localExports: files.length,
          }),
        );
      } catch (e) {
        result = {
          eid,
          error: [
            "CAPTURE_CHANGED",
            "RDC_UNKNOWN_EVENT",
            "GPUDEBUG_UNKNOWN_EVENT",
            "XCTRACE_UNKNOWN_EVENT",
            "METALPERFTRACE_UNKNOWN_EVENT",
            "GPUDEBUG_NOT_CONFIGURED",
            "XCTRACE_NOT_CONFIGURED",
            "METALPERFTRACE_NOT_CONFIGURED",
            "BAD_CAPTURE",
          ].includes(e.message)
            ? e.message
            : "PROBE_FAILED",
        };
      }
      await api.commit(async (tx) => {
        const doc = await tx.doc(Investigation, api.conversationId);
        const p = doc.probes.find((p) => p.task === api.taskId);
        p.result = result;
        p.files = files;
        p.finished = Date.now();
      }, ctx);
      return reply(result);
    },
  });
}
export const probe = makeProbe();

export function evidenceLines(doc) {
  if (!doc?.probes?.length) return ["本次仅完成初始回放，模型未选择具体事件。"];
  return doc.probes.map((p) => {
    const r = p.result;
    return [
      "E" + p.eid,
      r?.event?.name,
      r?.shader?.entry,
      r?.error,
      r?.bindings && r.bindings.total + " bindings",
      r?.textureStats &&
        "texture " +
          r.textureStats.id +
          " RGBA min " +
          JSON.stringify(r.textureStats.min) +
          " max " +
          JSON.stringify(r.textureStats.max),
      ...(r?.warnings ?? []),
      ...(p.files ?? []),
    ]
      .filter(Boolean)
      .join(" · ");
  });
}
