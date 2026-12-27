import { spawnSync } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { z } from "zod";
import { digest, ensure, hash } from "../domain.js";
import type { Picture } from "./hdr.js";

export type Bridge = {
  bridge: string;
  question: string;
  frame: number;
  approve?: string;
};
export type Dimensions = { width: number; height: number };

function chunk(tag: string, payload: Buffer) {
  const data = Buffer.alloc(12 + payload.length);
  data.writeUInt32BE(payload.length);
  data.write(tag, 4, 4, "ascii");
  payload.copy(data, 8);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}

// Decode first and re-encode only preview pixels. Capture metadata, frame
// names, EXR attributes and original image bytes never enter the request.
export function preview(
  { samples, channels, encoding }: Picture,
  size: Dimensions,
) {
  const scale = Math.max(1, Math.max(size.width, size.height) / 768);
  const width = Math.max(1, Math.round(size.width / scale));
  const height = Math.max(1, Math.round(size.height / scale));
  const linear = encoding === "rgbe" || encoding.startsWith("exr:");
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) {
    const iy = Math.floor(((y + 0.5) * size.height) / height);
    for (let x = 0; x < width; x++) {
      const ix = Math.floor(((x + 0.5) * size.width) / width);
      const pos = (iy * size.width + ix) * channels;
      const rgb = y * (width * 3 + 1) + 1 + x * 3;
      for (let c = 0; c < 3; c++) {
        const v = Math.max(0, samples[pos + c]!);
        if (!Number.isFinite(samples[pos + c]!)) {
          raw[rgb] = 255;
          raw[rgb + 1] = 0;
          raw[rgb + 2] = 255;
          break;
        }
        raw[rgb + c] = Math.round(
          255 * (linear ? (v / (1 + v)) ** (1 / 2.2) : v),
        );
      }
    }
  }
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return {
    width,
    height,
    mimeType: "image/png",
    sha256: hash(bytes),
    base64: bytes.toString("base64"),
  };
}

const text = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .regex(/^[^\x00-\x08\x0b-\x1f\x7f]+$/);
const replySchema = z.strictObject({
  observations: z
    .array(
      z.strictObject({
        x: z.int().nonnegative(),
        y: z.int().nonnegative(),
        note: text,
      }),
    )
    .max(32),
  summary: text,
  usage: z.strictObject({
    requestedModel: text.max(100),
    servedModel: text.max(100),
    routing: z.array(text).max(8),
  }),
});
export function consult(
  settings: Bridge,
  images: {
    baseline: ReturnType<typeof preview>;
    candidate: ReturnType<typeof preview>;
  },
  evidence: string,
) {
  const { question, frame, bridge, approve } = settings;
  ensure(
    question.trim() && question.length <= 2000,
    "Provide a concise question",
  );
  ensure(
    isAbsolute(bridge) && bridge.endsWith(".mjs") && lstatSync(bridge).isFile(),
    "Use an absolute trusted .mjs bridge",
  );
  const path = realpathSync(bridge);
  const script = lstatSync(path);
  ensure(
    script.isFile() && script.size > 0 && script.size <= 512 * 1024,
    "Invalid bridge size",
  );
  const bridgeSHA256 = hash(readFileSync(path));
  const request = { kind: "opticks.vision-review.v1", question, frame, images };
  const approval = digest({ path, bridgeSHA256, evidence, request });
  const details = {
    approval,
    bridgeSHA256,
    frame,
    previews: {
      baseline: images.baseline.sha256,
      candidate: images.candidate.sha256,
    },
    width: images.baseline.width,
    height: images.baseline.height,
  };
  if (approve === undefined)
    return { ...details, status: "REQUIRES_APPROVAL" as const };
  ensure(approve === approval, "Vision bridge approval mismatch");
  // The script and its dependencies must be owner-controlled. Restricting
  // inherited variables does not sandbox an explicitly launched program.
  const result = spawnSync(process.execPath, [path], {
    cwd: dirname(path),
    windowsHide: true,
    shell: false,
    env: { SystemRoot: process.env.SystemRoot },
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
    input: JSON.stringify(request),
  });
  ensure(!result.error && result.status === 0, "Vision bridge failed");
  ensure(hash(readFileSync(path)) === bridgeSHA256, "Vision bridge changed");
  try {
    const reply = replySchema.parse(JSON.parse(result.stdout));
    ensure(
      reply.observations.every(
        (p) => p.x < details.width && p.y < details.height,
      ),
      "Invalid preview coordinates",
    );
    return { ...details, status: "DIAGNOSTIC_ONLY" as const, reply };
  } catch {
    throw Error("Invalid vision reply");
  }
}
