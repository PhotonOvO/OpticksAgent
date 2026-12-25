import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

export function options(text, cwd) {
  const out = {};
  while (text.startsWith("--")) {
    const m =
      /^--(source|engine|revision)\s+(?:"([^"]+)"|(\S+))\s+([\s\S]+)$/.exec(
        text,
      );
    if (!m || Object.hasOwn(out, m[1])) throw Error("BAD_CONTEXT");
    out[m[1]] = m[2] ?? m[3];
    text = m[4].trim();
  }
  if (out.source) out.source = resolve(cwd, out.source);
  validate(out);
  return { prompt: text, ...out };
}
export function validate({ engine, source, revision }) {
  if (
    (engine !== undefined &&
      (typeof engine !== "string" ||
        !/^(unity|urp|hdrp|ue|opticks|custom|unknown)$/.test(engine))) ||
    (revision !== undefined &&
      (!source ||
        typeof revision !== "string" ||
        !/^[a-f0-9]{7,40}$/i.test(revision)))
  )
    throw Error("BAD_CONTEXT");
}
const families = {
  unity:
    /UnityPer(?:Draw|Camera|Frame|Material)|UnityObjectToClipPos|_Camera(?:Depth|Opaque)Texture|UniversalRenderPipeline|HDRenderPipeline|ScriptableRenderContext|UnityEngine/i,
  ue: /FBasePass(?:PS|VS)|FDeferredShadingSceneRenderer|UnrealEngine|Nanite|LumenScene|LumenScreenProbeGather|VirtualShadowMap|FSceneTextures/i,
  opticks: /Opticks|fragmentHdrMain|shadowCullingMain/i,
};
export function classifyWorkflow(prompt) {
  const text = String(prompt ?? "");
  return /研究|方案|渲染流程|渲染管线|技术|原理|架构|怎么实现|如何实现|rendering|pipeline|technique|\bgi\b|gpu[ -]?driven/i.test(
    text,
  )
    ? "research"
    : /耗时|瓶颈|性能|慢|slow|perf|hotspot|fps|帧率|功耗|温控|卡顿|hang/i.test(
          text,
        )
      ? "performance"
      : "visual";
}
export function assess(frame, prompt, engine) {
  const groups = {
    pass: frame.passes.map((p) => p.name),
    resource: frame.signals?.resources ?? [],
    entry: [],
    binding: [],
  };
  for (const s of frame.signals?.samples ?? []) {
    groups.entry.push(s.entry);
    groups.binding.push(...s.bindings);
  }
  const candidates = Object.entries(families)
    .map(([name, re]) => {
      const hits = [];
      for (const [kind, labels] of Object.entries(groups)) {
        const hit = labels.find((l) => re.test(l));
        if (hit) hits.push({ kind, label: hit });
      }
      return { name, hits };
    })
    .filter((x) => x.hits.length);
  const strong = candidates.filter(
    (c) =>
      c.hits.length >= 2 &&
      new Set(c.hits.map((h) => h.label.toLowerCase())).size >= 2,
  );
  const detected = strong.length === 1 ? strong[0].name : "unknown";
  const hint =
    engine ??
    prompt
      .match(
        /(?:这是|来自|使用的是|项目是|captured from |this is )\s*(?:一个|一份|an? )?\s*(Unity\s*(?:URP|HDRP)?|UE[45]?|Unreal|Opticks|URP|HDRP|custom|自研)/i,
      )?.[1]
      .trim()
      .toLowerCase()
      .replace(/^unity\s*(?=urp|hdrp)/, "")
      .replace(/^(unreal|ue[45])$/, "ue")
      .replace("自研", "custom");
  const family = ["urp", "hdrp"].includes(hint) ? "unity" : hint;
  const conflict =
    !!family &&
    family !== "unknown" &&
    detected !== "unknown" &&
    family !== detected;
  const workflow = classifyWorkflow(prompt);
  return {
    workflow,
    hint: hint ?? null,
    detected,
    confidence: detected === "unknown" ? "insufficient" : "probable",
    conflict,
    candidates,
    guide: conflict ? "unknown" : (family ?? detected),
  };
}
export function guides(context, api) {
  const ids = [
    "engine-" + context.guide,
    ...(context.workflow === "research" ? ["rendering-research"] : []),
    ...(/vulkan/i.test(api)
      ? ["api-vulkan"]
      : /d3d|direct3d/i.test(api)
        ? ["api-d3d"]
        : /metal/i.test(api)
          ? ["api-metal"]
          : []),
  ];
  const text = ids
    .map((id) =>
      readFileSync(
        new URL("../skills/" + id + "/SKILL.md", import.meta.url),
        "utf8",
      ),
    )
    .join("\n");
  return { ids, text, hash: createHash("sha256").update(text).digest("hex") };
}

export async function signals(frame, json, label) {
  const result = { edges: [], resources: [], samples: [] };
  try {
    const { edges } = await json("passes", "--deps");
    result.edges = edges.slice(0, 48).map((e) => ({
      from: label(e.src),
      to: label(e.dst),
      resources: e.resources.filter(Number.isSafeInteger).slice(0, 12),
    }));
    if (edges.length > 48 || edges.some((e) => e.resources.length > 12))
      frame.warnings.push("GRAPH_TRUNCATED");
  } catch {
    frame.warnings.push("DEPENDENCIES_UNAVAILABLE");
  }
  try {
    const resources = await json("resources");
    result.resources = resources
      .map((r) => label(r.name))
      .filter((n) => n && Object.values(families).some((re) => re.test(n)))
      .slice(0, 16);
  } catch {
    frame.warnings.push("RESOURCE_NAMES_UNAVAILABLE");
  }
  // Pass names need not be unique. Preserve the original event IDs for the
  // resources shared across the largest number of edges.
  const frequency = new Map();
  for (const edge of result.edges)
    for (const id of new Set(edge.resources)) {
      if (id > 0) frequency.set(id, (frequency.get(id) ?? 0) + 1);
    }
  result.usage = [];
  for (const [id] of [...frequency].sort((a, b) => b[1] - a[1]).slice(0, 4)) {
    try {
      const data = await json("usage", String(id));
      if (data.id !== id || !Array.isArray(data.entries)) throw Error();
      const entries = data.entries.filter(
        (e) => Number.isSafeInteger(e.eid) && e.eid > 0,
      );
      const sample =
        entries.length > 24
          ? [...entries.slice(0, 12), ...entries.slice(-12)]
          : entries;
      result.usage.push({
        id,
        total: entries.length,
        events: sample.map((e) => ({ eid: e.eid, usage: label(e.usage) })),
      });
    } catch {
      frame.warnings.push("NO_USAGE_R" + id);
    }
  }
  const draws = frame.draws ?? [],
    top = frame.duration?.top ?? [];
  const selected = new Set();
  for (const d of [
    top.find((d) => /dispatch/i.test(d.type)),
    top.find((d) => /draw/i.test(d.type)),
    draws.at(-1),
    draws[0],
    ...top,
  ]) {
    if (
      !d ||
      !Number.isSafeInteger(d.eid) ||
      selected.has(d.eid) ||
      !/draw|dispatch/i.test(d.type)
    )
      continue;
    selected.add(d.eid);
    const stage = /dispatch/i.test(d.type) ? "cs" : "ps",
      eid = String(d.eid);
    const sample = { eid: d.eid, stage, entry: "", bindings: [] };
    try {
      const shader = await json("shader", eid, stage);
      if (shader.eid !== d.eid || shader.stage !== stage) throw Error();
      sample.entry = label(shader.entry);
    } catch {
      frame.warnings.push("NO_SHADER_E" + eid);
    }
    try {
      const bindings = await json("bindings", eid);
      sample.bindings = [
        ...new Set(
          bindings
            .filter((b) => b.eid === d.eid)
            .map((b) => label(b.name))
            .filter(Boolean),
        ),
      ].slice(0, 16);
    } catch {
      frame.warnings.push("NO_BINDINGS_E" + eid);
    }
    result.samples.push(sample);
    if (selected.size >= 4) break;
  }
  return result;
}
