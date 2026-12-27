import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import { ensure, hash } from "../domain.js";

export function fileBytes(path: string, max: number) {
  const s = lstatSync(path);
  ensure(
    s.isFile() && s.size > 0 && s.size <= max,
    "Invalid or oversized input file",
  );
  const b = readFileSync(path);
  ensure(b.length === s.size, "Input size changed");
  return b;
}

function command(
  tool: "spirv-val" | "spirv-dis",
  args: string[],
  input?: Buffer,
) {
  const p = spawnSync(tool, args, {
    input,
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    shell: false,
  });
  if ((p.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    throw Error("Missing Vulkan SDK tool on PATH: " + tool);
  ensure(
    !p.error && p.status === 0,
    tool + " failed: " + (p.error?.message ?? p.stderr).slice(0, 350),
  );
  return p.stdout;
}

type Location = {
  file: string;
  sourceId: string;
  line: number;
  column: number;
};
type Instruction = {
  op: string;
  id?: string;
  args: string[];
  offset: number;
  fn?: string;
  loc?: Location;
};
const ref = (arg: string) => /^%[0-9]+$/.test(arg);
const text = (s: string) => s.slice(1, -1).replace(/\\(["\\])/g, "$1");
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 128);

// Raw-ID spirv-dis can emit multiline strings containing semicolons, quotes,
// backslashes and even apparent instructions. Split only outside quoted text.
function* lines(assembly: string) {
  let start = 0,
    quoted = false;
  for (let i = 0; i < assembly.length; i++) {
    const c = assembly[i]!;
    if (quoted && c === "\\") {
      i++;
      continue;
    }
    if (c === '"') quoted = !quoted;
    if (!quoted && c === "\n") {
      yield assembly.slice(start, i).trim();
      start = i + 1;
    }
  }
  ensure(!quoted, "Unclosed SPIR-V literal");
  if (start < assembly.length) yield assembly.slice(start).trim();
}

function decode(assembly: string, offsets?: number[]) {
  ensure(
    Buffer.byteLength(assembly) <= 32 * 1024 * 1024,
    "Disassembly too large",
  );
  const instructions: Instruction[] = [];
  const defs = new Map<string, Instruction>();
  const names = new Map<string, string>();
  const files = new Map<string, string>();
  const decorations = new Map<string, Map<string, string>>();
  const groups: string[][] = [];
  let fn: string | undefined, loc: Location | undefined;
  let prior = -1;
  for (const line of lines(assembly)) {
    if (!line || line.startsWith(";")) continue;
    const suffix = /;\s*0x([0-9a-f]+)$/i.exec(line);
    ensure(suffix, "Expected spirv-dis --raw-id --offsets");
    const offset = Number.parseInt(suffix[1]!, 16);
    ensure(
      Number.isSafeInteger(offset) &&
        offset > prior &&
        offset % 4 === 0 &&
        (!offsets || offsets[instructions.length] === offset),
      "Invalid SPIR-V instruction offset",
    );
    prior = offset;
    const match = /^(?:(%\d+)\s*=\s*)?(Op\w+)(?:\s+([\s\S]*))?$/.exec(
      line.slice(0, suffix.index).trimEnd(),
    );
    ensure(match, "Invalid SPIR-V instruction");
    const [, id, op] = match;
    const args = match[3]?.match(/"(?:[^"\\]|\\[\s\S])*"|[^\s"]+/g) ?? [];
    const a = args[0]!,
      b = args[1]!,
      c = args[2]!;
    if (op === "OpFunction") fn = id;
    if (op === "OpString") files.set(id!, clean(text(a).split(/[/\\]/).pop()!));
    if (op === "OpName") names.set(a, clean(text(b)));
    if (op === "OpDecorate") {
      const attrs = decorations.get(a) ?? new Map<string, string>();
      attrs.set(b, c ?? "");
      decorations.set(a, attrs);
    }
    if (op === "OpGroupDecorate") groups.push(args);
    if (op === "OpLine") {
      ensure(
        files.has(a) && Number.isInteger(+b) && Number.isInteger(+c),
        "Invalid OpLine",
      );
      loc = { file: files.get(a)!, sourceId: a, line: +b, column: +c };
    }
    if (op === "OpNoLine" || op === "OpFunctionEnd") loc = undefined;
    const ins: Instruction = { op: op!, id, args, offset, fn, loc };
    instructions.push(ins);
    ensure(instructions.length <= 250000, "SPIR-V instruction limit exceeded");
    if (id) {
      ensure(!defs.has(id), "Duplicate result ID");
      defs.set(id, ins);
    }
    if (op === "OpFunctionEnd") fn = undefined;
    if (
      /^Op(?:Branch|Switch|Return|Kill|TerminateInvocation|Unreachable)/.test(
        op!,
      )
    )
      loc = undefined;
  }
  ensure(
    !offsets || offsets.length === instructions.length,
    "Incomplete SPIR-V listing",
  );
  for (const [group, ...targets] of groups)
    for (const target of targets) {
      const attrs = decorations.get(target) ?? new Map<string, string>();
      for (const [key, value] of decorations.get(group!) ?? [])
        attrs.set(key, value);
      decorations.set(target, attrs);
    }
  return { instructions, defs, names, files, decorations };
}

type Listing = ReturnType<typeof decode>;
function bindingType(v: Instruction, listing: Listing) {
  const lookup = (id?: string) => (id ? listing.defs.get(id) : undefined);
  let type = lookup(lookup(v.args[0])?.args[1]);
  let depth = 0;
  while (type?.op === "OpTypeArray" || type?.op === "OpTypeRuntimeArray") {
    ensure(++depth <= 32, "Too many descriptor wrappers");
    type = lookup(type.args[0]);
  }
  switch (type?.op) {
    case "OpTypeSampler":
      return "sampler";
    case "OpTypeSampledImage": {
      // GLSL samplerBuffer wraps a Buffer image without a sampler descriptor.
      const image = lookup(type.args[0]);
      if (image?.op === "OpTypeImage" && image.args[1] === "Buffer")
        return "sampled-texel-buffer";
      return "combined-image-sampler";
    }
    case "OpTypeImage": {
      if (type.args[1] === "SubpassData") return "input-attachment";
      const dimension = type.args[1] === "Buffer" ? "texel-buffer" : "image";
      return (
        (type.args[5] === "2"
          ? "storage-"
          : type.args[5] === "1"
            ? "sampled-"
            : "unknown-") + dimension
      );
    }
    case "OpTypeStruct":
      if (
        v.args[1] === "StorageBuffer" ||
        listing.decorations.get(type.id!)?.has("BufferBlock")
      )
        return "storage-buffer";
      if (v.args[1] === "Uniform") return "uniform-buffer";
      return "unknown-struct";
    default:
      return type?.op ?? "unknown";
  }
}
const traceSchema = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  entry: z.string().min(1),
  stage: z.string().min(1),
  samples: z
    .array(
      z.strictObject({
        offset: z.int().nonnegative(),
        invocation: z.string().min(1).max(128),
        value: z.string().min(1).max(256),
      }),
    )
    .min(1)
    .max(4096),
});
const layoutSchema = z.strictObject({
  stage: z.string().min(1),
  entry: z.string().min(1),
  bindings: z
    .array(
      z.strictObject({
        set: z.int().nonnegative(),
        binding: z.int().nonnegative(),
        type: z.enum([
          "sampler",
          "combined-image-sampler",
          "input-attachment",
          "storage-texel-buffer",
          "sampled-texel-buffer",
          "storage-image",
          "sampled-image",
          "storage-buffer",
          "uniform-buffer",
        ]),
        name: z.string().min(1).max(128).optional(),
      }),
    )
    .max(4096),
});

function contract(
  layout: unknown,
  entry: { stage: string; name: string },
  descriptors: {
    binding: number | null;
    set: number | null;
    type: string;
    name?: string;
    referenced: boolean;
    id: string;
  }[],
) {
  const expected = layoutSchema.parse(layout);
  ensure(
    expected.stage === entry.stage && expected.entry === entry.name,
    "Layout targets another stage or entry",
  );
  const slots = new Map(
    expected.bindings.map((b) => [b.set + ":" + b.binding, b]),
  );
  ensure(slots.size === expected.bindings.length, "Duplicate layout slot");
  const seen = new Set<string>();
  const issues = [];
  for (const d of descriptors.filter((d) => d.referenced)) {
    const slot = d.set + ":" + d.binding;
    const spec = slots.get(slot);
    if (seen.has(slot))
      issues.push({ slot, id: d.id, issue: "multiple shader variables" });
    seen.add(slot);
    if (!spec) issues.push({ slot, id: d.id, issue: "no CPU binding" });
    else if (
      spec.type !== d.type ||
      (spec.name !== undefined && spec.name !== d.name)
    )
      issues.push({
        slot,
        id: d.id,
        issue: "incompatible descriptor",
        expected: spec,
      });
  }
  return {
    issues,
    unreferenced: [...slots.keys()].filter((s) => !seen.has(s)),
  };
}
export interface Selection {
  layout?: unknown;
  entry?: string;
  stage?: string;
  line?: number;
  file?: string;
  offset?: number;
  result?: string;
  trace?: unknown;
}
const executable = (i: Instruction) =>
  ![
    "OpLine",
    "OpNoLine",
    "OpFunction",
    "OpFunctionEnd",
    "OpLabel",
    "OpFunctionParameter",
  ].includes(i.op);
function describe(i: Instruction) {
  return {
    offset: i.offset,
    op: i.op,
    result: i.id,
    fn: i.fn,
    loc: i.loc,
    ids: i.args.filter(ref).slice(0, 32),
  };
}

// A static backwards slice. Join all possible calls/returns and exact-pointer
// stores. It intentionally does not infer aliasing, branch outcomes or values.
function slice(
  roots: Instruction[],
  body: Instruction[],
  defs: Listing["defs"],
) {
  const incoming = new Map<string, Instruction[]>();
  const returns = new Map<string, Instruction[]>();
  const stores = new Map<string, Instruction[]>();
  const params = new Map<string, string[]>();
  function add<T>(map: Map<string, T[]>, k: string, v: T) {
    const existing = map.get(k);
    if (existing) existing.push(v);
    else map.set(k, [v]);
  }
  for (const i of body) {
    if (i.op === "OpFunctionParameter") add(params, i.fn!, i.id!);
    if (i.op === "OpReturnValue") add(returns, i.fn!, i);
    if (i.op === "OpStore") add(stores, i.args[0]!, i);
  }
  for (const i of body)
    if (i.op === "OpFunctionCall") {
      const formals = params.get(i.args[1]!);
      for (const [n, arg] of i.args.slice(2).entries()) {
        const formal = formals?.[n],
          def = defs.get(arg);
        if (formal && def) add(incoming, formal, def);
      }
    }
  const seen = new Set<Instruction>();
  const todo: Instruction[] = [];
  let truncated = false;
  const queue = (i?: Instruction) => {
    if (!i || seen.has(i) || /^Op(?:Type|Function$|Label$)/.test(i.op)) return;
    if (seen.size >= 256) {
      truncated = true;
      return;
    }
    seen.add(i);
    todo.push(i);
  };
  for (const item of roots) queue(item);
  for (const i of todo) {
    for (const arg of i.args) if (ref(arg)) queue(defs.get(arg));
    if (i.op === "OpFunctionCall")
      for (const value of returns.get(i.args[1]!) ?? []) queue(value);
    if (i.op === "OpFunctionParameter")
      for (const value of incoming.get(i.id!) ?? []) queue(value);
    if (i.op === "OpLoad" || i.op === "OpVariable")
      for (const store of stores.get(i.op === "OpLoad" ? i.args[1]! : i.id!) ??
        [])
        queue(store);
  }
  return { truncated, instructions: todo.map(describe) };
}

function analyze(listing: Listing, options: Selection, sha256?: string) {
  const { instructions, files, names, decorations, defs } = listing;
  const entries = instructions
    .filter((i) => i.op === "OpEntryPoint")
    .map((i) => ({
      name: text(i.args[2]!),
      stage: i.args[0]!,
      fn: i.args[1]!,
    }));
  const selected = entries.filter(
    (e) =>
      (!options.entry || e.name === options.entry) &&
      (!options.stage || e.stage === options.stage),
  );
  ensure(
    selected.length === 1,
    "Select exactly one SPIR-V entry and stage: " +
      JSON.stringify(entries.slice(0, 16)),
  );
  const entry = selected[0]!;
  const reachable = new Set([entry.fn]);
  const calls = new Map<string, Set<string>>();
  for (const i of instructions)
    if (i.fn && i.op === "OpFunctionCall") {
      const list = calls.get(i.fn) ?? new Set<string>();
      list.add(i.args[1]!);
      calls.set(i.fn, list);
    }
  for (const fn of reachable) {
    ensure(defs.get(fn)?.op === "OpFunction", "Missing entry or callee");
    for (const callee of calls.get(fn) ?? []) reachable.add(callee);
  }
  const body = instructions.filter((i) => i.fn && reachable.has(i.fn));
  const code = body.filter(executable);
  const used = new Set<string>();
  const counts: Record<string, number> = {};
  for (const i of code) {
    counts[i.op] = (counts[i.op] ?? 0) + 1;
    for (const arg of i.args) if (ref(arg)) used.add(arg);
  }
  const descriptors = instructions
    .filter(
      (i) =>
        i.op === "OpVariable" &&
        !i.fn &&
        (["Uniform", "UniformConstant", "StorageBuffer"].includes(i.args[1]!) ||
          decorations.get(i.id!)?.has("Binding")),
    )
    .map((i) => {
      const attrs = decorations.get(i.id!);
      const binding = attrs?.get("Binding"),
        set = attrs?.get("DescriptorSet");
      return {
        id: i.id!,
        name: names.get(i.id!),
        binding: binding === undefined ? null : Number(binding),
        set: set === undefined ? null : Number(set),
        type: bindingType(i, listing),
        referenced: used.has(i.id!),
      };
    });
  const groups = new Map<string, string[]>();
  const missing: string[] = [];
  for (const d of descriptors)
    if (d.referenced) {
      if (d.binding === null || d.set === null) {
        missing.push(d.id);
        continue;
      }
      const key = d.set + ":" + d.binding;
      const ids = groups.get(key) ?? [];
      ids.push(d.id);
      groups.set(key, ids);
    }
  const collisions = [...groups]
    .filter(([, ids]) => ids.length > 1)
    .map(([slot, ids]) => ({ slot, ids }));
  const selectors = [options.line, options.offset, options.result].filter(
    (x) => x !== undefined,
  );
  ensure(
    selectors.length <= 1 && (!options.file || options.line !== undefined),
    "Choose one of --line [--file], --offset or --result",
  );
  const roots =
    selectors.length === 0
      ? []
      : code.filter((i) => {
          if (options.offset !== undefined) return options.offset === i.offset;
          if (options.result !== undefined) return options.result === i.id;
          return (
            i.loc?.line === options.line &&
            (!options.file ||
              options.file === i.loc?.file ||
              options.file === i.loc?.sourceId)
          );
        });
  ensure(
    !selectors.length || roots.length,
    "No matching instruction in selected entry",
  );
  ensure(
    new Set(roots.map((r) => r.loc?.sourceId)).size <= 1,
    "Ambiguous source line. Pass --file %ID",
  );
  const offsets = new Set(code.map((i) => i.offset));
  let trace;
  if (options.trace !== undefined) {
    const data = traceSchema.parse(options.trace);
    ensure(
      data.sha256 === sha256 &&
        data.stage === entry.stage &&
        data.entry === entry.name,
      "Trace belongs to another module or entry",
    );
    ensure(
      data.samples.every((s) => offsets.has(s.offset)),
      "Trace points outside selected instructions",
    );
    const requested = new Set(roots.map((r) => r.offset));
    trace = data.samples.filter(
      (s) => !requested.size || requested.has(s.offset),
    );
  }
  return {
    sha256,
    entry,
    entries,
    functions: [...reachable].map((id) => ({ id, name: names.get(id) })),
    files: [...files].map(([id, file]) => ({ id, file })),
    descriptors,
    collisions,
    missing,
    layout:
      options.layout === undefined
        ? undefined
        : contract(options.layout, entry, descriptors),
    statistics: {
      instructions: code.length,
      withLine: code.filter((i) => i.loc).length,
      counts,
    },
    ...(selectors.length
      ? {
          hits: roots.slice(0, 128).map(describe),
          matches: roots.length,
          dependencySlice: slice(roots, body, defs),
        }
      : {}),
    trace,
    method: "static SPIR-V; external trace values are unverified observations",
  };
}

// Test and tooling entry for canonical disassembly. This does not validate a binary.
export function inspectListing(assembly: string, options: Selection = {}) {
  return { ...analyze(decode(assembly), options), validated: false };
}

export function inspectModule(path: string, options: Selection = {}) {
  const bytes = fileBytes(path, 8 * 1024 * 1024);
  ensure(
    bytes.length >= 20 &&
      bytes.length % 4 === 0 &&
      bytes.readUInt32LE() === 0x07230203,
    "Expected a little-endian SPIR-V module",
  );
  const offsets: number[] = [];
  for (let pc = 20; pc < bytes.length; ) {
    const size = bytes.readUInt16LE(pc + 2) * 4;
    ensure(
      size > 0 && pc + size <= bytes.length && offsets.length < 250000,
      "Invalid instruction length or instruction limit",
    );
    offsets.push(pc);
    pc += size;
  }
  command("spirv-val", ["-"], bytes);
  const listing = command(
    "spirv-dis",
    ["--raw-id", "--no-header", "--no-color", "--no-indent", "--offsets", "-"],
    bytes,
  );
  return {
    ...analyze(decode(listing, offsets), options, hash(bytes)),
    validated: true,
    tools: {
      validator: command("spirv-val", ["--version"]).split(/\r?\n/)[0],
      disassembler: command("spirv-dis", ["--version"]).split(/\r?\n/)[0],
    },
  };
}
