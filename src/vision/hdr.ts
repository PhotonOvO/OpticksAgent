import { inflateSync } from "node:zlib";
import { hash, ensure } from "../domain.js";
import { decodeImage, imageLimit } from "../verification/image.js";

export type Picture = {
  samples: Float32Array;
  channels: number;
  encoding: string;
};
type Dimensions = { width: number; height: number };

function radiance(data: Buffer, { width, height }: Dimensions): Picture {
  const prefix = data.subarray(0, 8192).toString("latin1");
  const end = prefix.indexOf("\n\n");
  ensure(end >= 0, "Invalid RGBE header");
  const lines = prefix.slice(0, end).split("\n");
  ensure(
    ["#?RADIANCE", "#?RGBE"].includes(lines.shift()!) &&
      lines.filter((line) => line === "FORMAT=32-bit_rle_rgbe").length === 1 &&
      lines.every(
        (line) =>
          line.startsWith("#") ||
          line === "FORMAT=32-bit_rle_rgbe" ||
          line === "EXPOSURE=1" ||
          line === "EXPOSURE=1.0",
      ),
    "Unsupported RGBE metadata",
  );
  const dimensions = "-Y " + height + " +X " + width + "\n";
  ensure(
    prefix.startsWith(dimensions, end + 2),
    "RGBE dimensions or orientation differ",
  );
  let offset = end + 2 + dimensions.length;
  const row = Buffer.alloc(4 * width);
  const samples = new Float32Array(3 * width * height);
  for (let y = 0; y < height; y++) {
    const marker =
      width >= 8 &&
      data[offset] === 2 &&
      data[offset + 1] === 2 &&
      data[offset + 2]! < 128;
    if (marker) {
      ensure(data.readUInt16BE(offset + 2) === width, "Invalid RGBE row width");
      offset += 4;
      for (let channel = 0; channel < 4; channel++) {
        let x = 0;
        while (x < width) {
          const code = data.readUInt8(offset++);
          const count = code > 128 ? code - 128 : code;
          ensure(count > 0 && x + count <= width, "Invalid RGBE run");
          const run = code > 128 ? data.readUInt8(offset++) : undefined;
          for (let i = 0; i < count; i++)
            row[x++ * 4 + channel] = run ?? data.readUInt8(offset++);
        }
      }
    } else {
      ensure(
        data.copy(row, 0, offset, offset + row.length) === row.length,
        "Incomplete RGBE row",
      );
      offset += row.length;
    }
    for (let x = 0; x < width; x++) {
      const base = x * 4;
      ensure(
        marker ||
          !(row[base] === 1 && row[base + 1] === 1 && row[base + 2] === 1),
        "Legacy RGBE runs unsupported",
      );
      const e = row[base + 3]!;
      const scale = e === 0 ? 0 : 2 ** (e - 136);
      for (let c = 0; c < 3; c++)
        samples[(y * width + x) * 3 + c] = (row[base + c]! + 0.5) * scale;
    }
  }
  ensure(offset === data.length, "Trailing RGBE bytes");
  return { channels: 3, samples, encoding: "rgbe" };
}

function uncompress(bytes: Buffer, expected: number) {
  const decoded = inflateSync(bytes, {
    maxOutputLength: expected,
    info: true,
  }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
  const temp = decoded.buffer;
  ensure(
    temp.length === expected && decoded.engine.bytesWritten === bytes.length,
    "Invalid EXR ZIP length",
  );
  // Restore delta prediction, then put the even and odd byte planes back together.
  for (let i = 1; i < temp.length; i++) temp[i] = temp[i - 1]! + temp[i]! - 128;
  const raw = Buffer.alloc(expected);
  for (let i = 0; i < expected; i += 2) {
    raw[i] = temp[i / 2]!;
    raw[i + 1] = temp[(expected + i) / 2]!;
  }
  return raw;
}

function half(value: number) {
  const sign = value & 0x8000 ? -1 : 1;
  const mantissa = value & 1023;
  const exponent = (value >>> 10) & 31;
  if (exponent === 31) return mantissa ? NaN : sign * Infinity;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  return sign * (1024 + mantissa) * 2 ** (exponent - 25);
}

function exr(data: Buffer, { width, height }: Dimensions): Picture {
  ensure(
    data.readUInt32LE(0) === 20000630 && data.readUInt32LE(4) === 2,
    "Unsupported EXR magic/version/flags",
  );
  let offset = 8;
  const attributes = new Map<string, { type: string; value: Buffer }>();
  function text() {
    const end = data.subarray(offset, offset + 32).indexOf(0);
    ensure(end > 0, "Invalid EXR identifier");
    const name = data.toString("latin1", offset, offset + end);
    offset += end + 1;
    return name;
  }
  while (data.readUInt8(offset) !== 0) {
    const key = text(),
      type = text(),
      size = data.readUInt32LE(offset);
    offset += 4;
    ensure(
      !attributes.has(key) &&
        attributes.size < 256 &&
        offset + size <= Math.min(65536, data.length),
      "Invalid EXR attributes",
    );
    attributes.set(key, { type, value: data.subarray(offset, offset + size) });
    offset += size;
  }
  offset++;
  const get = (name: string, type: string, size?: number) => {
    const attr = attributes.get(name);
    ensure(
      attr?.type === type && (size === undefined || attr.value.length === size),
      "Invalid EXR " + name,
    );
    return attr.value;
  };
  const compression = get("compression", "compression", 1)[0]!;
  ensure(
    [0, 2, 3].includes(compression) &&
      get("lineOrder", "lineOrder", 1)[0] === 0,
    "Unsupported EXR compression or line order",
  );
  for (const window of ["displayWindow", "dataWindow"]) {
    const b = get(window, "box2i", 16);
    ensure(
      b.readInt32LE() === 0 &&
        b.readInt32LE(4) === 0 &&
        b.readInt32LE(8) === width - 1 &&
        b.readInt32LE(12) === height - 1,
      "EXR windows differ",
    );
  }
  const color = [
    "pixelAspectRatio",
    "screenWindowCenter",
    "screenWindowWidth",
    "chromaticities",
    "whiteLuminance",
    "adoptedNeutral",
  ].map((key, i) => {
    if (i >= 3 && !attributes.has(key)) return null;
    const bytes = get(
      key,
      ["float", "v2f", "float", "chromaticities", "float", "v2f"][i]!,
      [4, 8, 4, 32, 4, 8][i],
    );
    for (let j = 0; j < bytes.length; j += 4)
      ensure(Number.isFinite(bytes.readFloatLE(j)), "Nonfinite EXR metadata");
    return bytes.toString("hex");
  });
  const list = get("channels", "chlist");
  const order = [];
  let stride = 0;
  ensure(
    [55, 73].includes(list.length) && list.at(-1) === 0,
    "EXR requires RGB or RGBA channels",
  );
  for (let p = 0; p < list.length - 1; p += 18) {
    const slot = "RGBA".indexOf(String.fromCharCode(list[p]!));
    const kind = list.readUInt32LE(p + 2);
    ensure(
      slot >= 0 &&
        list[p + 1] === 0 &&
        [1, 2].includes(kind) &&
        list.readUInt32LE(p + 6) <= 1 &&
        list.readUInt32LE(p + 10) === 1 &&
        list.readUInt32LE(p + 14) === 1,
      "Unsupported EXR channel",
    );
    order.push({ slot, kind });
    stride += kind * 2;
  }
  ensure(
    order.map((c) => "RGBA"[c.slot]).join("") ===
      (order.length === 3 ? "BGR" : "ABGR"),
    "Invalid EXR channel order",
  );
  const lines = compression === 3 ? 16 : 1;
  const chunks = Math.ceil(height / lines);
  let pos = offset + chunks * 8;
  ensure(pos <= data.length, "Missing EXR offsets");
  const samples = new Float32Array(width * height * order.length);
  for (let i = 0; i < chunks; i++) {
    const y = i * lines;
    ensure(
      data.readBigUInt64LE(offset + i * 8) === BigInt(pos) &&
        data.readInt32LE(pos) === y,
      "Invalid EXR scanline order",
    );
    const size = data.readUInt32LE(pos + 4);
    const rows = Math.min(lines, height - y);
    const expected = rows * stride * width;
    pos += 8;
    ensure(
      size > 0 &&
        size <= expected &&
        pos + size <= data.length &&
        (compression !== 0 || size === expected),
      "Invalid EXR chunk length",
    );
    const chunk = data.subarray(pos, pos + size);
    pos += size;
    const raw = size === expected ? chunk : uncompress(chunk, expected);
    let cursor = 0;
    for (let row = y; row < y + rows; row++) {
      for (const { kind, slot } of order) {
        for (let x = 0; x < width; x++) {
          samples[(row * width + x) * order.length + slot] =
            kind === 1
              ? half(raw.readUInt16LE(cursor))
              : raw.readFloatLE(cursor);
          cursor += kind * 2;
        }
      }
    }
  }
  ensure(pos === data.length, "Trailing EXR bytes");
  return {
    channels: order.length,
    samples,
    encoding: "exr:" + hash(JSON.stringify({ color, order })),
  };
}

export function decodePicture(
  data: Buffer,
  file: string,
  size: Dimensions,
): Picture {
  const { width, height } = size;
  ensure(
    [width, height].every(
      (n) => Number.isSafeInteger(n) && n > 0 && n <= 16384,
    ) &&
      width * height <= 8388608 &&
      data.length > 0 &&
      data.length <= imageLimit,
    "Invalid picture size",
  );
  if (/\.hdr$/i.test(file)) return radiance(data, size);
  if (/\.exr$/i.test(file)) return exr(data, size);
  const pixels = decodeImage(data, size);
  ensure(
    pixels.encoding === "P6" ? /\.ppm$/i.test(file) : /\.png$/i.test(file),
    "Mislabeled image",
  );
  return {
    samples: Float32Array.from(pixels.bytes, (n) => n / 255),
    channels: pixels.channels,
    encoding: pixels.encoding,
  };
}
