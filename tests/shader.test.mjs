import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectListing, inspectModule } from "../dist/shader/inspect.js";

const lines = [
  'OpEntryPoint GLCompute %1 "main"',
  'OpEntryPoint Fragment %2 "main"',
  '%3 = OpString "/not/public/filter.comp"',
  'OpSource GLSL 450 %3 "line1\nOpEntryPoint Vertex %30 fake ; 0x000000ff\nline2"',
  'OpName %7 "Source"',
  'OpName %8 "Dst"',
  "OpDecorate %7 DescriptorSet 1",
  "OpDecorate %7 Binding 3",
  "%55 = OpDecorationGroup",
  "OpDecorate %55 DescriptorSet 1",
  "OpDecorate %55 Binding 3",
  "OpGroupDecorate %55 %8",
  "%4 = OpTypeSampler",
  "%5 = OpTypePointer UniformConstant %4",
  "%7 = OpVariable %5 UniformConstant",
  "%8 = OpVariable %5 UniformConstant",
  "%9 = OpVariable %5 UniformConstant",
  "%1 = OpFunction %11 None %12",
  "%13 = OpLabel",
  "OpLine %3 40 2",
  "%14 = OpLoad %4 %7",
  "%15 = OpLoad %4 %8",
  "OpNoLine",
  "OpReturn",
  "OpFunctionEnd",
  "%2 = OpFunction %11 None %12",
  "%16 = OpLabel",
  "%17 = OpLoad %4 %9",
  "OpReturn",
  "OpFunctionEnd",
];
const assembly = lines
  .map((text, i) => text + " ; 0x" + (20 + 4 * i).toString(16))
  .join("\n");
const stage = "GLCompute";

test("owner-supplied CPU descriptor layout reports wrong slots, class and shared descriptor declarations", () => {
  const layout = {
    stage,
    entry: "main",
    bindings: [{ set: 1, binding: 3, type: "sampler", name: "Source" }],
  };
  const info = inspectListing(assembly, { stage, layout });
  assert.deepEqual(
    info.layout.issues.map((i) => i.issue),
    ["multiple shader variables", "incompatible descriptor"],
  );
  const empty = inspectListing(assembly, {
    stage,
    layout: { ...layout, bindings: [] },
  });
  assert.ok(empty.layout.issues.some((i) => i.issue === "no CPU binding"));
  assert.throws(
    () =>
      inspectListing(assembly, {
        stage,
        layout: { ...layout, stage: "Vertex" },
      }),
    /another stage/,
  );
  assert.throws(
    () =>
      inspectListing(assembly, {
        stage,
        layout: {
          ...layout,
          bindings: [...layout.bindings, ...layout.bindings],
        },
      }),
    /Duplicate layout/,
  );
});

test("raw disassembly resolves descriptor groups per entry and ignores multiline source instructions", () => {
  assert.throws(() => inspectListing(assembly), /exactly one/);
  const info = inspectListing(assembly, { stage, line: 40 });
  assert.equal(info.validated, false);
  assert.equal(info.entries.length, 2);
  assert.equal(info.statistics.counts.OpLoad, 2);
  assert.equal(info.statistics.withLine, 2);
  assert.equal(info.matches, 2);
  assert.equal(info.hits[0].loc.column, 2);
  assert.equal(info.hits[0].loc.file, "filter.comp");
  assert.deepEqual(info.collisions, [{ slot: "1:3", ids: ["%7", "%8"] }]);
  assert.equal(info.descriptors[0].type, "sampler");
  assert.deepEqual(info.missing, []);
  assert.deepEqual(inspectListing(assembly, { stage: "Fragment" }).missing, [
    "%9",
  ]);
  assert.doesNotMatch(JSON.stringify(info), /fake|not\/public/);
});

test("static breakpoints and dependency slices are instruction and entry specific", () => {
  const r = inspectListing(assembly, { stage, result: "%14" });
  assert.equal(r.hits.length, 1);
  assert.deepEqual(
    r.dependencySlice.instructions.map((i) => i.result),
    ["%14", "%7"],
  );
  assert.deepEqual(
    inspectListing(assembly, { stage, offset: r.hits[0].offset }),
    r,
  );
  for (const select of [
    { stage, line: 2 },
    { stage, result: "%17" },
    { stage, file: "filter.comp" },
    { stage, offset: 99, line: 1 },
  ]) {
    assert.throws(() => inspectListing(assembly, select));
  }
  assert.throws(
    () => inspectListing(assembly.replace("0x14", "0x01"), { stage }),
    /offset/,
  );
  assert.throws(() => inspectListing(assembly + '"', { stage }), /literal/);
  assert.throws(
    () =>
      inspectListing(assembly, {
        stage,
        trace: {
          sha256: "a".repeat(64),
          entry: "main",
          stage,
          samples: [{ offset: 100, invocation: "0", value: "1" }],
        },
      }),
    /another module/,
  );
});

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "shader-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("binary header checks and missing tool diagnostics work without a GPU or an SDK", (t) => {
  const dir = scratch(t),
    file = join(dir, "input.spv");
  writeFileSync(file, "garbage");
  assert.throws(() => inspectModule(file), /little-endian/);
  const bytes = Buffer.alloc(24);
  bytes.writeUInt32LE(0x07230203);
  writeFileSync(file, bytes);
  assert.throws(() => inspectModule(file), /instruction length/);
  writeFileSync(file, bytes.subarray(0, 20));
  const result = spawnSync(
    process.execPath,
    ["dist/shader/cli.js", "--module", file],
    {
      encoding: "utf8",
      timeout: 10000,
      env: { PATH: dir, SystemRoot: process.env.SystemRoot ?? "" },
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing Vulkan SDK tool on PATH: spirv-val/);
});

const available = (name) =>
  spawnSync(name, ["--version"], { timeout: 3000, windowsHide: true })
    .status === 0;
const compiler = available("glslc")
  ? "glslc"
  : available("glslangValidator")
    ? "glslangValidator"
    : null;
const validate = compiler && available("spirv-val") && available("spirv-dis");
test(
  "SDK distinguishes samplerBuffer from a combined image sampler",
  {
    skip: validate
      ? false
      : "Vulkan SDK compiler, validator and disassembler required",
  },
  (t) => {
    const dir = scratch(t),
      src = join(dir, "buffer.comp"),
      out = join(dir, "buffer.spv");
    writeFileSync(
      src,
      [
        "#version 450",
        "layout(local_size_x=1) in;",
        "layout(set=0,binding=0) uniform samplerBuffer pixels;",
        "layout(set=0,binding=1) uniform sampler2D image2d;",
        "layout(set=0,binding=2) buffer Dst {float x;} dst;",
        "void main() {dst.x = texelFetch(pixels,0).x + texelFetch(image2d,ivec2(0),0).x;}",
      ].join("\n"),
    );
    const flags = compiler === "glslc" ? [] : ["-V"];
    const run = spawnSync(compiler, [...flags, src, "-o", out], {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
    });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    const layout = {
      stage,
      entry: "main",
      bindings: [
        { set: 0, binding: 0, type: "sampled-texel-buffer" },
        { set: 0, binding: 1, type: "combined-image-sampler" },
        { set: 0, binding: 2, type: "storage-buffer" },
      ],
    };
    assert.deepEqual(inspectModule(out, { layout }).layout.issues, []);
    layout.bindings[0].type = "combined-image-sampler";
    assert.deepEqual(
      inspectModule(out, { layout }).layout.issues.map((i) => i.issue),
      ["incompatible descriptor"],
    );
  },
);
test(
  "SDK compiles actual GLSL and follows a write to its binding and helper through OpLine",
  {
    skip: validate
      ? false
      : "Vulkan SDK compiler, validator and disassembler required",
  },
  (t) => {
    const dir = scratch(t);
    const src = join(dir, "compute.comp"),
      out = join(dir, "compute.spv");
    function build(slot) {
      writeFileSync(
        src,
        [
          "#version 450",
          "layout(local_size_x=8) in;",
          "layout(set=0,binding=2) readonly buffer Samples {float sampleX[];} src;",
          "layout(set=0,binding=" +
            slot +
            ") writeonly buffer Output {float color[];} dst;",
          "float calc(float x){ return x*2.0; }",
          "void main(){",
          " uint i=gl_GlobalInvocationID.x;",
          " dst.color[i] = calc(src.sampleX[i]);",
          "}",
        ].join("\n"),
      );
      const flags = compiler === "glslc" ? ["-g", "-O0"] : ["-V", "-g", "-Od"];
      const run = spawnSync(compiler, [...flags, src, "-o", out], {
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
      });
      assert.equal(run.status, 0, run.stderr + run.stdout);
    }
    build(3);
    const result = inspectModule(out, { stage, line: 8, file: "compute.comp" });
    const layout = {
      stage,
      entry: "main",
      bindings: [
        { set: 0, binding: 2, type: "storage-buffer", name: "src" },
        { set: 0, binding: 3, type: "storage-buffer", name: "dst" },
      ],
    };
    assert.deepEqual(inspectModule(out, { layout }).layout, {
      issues: [],
      unreferenced: [],
    });
    assert.equal(result.validated, true);
    assert.equal(result.entry.name, "main");
    assert.equal(result.functions.length, 2);
    assert.deepEqual(result.descriptors.map((d) => d.binding).sort(), [2, 3]);
    assert.ok(
      result.descriptors.every(
        (d) => d.type === "storage-buffer" && d.referenced,
      ),
    );
    assert.deepEqual(result.collisions, []);
    const offset = result.hits.filter((i) => i.op === "OpStore").at(-1).offset;
    const samples = [{ offset, invocation: "global:7,0,0", value: "0.25" }];
    const trace = { sha256: result.sha256, stage, entry: "main", samples };
    const detail = inspectModule(out, { offset, trace });
    const slice = detail.dependencySlice.instructions;
    assert.ok(slice.some((i) => i.op === "OpFMul" && i.loc.line === 5));
    for (const d of detail.descriptors)
      assert.ok(slice.some((i) => i.result === d.id));
    assert.deepEqual(detail.trace, samples);
    assert.throws(
      () =>
        inspectModule(out, {
          trace: { ...trace, samples: [{ ...samples[0], offset: 1 }] },
        }),
      /outside selected/,
    );
    const cli = spawnSync(
      process.execPath,
      [
        "dist/shader/cli.js",
        "--module",
        out,
        "--offset",
        "0x" + offset.toString(16),
      ],
      { encoding: "utf8", timeout: 10000 },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).hits[0].op, "OpStore");
    build(2);
    assert.equal(inspectModule(out).collisions[0].slot, "0:2");
    assert.throws(() => inspectModule(out, { trace }), /another module/);
    const bad = readFileSync(out);
    bad.writeUInt32LE(0, 12);
    writeFileSync(out, bad);
    assert.throws(() => inspectModule(out), /spirv-val failed/);
  },
);
