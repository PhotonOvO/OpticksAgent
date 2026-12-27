import { crc32, inflateSync } from "node:zlib";
import { createHash } from "node:crypto";

type Size = { width: number; height: number };
export type Pixels = Size & {
  channels: number;
  encoding: string;
  bytes: Uint8Array;
};

export const imageLimit = 96 * 1024 * 1024;
const signature = Buffer.from("89504e470d0a1a0a", "hex");

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid or unsupported image");
}

// Binary Netpbm. After maxval, the first pixel may itself be whitespace.
function ppm(data: Buffer, size: Size): Pixels {
  const header = data.subarray(0, 4096).toString("latin1");
  const token = /(?:[ \t\r\n]|#[^\n]*\n)*([^\s#]+)/y;
  const read = () => token.exec(header)?.[1];
  check(
    read() === "P6" &&
      read() === String(size.width) &&
      read() === String(size.height) &&
      read() === "255",
  );
  const offset = token.lastIndex;
  check(/\s/.test(header.charAt(offset)));
  const bytes = data.subarray(offset + 1);
  check(bytes.length === size.width * size.height * 3);
  return {
    width: size.width,
    height: size.height,
    channels: 3,
    encoding: "P6",
    bytes,
  };
}

function paeth(a: number, b: number, c: number) {
  const pa = Math.abs(b - c),
    pb = Math.abs(a - c),
    pc = Math.abs(a + b - 2 * c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function png(data: Buffer, size: Size): Pixels {
  const { width, height } = size;
  const parts: Buffer[] = [];
  const color = createHash("sha256");
  let channels = 0,
    ended = false,
    pastData = false;
  for (let i = 8, chunks = 0; i < data.length; ++chunks) {
    check(chunks < 16384 && data.length - i >= 12 && !ended);
    const length = data.readUInt32BE(i);
    const end = i + 8 + length;
    check(end + 4 <= data.length);
    check(crc32(data.subarray(i + 4, end)) === data.readUInt32BE(end));
    const tag = data.toString("latin1", i + 4, i + 8);
    const chunk = data.subarray(i + 8, end);
    if (!channels) {
      check(tag === "IHDR" && length === 13);
      check(
        chunk.readUInt32BE(0) === width && chunk.readUInt32BE(4) === height,
      );
      check(chunk[8] === 8 && (chunk[9] === 2 || chunk[9] === 6));
      check(!chunk[10] && !chunk[11] && !chunk[12]);
      channels = chunk[9] === 2 ? 3 : 4;
    } else if (tag === "IDAT") {
      check(!pastData);
      parts.push(chunk);
    } else if (tag === "IEND") {
      check(length === 0 && parts.length);
      ended = true;
    } else {
      if (parts.length) pastData = true;
      // Require identical color metadata. Never silently ignore transparency,
      // animated frames or presentation transforms we cannot interpret.
      if (["gAMA", "sRGB", "cHRM", "iCCP", "sBIT", "cICP"].includes(tag)) {
        check(!pastData);
        color.update(data.subarray(i, end));
      } else {
        check(["pHYs", "tIME", "tEXt", "zTXt", "iTXt"].includes(tag));
      }
    }
    i = end + 4;
  }
  check(ended);
  const stride = width * channels;
  const expected = (stride + 1) * height;
  const packed = Buffer.concat(parts);
  // With info:true Node also exposes consumed input, including the zlib trailer.
  // The Node 24 type definitions don't discriminate this overload.
  const inflated = inflateSync(packed, {
    maxOutputLength: expected,
    info: true,
  }) as unknown as {
    buffer: Buffer;
    engine: { bytesWritten: number };
  };
  const raw = inflated.buffer;
  check(
    raw.length === expected && inflated.engine.bytesWritten === packed.length,
  );

  const bytes = Buffer.alloc(stride * height);
  let cursor = 0;
  for (let y = 0; y < height; ++y) {
    const filter = raw[cursor++]!;
    check(filter <= 4);
    for (let x = 0; x < stride; ++x) {
      const i = y * stride + x;
      const a = x >= channels ? bytes[i - channels]! : 0;
      const b = y ? bytes[i - stride]! : 0;
      const c = y && x >= channels ? bytes[i - stride - channels]! : 0;
      const predictor =
        filter === 0
          ? 0
          : filter === 1
            ? a
            : filter === 2
              ? b
              : filter === 3
                ? (a + b) >> 1
                : paeth(a, b, c);
      bytes[i] = raw[cursor++]! + predictor;
    }
  }
  return {
    width,
    height,
    bytes,
    channels,
    encoding: "png:" + color.digest("hex"),
  };
}

export function decodeImage(input: Uint8Array, size: Size): Pixels {
  check(size.width * size.height <= 16777216 && input.byteLength <= imageLimit);
  const data = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return data.subarray(0, 8).equals(signature)
    ? png(data, size)
    : ppm(data, size);
}

export function errors(
  a: Pixels,
  b: Pixels,
  region = { x: 0, y: 0, width: a.width, height: a.height },
) {
  if (
    a.encoding !== b.encoding ||
    a.channels !== b.channels ||
    a.width !== b.width ||
    a.height !== b.height
  )
    throw new Error("Incompatible image formats");
  const { x, y, width, height } = region;
  if (x + width > a.width || y + height > a.height)
    throw new Error("ROI outside frame");
  let peak = 0,
    peakIndex = 0,
    squared = 0;
  for (let row = y; row < y + height; ++row) {
    const first = (row * a.width + x) * a.channels;
    for (let i = first; i < first + width * a.channels; ++i) {
      const d = a.bytes[i]! - b.bytes[i]!;
      if (Math.abs(d) > peak) {
        peak = Math.abs(d);
        peakIndex = i;
      }
      squared += d * d;
    }
  }
  const pixel = Math.floor(peakIndex / a.channels);
  return {
    rmse: Math.sqrt(squared / (width * height * a.channels)) / 255,
    maxAbs: peak / 255,
    worst:
      peak === 0
        ? null
        : {
            x: pixel % a.width,
            y: Math.floor(pixel / a.width),
            channel: "RGBA"[peakIndex % a.channels]!,
            baseline: a.bytes[peakIndex]!,
            candidate: b.bytes[peakIndex]!,
          },
  };
}
