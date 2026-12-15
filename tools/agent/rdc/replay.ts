/** One Pi session owns one local replay. Only query() can construct model-selected argv. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { query } from "./operations.ts";

const run = promisify(execFile);
const MiB = 1024 * 1024;

export interface Contract {
  executable: string;
  session: string;
  capture: string;
  sha256?: string;
  out: string;
  max_queries: number;
}

async function fingerprint(file: string) {
  const stat = await fs.stat(file, { bigint: true });
  if (!stat.isFile() || !stat.size) throw new Error("Expected a non-empty capture file");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

function jsonEvidence(raw: string, params: Record<string, unknown>) {
  // Python json.dumps emits bare non-finite floats. Keep anomalous values
  // recognizable without rewriting quoted shader source or rounding large IDs.
  const normalized = raw.replace(/"(?:[^"\\]|\\.)*"|-?Infinity|NaN/g,
    token => token.startsWith('"') ? token : JSON.stringify(token));
  const value = JSON.parse(normalized);
  const emptyList = Array.isArray(value) && (params.op === "log" || params.op === "bindings");
  if (!value || typeof value !== "object" || (!emptyList && !Object.keys(value).length) ||
      value.error || value.ok === false || value.success === false) {
    throw new Error("rdc returned an empty or failed query");
  }
  if ((params.op === "pixel" || params.op === "pick-pixel") &&
      (value.eid !== params.eid || value.x !== params.x || value.y !== params.y ||
       value.target?.index !== (params.target ?? 0))) {
    throw new Error("Unexpected pixel coordinates, event or render target");
  }
  if (params.op === "debug-pixel" && value.eid !== params.eid) throw new Error("Unexpected shader debug event");
  return { normalized, nonfinite: raw !== normalized };
}

async function png(file: string) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 32 * MiB) throw new Error("Expected a PNG up to 32 MiB");
  const data = await fs.readFile(file);
  if (data.length < 45 || data.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
      data.toString("hex", data.length - 12) !== "0000000049454e44ae426082") {
    throw new Error("Invalid or truncated PNG");
  }
  return data;
}

export class Replay {
  private count = 0;
  private stamp = "";
  private captureHash = "";
  private identity = "";
  private active = false;
  private ready = false;
  private readonly marker: string;
  readonly config: Contract;

  constructor(config: Contract) {
    if (!/^opticks-agent-[0-9a-f]{32}$/.test(config.session) ||
        ![config.executable, config.capture, config.out].every(p => path.isAbsolute(p)) ||
        !/\.rdc$/i.test(config.capture) || /[\0\r\n]/.test(config.capture) ||
        !Number.isInteger(config.max_queries) || config.max_queries < 1 || config.max_queries > 40) {
      throw new Error("Invalid local replay contract");
    }
    this.config = config;
    this.marker = path.join(config.out, "session.active");
  }

  private async cli(args: string[], timeout: number, signal?: AbortSignal) {
    const c = this.config;
    const { stdout } = await run(c.executable, ["--session", c.session, ...args], {
      cwd: c.out, shell: false, windowsHide: true, timeout, signal, encoding: "utf8",
      maxBuffer: 8 * MiB, env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
    return stdout;
  }

  private async open(signal?: AbortSignal) {
    const c = this.config;
    this.stamp = await fingerprint(c.capture);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(c.capture, { signal })) hash.update(chunk);
    this.captureHash = hash.digest("hex");
    if ((c.sha256 && c.sha256 !== this.captureHash) || this.stamp !== await fingerprint(c.capture)) {
      throw new Error("Capture changed since plan");
    }
    await fs.mkdir(c.out, { mode: 0o700 });
    await fs.writeFile(this.marker, c.session, { flag: "wx" });
    this.active = true;
    // Let rdc finish its bounded startup retries even if Pi cancels during open.
    const opened = await this.cli(["open", "--timeout", "15", c.capture], 70_000);
    if (!opened.startsWith("opened: ") || opened.includes("no-replay mode")) {
      throw new Error("RenderDoc replay unavailable. Check rdc doctor.");
    }
    this.ready = true;
  }

  private async check(signal?: AbortSignal, seek?: string) {
    const status = await this.cli(["status"], 10_000, signal);
    const lines = status.split(/\r?\n/);
    const daemon = lines.find(s => /^daemon: 127\.0\.0\.1:\d+ pid=\d+$/.test(s));
    const opened = lines.find(s => s.startsWith("opened_at: "));
    const identity = JSON.stringify([daemon, opened]);
    if (!daemon || !opened || lines.some(s => s.startsWith("remote:")) ||
        !lines.includes("session: " + this.config.session) ||
        !lines.includes("capture: " + this.config.capture) ||
        (seek && !lines.includes("current_eid: " + seek)) ||
        (this.identity && this.identity !== identity) ||
        this.stamp !== await fingerprint(this.config.capture)) {
      throw new Error("Capture or replay session identity changed");
    }
    this.identity = identity;
  }

  async inspect(input: unknown, signal?: AbortSignal) {
    const c = this.config;
    if (this.count >= c.max_queries) throw new Error("RDC query budget exhausted");
    const id = "E" + String(++this.count).padStart(3, "0");
    const { op, args, image, seek, params } = query(input);
    if (!this.active) await this.open(signal);
    if (!this.ready) throw new Error("Replay did not open. Check rdc doctor.");
    await this.check(signal);
    const file = id + (image ? ".png" : ".json");
    const target = path.join(c.out, file);
    if (seek) {
      await this.cli(["goto", seek], 30_000, signal);
      await this.check(signal, seek);
    }
    if (image) args.push("-o", target);
    const raw = await this.cli(args, 60_000, signal);
    await this.check(signal, seek);
    const result = image ? undefined : jsonEvidence(raw, params);
    if (result) await fs.writeFile(target, result.normalized, { flag: "wx" });
    const data = result ? Buffer.from(result.normalized) : await png(target);
    const record = { id, op, params, file, sha256: createHash("sha256").update(data).digest("hex"),
      capture_sha256: this.captureHash, session: c.session, nonfinite: !!result?.nonfinite };
    await fs.appendFile(path.join(c.out, "evidence.jsonl"), JSON.stringify(record) + "\n");
    return { record, target, remaining: c.max_queries - this.count,
      preview: image ? "" : (result?.nonfinite ? "Non-finite floats stored as strings.\n" : "")
        + (raw.length <= 8000 ? raw : raw.slice(0, 8000) + "\n[partial preview]"),
      image: image ? data : undefined };
  }

  async close() {
    if (!this.active) return;
    try {
      await this.cli(["close"], 10_000);
    } catch (error) {
      const message = (error as { stderr?: string }).stderr?.trim();
      if (message !== "error: no active session" && message !== "stale session cleaned") throw error;
    }
    this.active = false;
    this.ready = false;
    await fs.unlink(this.marker);
  }
}
