/** Read-only queries for rdc-cli 0.6.1. The host owns the session and PNG destination. */
const integer = (minimum: number, maximum: number) => ({ type: "integer" as const, minimum, maximum });
const choice = (...values: string[]) => ({ type: "string" as const, enum: values });
const flag = { type: "boolean" as const };
const stages = ["vs", "hs", "ds", "gs", "ps", "cs"];
const maxEid = 0xffffffff;
const fields = {
  eid: integer(1, maxEid),
  resource: integer(1, Number.MAX_SAFE_INTEGER),
  index: integer(0, 0xffff),
  pass: { type: "string" as const, pattern: "^[A-Za-z0-9_][A-Za-z0-9_. ()#-]{0,95}$" },
  limit: integer(1, 100),
  x: integer(0, 0xffff),
  y: integer(0, 0xffff),
  sample: integer(0, 63),
  primitive: integer(0, 0xffffffff),
  target: integer(0, 7),
  mip: integer(0, 31),
  slice: integer(0, 0xffff),
  set: integer(0, 0xffff),
  binding: integer(0, 0xffff),
  stage: choice(...stages),
  section: choice("topology", "viewport", "scissor", "blend", "stencil", "rasterizer",
    "depth-stencil", "msaa", "vbuffers", "ibuffer", "samplers", "push-constants", "vinputs", ...stages),
  overlay: choice("wireframe", "depth", "stencil", "backface", "viewport", "nan",
    "clipping", "overdraw", "triangle-size"),
  level: choice("high", "medium", "low", "info", "unknown"),
  deps: flag,
  reflect: flag,
  constants: flag,
  depth: flag,
  histogram: flag,
};

type Field = keyof typeof fields;
type Operation = { positional?: Field[]; optional?: Field[]; image?: boolean };

// Order matters. Pixel history and shader debugging use different positional orders.
const operations: Record<string, Operation> = {
  info: {},
  stats: {},
  passes: { optional: ["deps"] },
  pass: { positional: ["index"] },
  events: { optional: ["eid", "limit"] },
  event: { positional: ["eid"] },
  draws: { optional: ["pass", "limit"] },
  draw: { positional: ["eid"] },
  pipeline: { positional: ["eid"], optional: ["section"] },
  bindings: { positional: ["eid"], optional: ["set", "binding"] },
  shader: { positional: ["eid", "stage"], optional: ["reflect", "constants"] },
  resource: { positional: ["resource"] },
  usage: { positional: ["resource"] },
  pixel: { positional: ["x", "y", "eid"], optional: ["target", "sample"] },
  "pick-pixel": { positional: ["x", "y", "eid"], optional: ["target"] },
  "debug-pixel": { positional: ["eid", "x", "y"], optional: ["sample", "primitive"] },
  rt: { positional: ["eid"], optional: ["target", "depth", "overlay"], image: true },
  texture: { positional: ["resource", "eid"], optional: ["mip"], image: true },
  "tex-stats": { positional: ["resource", "eid"], optional: ["mip", "slice", "histogram"] },
  log: { optional: ["level", "eid"] },
};

export const parameters = {
  type: "object" as const,
  properties: { op: choice(...Object.keys(operations)), ...fields },
  required: ["op"],
  additionalProperties: false,
};

export const toolHelp = [
  "Read a RenderDoc capture. Choose op and only its listed fields (? optional):",
  ...Object.entries(operations).map(([op, { positional = [], optional = [] }]) =>
    op + "(" + [...positional, ...optional.map(key => key + "?")].join(", ") + ")"),
  "pass uses a zero-based index. draws filters by pass name. events starts at eid. Default limit 20.",
  "pixel = history, pick-pixel = color, debug-pixel = shader debug.",
  "rt returns PNG at eid. Choose at most one of target, depth=true, overlay.",
  "texture returns PNG at eid. Use tex-stats for numeric ranges and histograms.",
].join("\n");

function validate(field: Field, value: unknown): void {
  const rule = fields[field];
  if (rule.type === "integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < rule.minimum || value > rule.maximum) {
      throw new Error(`${field} must be an integer in [${rule.minimum}, ${rule.maximum}]`);
    }
  } else if (rule.type === "boolean") {
    if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
  } else if (typeof value !== "string" ||
    !("enum" in rule ? rule.enum.includes(value) : new RegExp(rule.pattern).test(value))) {
    throw new Error(`Invalid ${field}`);
  }
}

export function query(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected an RDC query object");
  const data: Record<string, unknown> = { ...input };
  const { op } = data;
  if (typeof op !== "string" || !Object.hasOwn(data, "op") || !Object.hasOwn(operations, op)) {
    throw new Error("Unknown RDC operation");
  }
  const { positional = [], optional = [], image = false } = operations[op];
  const allowed: string[] = ["op", ...positional, ...optional];
  for (const key of Object.keys(data)) {
    if (!allowed.includes(key)) throw new Error(`Unexpected field for ${op}: ${key}`);
  }
  for (const key of positional) {
    if (!Object.hasOwn(data, key)) throw new Error(`${op} requires ${key}`);
    validate(key, data[key]);
  }
  for (const key of optional) {
    if (Object.hasOwn(data, key)) validate(key, data[key]);
  }
  const targets = [data.target !== undefined, data.depth === true, data.overlay !== undefined];
  if (op === "rt" && targets.filter(Boolean).length > 1) {
    throw new Error("rt accepts only one of target, depth or overlay");
  }

  const args = op === "debug-pixel" ? ["debug", "pixel"] : [op];
  // rdc texture uses the replay cursor, so the host issues a separate goto.
  const seek = op === "texture" ? String(data.eid) : undefined;
  args.push(...positional.filter(key => !(seek && key === "eid")).map(key => String(data[key])));
  for (const key of optional) {
    const provided = Object.hasOwn(data, key);
    if (!provided && key !== "limit") continue;
    const value = provided ? data[key] : 20;
    if (key === "section") {
      args.push(String(value));
    } else if (op === "events" && key === "eid") {
      args.push("--range", `${value}:${maxEid}`);
    } else if (typeof value === "boolean") {
      if (value) args.push("--" + key);
    } else {
      args.push("--" + key, String(value));
    }
  }
  if (!image) args.push("--json");
  return { op, args, image, seek, params: data };
}
