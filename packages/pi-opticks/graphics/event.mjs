import { mkdir, mkdtemp, stat, open } from "node:fs/promises";
import { join } from "node:path";

export function parseEvent(value) {
  if (typeof value !== "string") throw Error("BAD_EVENT");
  const [eid, ...args] = value.trim().split(/\s+/);
  const valid = (n) => /^[1-9]\d{0,9}$/.test(n) && Number(n) <= 0xffffffff;
  if (!valid(eid)) throw Error("BAD_EVENT");
  const options = { eid: Number(eid) };
  for (const arg of args) {
    const [key, n, ...tail] = arg.split("=");
    if (tail.length) throw Error("BAD_EVENT");
    if (
      ["ps", "vs", "cs", "gs", "hs", "ds"].includes(key) &&
      n === undefined &&
      !options.stage
    )
      options.stage = key;
    else if (["rt", "source"].includes(key) && n === undefined && !options[key])
      options[key] = true;
    else if (["texture", "buffer"].includes(key) && valid(n) && !options[key])
      options[key] = Number(n);
    else throw Error("BAD_EVENT");
  }
  if (options.source && !options.stage) throw Error("BAD_EVENT");
  return options;
}
const clean = (value) =>
  (/[\\/]/.test(value) ? "[redacted]" : String(value ?? ""))
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .slice(0, 120);
const number = (n) => (Number.isSafeInteger(n) ? n : null);
export async function eventDetail(options, root, call, json, frame) {
  const { eid } = options;
  const id = String(eid);
  const events = await json("events");
  const event = events.find((e) => e.eid === eid);
  if (!event) throw Error("RDC_UNKNOWN_EVENT");
  await call("goto", id);
  frame.event = { eid, name: clean(event.name), type: clean(event.type) };
  // A copy may inherit unrelated pipeline state from the last draw.
  if (options.investigate && /copy|clear|resolve|present/i.test(event.type)) {
    delete frame.pipeline;
    frame.warnings.push("NO_SHADER_STAGE");
    return;
  }
  const optional = async (name, fn) => {
    try {
      await fn();
    } catch {
      frame.warnings.push(name + "_UNAVAILABLE");
    }
  };
  await optional("BINDINGS", async () => {
    const rows = await json("bindings", id);
    if (!Array.isArray(rows) || rows.some((r) => r.eid !== eid)) throw Error();
    frame.bindings = {
      total: rows.length,
      rows: rows.slice(0, 128).map((r) => ({
        stage: clean(r.stage),
        kind: clean(r.kind),
        set: number(r.set),
        slot: number(r.slot),
        name: clean(r.name),
      })),
    };
  });
  const stage = options.investigate
    ? /dispatch/i.test(event.type)
      ? "cs"
      : /draw/i.test(event.type)
        ? "ps"
        : undefined
    : options.stage;
  if (stage)
    await optional("REFLECTION", async () => {
      const r = await json("shader", id, stage, "--reflect");
      if (r.eid !== eid || r.stage !== stage || !r.reflection) throw Error();
      const fields = (key) =>
        (r.reflection[key] ?? []).slice(0, 32).map((x) => ({
          name: clean(x.name),
          index: number(x.location ?? x.slot),
        }));
      frame.shader = {
        stage,
        shader: number(r.shader),
        entry: clean(r.entry),
        inputs: fields("inputs"),
        outputs: fields("outputs"),
        cbuffers: fields("cbuffers"),
      };
    });
  await optional("INVOCATIONS", async () => {
    const { rows } = await json(
      "counters",
      "--eid",
      id,
      "--name",
      "Invocations",
    );
    const selected = rows.filter(
      (r) =>
        r.eid === eid &&
        r.unit === "Absolute" &&
        Number.isFinite(r.value) &&
        r.value >= 0,
    );
    if (!selected.length) throw Error();
    frame.invocations = selected.slice(0, 24).map((r) => ({
      counter: clean(r.counter),
      value: r.value,
      unit: r.unit,
    }));
  });
  const exports = [];
  if (options.investigate) {
    const textures = new Set();
    await optional("DESCRIPTORS", async () => {
      const rows = await json("descriptors", id);
      if (!Array.isArray(rows)) throw Error();
      frame.descriptors = rows.slice(0, 64).map((r) => {
        const resource = number(r.resource_id);
        if (resource > 0 && /image|texture/i.test(r.type))
          textures.add(resource);
        return {
          stage: clean(r.stage),
          type: clean(r.type),
          binding: clean(r.binding),
          resource,
          format: clean(r.format),
        };
      });
    });
    let target;
    await optional("TARGETS", async () => {
      const index = frame.passes.findIndex(
        (p) => eid >= p.begin && eid <= p.end,
      );
      if (index < 0) throw Error();
      const pass = await json("pass", String(index));
      if (
        pass.begin_eid !== frame.passes[index].begin ||
        pass.end_eid !== frame.passes[index].end
      )
        throw Error();
      frame.targets = [...(pass.color_targets ?? []), pass.depth_target]
        .filter(Boolean)
        .slice(0, 9)
        .map((t) => ({
          id: number(t.id),
          width: number(t.width),
          height: number(t.height),
          format: clean(t.format),
        }));
      for (const t of frame.targets) if (t.id > 0) textures.add(t.id);
      target = frame.targets[0]?.id;
    });
    const selected = options.texture || target;
    if (!selected || !textures.has(selected)) {
      frame.warnings.push(
        options.texture ? "TEXTURE_NOT_BOUND" : "NO_OUTPUT_TEXTURE",
      );
      return;
    }
    options = { eid, texture: selected };
    await optional("TEXTURE_STATS", async () => {
      const stats = await json("tex-stats", String(selected), id);
      if (stats.id !== selected || stats.eid !== eid) throw Error();
      const rgba = (v) =>
        ["r", "g", "b", "a"].map((k) => (Number.isFinite(v[k]) ? v[k] : null));
      frame.textureStats = {
        id: selected,
        min: rgba(stats.min),
        max: rgba(stats.max),
      };
    });
    await call("goto", id);
  }
  if (options.rt) exports.push(["target.png", ["rt", id]]);
  if (options.source)
    exports.push(["source.txt", ["shader", id, stage, "--source"]]);
  for (const kind of ["buffer", "texture"]) {
    if (options[kind])
      exports.push([
        kind === "buffer" ? "buffer.bin" : "texture.png",
        [kind, String(options[kind])],
      ]);
  }
  if (!exports.length) return;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, "event-"));
  frame.artifacts = [];
  for (const [name, args] of exports)
    await optional(name.split(".")[0].toUpperCase(), async () => {
      const [kind, rid] = args;
      if (kind === "texture" || kind === "buffer") {
        const r = await json("resource", rid);
        if (
          r.id !== Number(rid) ||
          r.type?.toLowerCase() !== kind ||
          !Number.isSafeInteger(r.size) ||
          r.size <= 0 ||
          r.size > 64 * 1024 * 1024
        )
          throw Error();
        if (kind === "texture" && !(r.width * r.height <= 16777216))
          throw Error();
      }
      const path = join(dir, name);
      await call(...args, "-o", path);
      const { size } = await stat(path);
      if (!size || size > 128 * 1024 * 1024) throw Error();
      if (name.endsWith(".png")) {
        const f = await open(path, "r");
        try {
          const bytes = Buffer.alloc(8);
          await f.read(bytes);
          if (bytes.toString("hex") !== "89504e470d0a1a0a") throw Error();
        } finally {
          await f.close();
        }
      }
      frame.artifacts.push({ path, size, kind, id: rid });
    });
}
