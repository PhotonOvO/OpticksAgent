import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { deflateSync, crc32 } from "node:zlib";
import { analyzeSequences } from "../dist/vision/analysis.js";
import { decodePicture } from "../dist/vision/hdr.js";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const bytes = (...parts) =>
  Buffer.concat(parts.map((part) => Buffer.from(part)));
const ppm = (red = 0, green = 0) =>
  bytes("P6\n2 1\n255\n", [red, 0, 0, 0, green, 0]);

function setup(
  t,
  framesA,
  framesB,
  format = "ppm",
  size = { width: 2, height: 1 },
) {
  const dir = mkdtempSync(join(tmpdir(), "oa-vision-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function source(key, frames) {
    const entries = frames.map((data, n) => {
      const image = "PRIVATE" + key + n + "." + format;
      writeFileSync(join(dir, image), data);
      return { index: 100 + n, image, sha256: sha(data) };
    });
    const doc = {
      revision: key.repeat(40),
      environment: {
        device: "fixture",
        backend: "fake",
        driver: "test",
        scene: "square",
        camera: "pan",
        quality: "test",
        colorSpace: "fixture",
        ...size,
      },
      frames: entries,
    };
    const path = join(dir, key + ".json");
    writeFileSync(path, JSON.stringify(doc));
    return { path, doc };
  }
  const a = source("a", framesA),
    b = source("b", framesB);
  const compare = (opts) => analyzeSequences(a.path, b.path, opts);
  const run = (...extra) =>
    spawnSync(
      process.execPath,
      [
        "dist/vision/cli.js",
        "--baseline",
        a.path,
        "--candidate",
        b.path,
        ...extra,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
  return { a, b, dir, compare, run };
}

test("spatial bias persists but matching motion cancels in temporal error", (t) => {
  const { compare } = setup(
    t,
    [ppm(), ppm(255), ppm()],
    [ppm(0, 255), ppm(255, 255), ppm(0, 255)],
  );
  const report = compare();
  assert.equal(report.spatial.samples, 18);
  assert.equal(report.frames[0].hotspots[0].x, 1);
  assert.equal(report.frames[0].hotspots[0].width, 1);
  assert.ok(Math.abs(report.spatial.rmse - Math.sqrt(1 / 6)) < 1e-6);
  assert.equal(report.temporal.samples, 12);
  assert.equal(report.temporal.maxAbs, 0);
  assert.equal(report.frames[0].temporal, null);
  assert.deepEqual(report.spatial.worst, {
    frame: 100,
    x: 1,
    y: 0,
    channel: "G",
    delta: 1,
  });
  assert.equal(report.evidence, compare().evidence);
  assert.equal(report.diagnosticOnly, true);
  assert.ok(!("pass" in report));
});

test("CLI identifies the peak temporal residual and preserves the signed transition", (t) => {
  const { run, b } = setup(
    t,
    [ppm(0, 255), ppm(255, 0)],
    [ppm(0, 0), ppm(255, 255)],
  );
  const result = run("--expected-candidate", b.doc.revision);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.temporal.maxAbs, 2);
  assert.deepEqual(report.temporal.worst, {
    frame: 101,
    x: 1,
    y: 0,
    channel: "G",
    delta: 2,
  });
  assert.doesNotMatch(result.stdout, /PRIVATE/);
  assert.equal(run("--expected-candidate", "c".repeat(40)).status, 1);
});

test("file identity, provenance, conditions, index alignment and sequence limits fail closed", (t) => {
  const { dir, compare, a, b } = setup(t, [ppm(), ppm()], [ppm(), ppm()]);
  assert.throws(
    () => compare({ expectedBaseline: "b".repeat(40) }),
    /Unexpected baseline/,
  );
  for (const modify of [
    (doc) => (doc.revision = a.doc.revision),
    (doc) => (doc.frames[0].image = "../PRIVATEa0.ppm"),
    (doc) => (doc.frames[0].image = "C:sample.ppm"),
    (doc) => (doc.frames[0].sha256 = "0".repeat(64)),
    (doc) => (doc.environment.colorSpace = "other"),
    (doc) => (doc.environment.camera = "other"),
    (doc) => doc.frames.reverse(),
    (doc) => doc.frames[1].index++,
    (doc) => doc.frames.forEach((f) => f.index++),
    (doc) => (doc.frames[1].image = doc.frames[0].image),
    (doc) => doc.frames.pop(),
    (doc) => (doc.frames = Array(241).fill(doc.frames[0])),
    (doc) => (doc.environment.width = 16385),
    (doc) => Object.assign(doc.environment, { width: 8192, height: 8192 }),
    (doc) => (doc.approve = true),
  ]) {
    const doc = structuredClone(b.doc);
    modify(doc);
    writeFileSync(b.path, JSON.stringify(doc));
    assert.throws(() => compare());
  }
  writeFileSync(b.path, JSON.stringify(b.doc));
  writeFileSync(join(dir, a.doc.frames[0].image), ppm(255));
  assert.throws(() => compare(), /Image hash mismatch/);
});

const hdr = (width, row, metadata = "") =>
  bytes(
    "#?RADIANCE\n" +
      metadata +
      "FORMAT=32-bit_rle_rgbe\n\n-Y 1 +X " +
      width +
      "\n",
    row,
  );
test("RGBE raw and planar RLE retain values above one and reject malformed runs", (t) => {
  const image = hdr(2, [128, 32, 16, 130, 0, 0, 0, 0]);
  const cmp = setup(
    t,
    [image],
    [hdr(2, [192, 32, 16, 130, 0, 0, 0, 0])],
    "hdr",
  ).compare();
  assert.equal(cmp.frames[0].baseline.max, 128.5 / 64);
  assert.equal(cmp.frames[0].candidate.aboveOne, 1);
  assert.equal(cmp.spatial.maxAbs, 1);
  assert.equal(cmp.temporal, null);
  const rle = [2, 2, 0, 8, 136, 128, 136, 32, 136, 16, 136, 130];
  const decode = (buf) =>
    decodePicture(buf, "rgb.hdr", { width: 8, height: 1 });
  assert.equal(decode(hdr(8, rle)).samples[21], 128.5 / 64);
  for (const invalid of [
    rle.slice(0, -2),
    [...rle, 0],
    [2, 2, 0, 8, 137, 9],
    [2, 2, 0, 7, 0],
    [2, 2, 0, 8, 0],
  ])
    assert.throws(() => decode(hdr(8, invalid)));
  assert.throws(() => decode(hdr(8, rle, "EXPOSURE=2\n")));
});

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}
function float(n) {
  const b = Buffer.alloc(4);
  b.writeFloatLE(n);
  return b;
}
function attr(name, type, value) {
  return bytes(name + "\0" + type + "\0", u32(value.length), value);
}

// Tiny scanline fixtures built from explicit binary values. Include a partial last ZIP block.
function exr(red, { half = false, method = 0, width = 2, height = 1 } = {}) {
  const window = bytes(u32(0), u32(0), u32(width - 1), u32(height - 1));
  const channels = bytes(
    ...["B", "G", "R"].map((name) =>
      bytes(name + "\0", u32(half ? 1 : 2), u32(0), u32(1), u32(1)),
    ),
    [0],
  );
  const header = bytes(
    u32(20000630),
    u32(2),
    attr("channels", "chlist", channels),
    attr("compression", "compression", [method]),
    attr("dataWindow", "box2i", window),
    attr("displayWindow", "box2i", window),
    attr("lineOrder", "lineOrder", [0]),
    attr("pixelAspectRatio", "float", float(1)),
    attr("screenWindowCenter", "v2f", Buffer.alloc(8)),
    attr("screenWindowWidth", "float", float(1)),
    [0],
  );
  const step = method === 3 ? 16 : 1;
  const offsets = [],
    chunks = [];
  let pos = header.length + Math.ceil(height / step) * 8;
  for (let y = 0; y < height; y += step) {
    const lines = Math.min(step, height - y);
    const n = half ? 2 : 4;
    const raw = Buffer.alloc(lines * width * 3 * n);
    for (let l = 0; l < lines; l++) {
      const index = ((l * 3 + 2) * width + 1) * n;
      if (half) raw.writeUInt16LE(red, index);
      else raw.writeFloatLE(red + y + l, index);
    }
    let data = raw;
    if (method) {
      const shuffled = Buffer.concat([
        raw.filter((_, i) => !(i % 2)),
        raw.filter((_, i) => i % 2),
      ]);
      const zip = deflateSync(
        shuffled.map((v, i) => (i === 0 ? v : v - shuffled[i - 1] + 128)),
      );
      if (zip.length < raw.length) data = zip;
    }
    const chunk = bytes(u32(y), u32(data.length), data);
    offsets.push(bytes(u32(pos), u32(0)));
    chunks.push(chunk);
    pos += chunk.length;
  }
  return bytes(header, ...offsets, ...chunks);
}
test("EXR channels, half floats, ZIP and ZIPS chunks retain scene-linear errors", (t) => {
  const half = (v) =>
    decodePicture(exr(v, { half: true }), "a.exr", { width: 2, height: 1 })
      .samples[3];
  assert.equal(half(0x3c00), 1);
  assert.equal(half(1), 2 ** -24);
  assert.equal(half(0xc000), -2);
  assert.ok(Number.isNaN(half(0x7c01)));
  for (const method of [0, 2, 3]) {
    const size = { width: 17, height: 19 };
    const image = exr(-3, { ...size, method });
    const result = decodePicture(image, "a.exr", size);
    assert.equal(result.samples[3], -3);
    assert.equal(result.samples[(18 * size.width + 1) * 3], 15);
    assert.equal(result.samples[5], 0);
    for (const bad of [
      image.subarray(0, -1),
      bytes(image, [0]),
      exr(0, { method: 4, ...size }),
      exr(0),
    ]) {
      assert.throws(() => decodePicture(bad, "a.exr", size));
    }
    const corrupt = Buffer.from(image);
    corrupt[4] = 3;
    assert.throws(() => decodePicture(corrupt, "a.exr", size));
  }
  const report = setup(t, [exr(-1)], [exr(100)], "exr").compare();
  assert.equal(report.spatial.maxAbs, 101);
  assert.equal(report.frames[0].baseline.negative, 1);
  assert.equal(report.frames[0].candidate.aboveOne, 1);
});

function png(red, metadata) {
  const chunk = (key, data) => {
    const label = bytes(key, data);
    const size = Buffer.alloc(4),
      checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(label));
    return bytes(size, label, checksum);
  };
  return bytes(
    [137, 80, 78, 71, 13, 10, 26, 10],
    chunk("IHDR", [0, 0, 0, 2, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
    chunk("gAMA", [0, 0, 0, metadata]),
    chunk("IDAT", deflateSync(Buffer.from([0, red, 0, 0, 0, 0, 0]))),
    chunk("IEND", []),
  );
}
test("PNG retains color metadata compatibility and bounds both dimensions and encodings", (t) => {
  const a = png(0, 5),
    b = png(128, 5);
  const result = setup(t, [a], [b], "png").compare();
  assert.ok(Math.abs(result.spatial.maxAbs - 128 / 255) < 1e-6);
  assert.throws(
    () => setup(t, [a], [png(128, 6)], "png").compare(),
    /encodings/,
  );
  assert.throws(() => setup(t, [a], [ppm()], "png").compare(), /Mislabeled/);
  assert.throws(
    () => decodePicture(a, "image.png", { width: 4096, height: 4096 }),
    /size/,
  );
  assert.throws(() => decodePicture(a, "image.png", { width: 1, height: 1 }));
  const bad = Buffer.from(a);
  bad[22] ^= 1;
  assert.throws(() => decodePicture(bad, "image.png", { width: 2, height: 1 }));
});

test("NaN and Infinity identify frame, channel and pixel without smearing into subsequent comparisons", (t) => {
  const f = setup(
    t,
    [exr(1), exr(1), exr(1)],
    [exr(NaN), exr(-Infinity), exr(2)],
    "exr",
  );
  const output = f.run();
  assert.equal(output.status, 2, output.stderr);
  const report = JSON.parse(output.stdout);
  assert.equal(report.invalidSamples, 2);
  assert.deepEqual(report.frames[0].candidate.firstInvalid, {
    frame: 100,
    x: 1,
    y: 0,
    channel: "R",
    value: "NaN",
  });
  assert.equal(report.frames[1].candidate.firstInvalid.value, "-Infinity");
  assert.equal(report.temporal.samples, 10);
  assert.equal(report.spatial.maxAbs, 1);
});

test("vision bridge binds exact approval to pixels, question and code and rejects a model verdict", (t) => {
  const f = setup(t, [ppm(255)], [ppm(0, 255)]);
  const bridge = join(f.dir, "bridge.mjs"),
    marker = join(f.dir, "called");
  const options = { bridge, frame: 100, question: "Which channel differs?" };
  writeFileSync(
    bridge,
    `
    import {readFileSync,writeFileSync} from "node:fs";
    const input=readFileSync(0,"utf8");
    writeFileSync("called",input);
    const request=JSON.parse(input);
    if(process.env.SENSITIVE||input.includes("PRIVATE")||!request.images.candidate.base64)process.exit(9);
    console.log(JSON.stringify({summary:"Pixel offset",observations:[{x:1,y:0,note:"Review G"}],
      usage:{requestedModel:"local-test",servedModel:"local-test",routing:["offline"]}}));
  `,
  );
  const proposal = f.compare(options);
  assert.equal(proposal.review.status, "REQUIRES_APPROVAL");
  assert.ok(!existsSync(marker));
  const approve = proposal.review.approval;
  assert.throws(
    () => f.compare({ ...options, approve, question: "Different" }),
    /approval mismatch/,
  );
  assert.throws(() => f.compare({ ...options, approve, frame: 101 }));
  assert.throws(() => f.compare({ approve }));
  assert.ok(!existsSync(marker));
  const secret = process.env.SENSITIVE;
  let reviewed;
  try {
    process.env.SENSITIVE = "should not escape";
    reviewed = f.compare({ ...options, approve });
  } finally {
    if (secret === undefined) delete process.env.SENSITIVE;
    else process.env.SENSITIVE = secret;
  }
  assert.equal(reviewed.review.status, "DIAGNOSTIC_ONLY");
  assert.equal(reviewed.evidence, proposal.evidence);
  const request = JSON.parse(readFileSync(marker, "utf8"));
  const png = Buffer.from(request.images.candidate.base64, "base64");
  assert.equal(sha(png), request.images.candidate.sha256);
  const decoded = decodePicture(png, "preview.png", { width: 2, height: 1 });
  assert.equal(decoded.samples[4], 1);
  assert.doesNotMatch(JSON.stringify(reviewed), /base64|PRIVATE/);
  writeFileSync(join(f.dir, f.b.doc.frames[0].image), ppm(255));
  f.b.doc.frames[0].sha256 = sha(ppm(255));
  writeFileSync(f.b.path, JSON.stringify(f.b.doc));
  assert.throws(() => f.compare({ ...options, approve }), /approval mismatch/);
  const next = f.compare(options).review.approval;
  writeFileSync(bridge, "console.log(JSON.stringify({pass:true}))");
  assert.throws(
    () => f.compare({ ...options, approve: next }),
    /approval mismatch/,
  );
  assert.throws(
    () =>
      f.compare({ ...options, approve: f.compare(options).review.approval }),
    /Invalid vision reply/,
  );
});
