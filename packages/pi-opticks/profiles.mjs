import { probe } from "./graphics/investigation.mjs";
import { frameTools } from "./graphics/index.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineTool } from "@earendil-works/pi-durable";
import { int, obj } from "@earendil-works/pi-schema";

const output = (text) => ({ output: [{ type: "text", text }] });
export const tools = [
  probe,
  ...frameTools,
  defineTool({
    name: "host_clock",
    description: "Current host UTC time.",
    parameters: obj({}),
    replay: "safe",
    async execute() {
      return output(new Date().toISOString());
    },
  }),
  defineTool({
    name: "gpu_footprint",
    deferred: true,
    description:
      "Exact uncompressed base-level bytes for width × height × bytesPerPixel × samples × layers. Excludes alignment, compression and mipmaps.",
    parameters: obj({
      width: int(),
      height: int(),
      bytesPerPixel: int(),
      samples: int(),
      layers: int(),
    }),
    replay: "safe",
    async execute({ width, height, bytesPerPixel, samples, layers }) {
      const dims = [width, height, bytesPerPixel, samples, layers];
      if (!dims.every((n) => Number.isSafeInteger(n) && n > 0))
        throw Error("Expected positive integers");
      return output(dims.reduce((a, b) => a * BigInt(b), 1n) + " bytes");
    },
  }),
];
export const targets = {
  astra: { provider: "openai", modelId: "gpt-6.3-astra" },
  flash: { provider: "deepseek", modelId: "deepseek/deepseek-v4-flash" },
  neon: { provider: "gemini", modelId: "gemini/gemini-4-neon" },
};
const profiles = {
  general: {
    role: "Answer standalone requests.",
    model: "astra",
    tools: ["host_clock"],
    skills: [],
  },
  architect: {
    role: "Compare architecture alternatives.",
    model: "astra",
    tools: [],
    skills: ["design-review"],
  },
  graphics: {
    role: "Triage graphics failures and frame captures.",
    model: "astra",
    tools: ["gpu_footprint", "host_clock"],
    skills: ["gpu-triage"],
  },
  reviewer: {
    role: "Review supplied changes for regressions.",
    model: "flash",
    tools: [],
    skills: ["design-review"],
  },
};
export function catalog() {
  return Object.entries(profiles).map(([name, p]) => ({ name, ...p }));
}
export function selection(req) {
  const name = req.profile === undefined ? "general" : req.profile;
  if (typeof name !== "string" || !Object.hasOwn(profiles, name))
    throw Error("BAD_PROFILE");
  const requested = req.model === undefined ? profiles[name].model : req.model;
  if (typeof requested !== "string" || !Object.hasOwn(targets, requested))
    throw Error("BAD_PROFILE");
  return { name, requested };
}
export function compose({ name, requested }, route, attached = false) {
  const base = profiles[name];
  const p = attached
    ? {
        ...base,
        tools: [...base.tools, ...frameTools.map((t) => t.name)],
        skills: [...base.skills, "frame-analysis"],
      }
    : base;
  if (attached === "investigate") {
    p.tools.push(probe.name);
    p.skills.push("gpu-investigation");
  }
  const skills = ["evidence", ...p.skills].map((id) => {
    const text = readFileSync(
      new URL("./skills/" + id + "/SKILL.md", import.meta.url),
      "utf8",
    ).replaceAll("\r\n", "\n");
    return { id, text };
  });
  const instructions = [
    p.role,
    "Only the supplied text and explicitly offered tools are available. No project files, shell, or prior chat. Do not claim to have inspected or changed files.",
    ...skills.map((s) => s.text),
  ].join("\n\n");
  const enabled = p.tools.map((n) => tools.find((t) => t.name === n));
  const agent = {
    model: targets[route.selected],
    thinkingLevel: route.selected === "astra" ? "low" : "off",
    maxTurns: 4,
    instructions,
    tools: enabled,
    modelTools: enabled,
  };
  const spec = {
    name,
    requested,
    ...route,
    model: agent.model,
    tools: p.tools,
    skills: skills.map((s) => s.id),
    maxTurns: agent.maxTurns,
    thinkingLevel: agent.thinkingLevel,
  };
  const revision = createHash("sha256")
    .update(JSON.stringify([spec, instructions, enabled]))
    .digest("hex");
  return { agent, profile: { ...spec, revision } };
}
