import { grab } from "./capture.mjs";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative } from "node:path";
import { defineDoc, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { replay } from "./renderdoc.mjs";
import { replay as replayMetal } from "./metal.mjs";
import { replay as replayXctrace } from "./xctrace.mjs";
import { replay as replayMetalPerfTrace } from "./metalperftrace.mjs";

const adapters = new Map([
  [".rdc", replay],
  [".gputrace", replayMetal],
  [".trace", replayXctrace],
  [".atrc", replayMetalPerfTrace],
]);
const bundles = new Set([".gputrace", ".trace"]);

async function walkBundle(root) {
  const files = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const ls = await lstat(full);
      if (ls.isSymbolicLink()) throw Error("BAD_CAPTURE");
      if (ls.isDirectory()) {
        stack.push(full);
      } else if (ls.isFile()) {
        files.push({
          rel: relative(root, full).replace(/\\/g, "/"),
          full,
          size: ls.size,
          mtime: ls.mtimeMs,
        });
      }
    }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return files;
}

export async function source(path) {
  if (typeof path !== "string") throw Error("BAD_CAPTURE");
  const normalized = path.replace(/[\\/]+$/, "");
  const ext = extname(normalized).toLowerCase();
  if (
    !isAbsolute(normalized) ||
    /^[\\/]{2}/.test(normalized) ||
    !adapters.has(ext)
  )
    throw Error("BAD_CAPTURE");
  try {
    const file = await realpath(normalized);
    const resolvedExt = extname(file).toLowerCase();
    if (/^[\\/]{2}/.test(file) || !adapters.has(resolvedExt)) throw Error();
    const s = await stat(file);
    if (bundles.has(resolvedExt)) {
      if (!s.isDirectory()) throw Error();
      const entries = await walkBundle(file);
      if (!entries.length) throw Error();
      let size = 0;
      let mtime = s.mtimeMs;
      for (const e of entries) {
        size += e.size;
        if (e.mtime > mtime) mtime = e.mtime;
      }
      if (!size) throw Error();
      return { file, size, mtime };
    }
    if (!s.isFile() || !s.size) throw Error();
    return { file, size: s.size, mtime: s.mtimeMs };
  } catch {
    throw Error("BAD_CAPTURE");
  }
}
async function fingerprint(file) {
  const hash = createHash("sha256");
  const ext = extname(file).toLowerCase();
  if (bundles.has(ext)) {
    const entries = await walkBundle(file);
    for (const e of entries) {
      hash.update(e.rel + "\0" + e.size + "\0");
      for await (const data of createReadStream(e.full)) hash.update(data);
    }
    return hash.digest("hex");
  }
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest("hex");
}
// Serialize access to the replay GPU in this project. No persistent CLI handle
// is stored. A recovered Durable task can replay the same input again.
let queue = Promise.resolve();
export function inspect(input, id, root) {
  const job = queue.then(async () => {
    const launched = input.preset;
    if (launched) input = await source(await grab(launched, root, id));
    const verify = async () => {
      const current = await source(input.file);
      if (
        current.file !== input.file ||
        current.size !== input.size ||
        current.mtime !== input.mtime
      )
        throw Error("CAPTURE_CHANGED");
    };
    await verify();
    const sha256 = await fingerprint(input.file);
    if (input.expected && input.expected !== sha256)
      throw Error("CAPTURE_CHANGED");
    const frame = await adapters.get(extname(input.file).toLowerCase())(
      input.file,
      id,
      undefined,
      input.detail,
      root,
      input.timingRuns,
      input.workflow,
    );
    await verify();
    if (sha256 !== (await fingerprint(input.file)))
      throw Error("CAPTURE_CHANGED");
    return launched
      ? { ...frame, sha256, localSource: input }
      : { ...frame, sha256 };
  });
  queue = job.catch(() => {});
  return job;
}
export const Evidence = defineDoc({
  kind: "opticks.frame",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});
export const frameTools = [
  "overview",
  "passes",
  "draws",
  "pipeline",
  "duration",
  "bindings",
  "shader",
  "invocations",
].map((part) =>
  defineTool({
    name: "capture_" + part,
    deferred: true,
    replay: "safe",
    parameters: obj({}),
    description: {
      overview: "Frame identity, counts and missing data",
      passes: "First 128 passes with event ranges",
      draws: "First 64 draws",
      pipeline: "Pipeline at selected EID or first draw",
      bindings: "Stage, set and slot declarations at selected EID",
      shader: "Shader reflection at selected EID, not source",
      invocations: "Absolute invocation counters at selected EID",
      duration:
        "Top 10 GPU Duration events from replay in seconds, not frame time",
    }[part],
    async execute(_, api, ctx) {
      const doc = await api.snapshot(Evidence, api.conversationId, ctx);
      if (!doc?.frame) throw Error("NO_CAPTURE");
      const {
        passes,
        draws,
        pipeline,
        duration,
        bindings,
        shader,
        invocations,
        artifacts,
        localSource,
        ...summary
      } = doc.frame;
      const value = part === "overview" ? summary : doc.frame[part];
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify(value ?? { unsupported: part }),
          },
        ],
      };
    },
  }),
);
export function report(frame) {
  return [
    frame.adapter +
      " · " +
      frame.api +
      (frame.device ? " · " + frame.device : "") +
      " · " +
      frame.events +
      " events · " +
      frame.passCount +
      " passes",
    "Draw Calls: " + frame.drawCalls,
    "SHA256 " + frame.sha256,
    frame.localSource?.file,
    ...frame.passes.map(
      (p) =>
        "E" +
        p.begin +
        "–" +
        p.end +
        " " +
        p.name +
        " · " +
        p.draws +
        " draws · " +
        p.dispatches +
        " dispatches",
    ),
    frame.event && "E" + frame.event.eid + " " + frame.event.name,
    frame.shader &&
      [
        frame.shader.stage,
        frame.shader.entry,
        "shader",
        frame.shader.shader,
      ].join(" "),
    frame.shader &&
      JSON.stringify({
        inputs: frame.shader.inputs,
        outputs: frame.shader.outputs,
        cbuffers: frame.shader.cbuffers,
      }),
    frame.bindings &&
      "Bindings " + frame.bindings.rows.length + "/" + frame.bindings.total,
    ...(frame.bindings?.rows ?? []).map(
      (r) =>
        r.stage +
        " " +
        r.kind +
        " set=" +
        r.set +
        " slot=" +
        r.slot +
        " " +
        r.name,
    ),
    ...(frame.invocations ?? []).map(
      (r) => r.counter + " " + r.value + " " + r.unit,
    ),
    ...(frame.artifacts ?? []).map(
      (r) => r.kind + " " + r.id + " · " + r.size + " B " + r.path,
    ),
    frame.pipeline &&
      "E" +
        frame.pipeline.eid +
        " " +
        frame.pipeline.topology +
        " PSO " +
        frame.pipeline.graphics +
        " compute " +
        (frame.pipeline.compute ?? "—"),
    frame.duration &&
      "GPU Duration (replay, not frame time) · " +
        frame.duration.samples +
        " samples",
    ...(frame.duration?.top ?? []).map(
      (r) =>
        "E" +
        r.eid +
        " " +
        (r.value * 1e6).toFixed(3) +
        " µs " +
        (r.name ?? ""),
    ),
    frame.passCount > frame.passes.length && "Pass list truncated to 128",
    ...frame.warnings,
  ]
    .filter(Boolean)
    .join("\n");
}
