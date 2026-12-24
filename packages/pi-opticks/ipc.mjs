import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export function project(cwd) {
  const actual = realpathSync.native(cwd);
  let path = actual;
  while (!existsSync(join(path, ".git"))) {
    if (dirname(path) === path) {
      path = actual;
      break;
    }
    path = dirname(path);
  }
  const id = createHash("sha256")
    .update(process.platform === "win32" ? path.toLowerCase() : path)
    .digest("hex");
  const dir = join(
    process.env.OPTICKS_STATE_HOME || join(homedir(), ".opticks-agent"),
    "durable-v1",
    id,
  );
  return { dir, db: join(dir, "session.sqlite") };
}

// The address contains no credential. Authenticate before exchanging task text.
export function endpoint(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = join(dir, "ipc.json");
  try {
    writeFileSync(
      keyFile,
      JSON.stringify({ name: randomUUID(), key: randomUUID() }),
      { flag: "wx", mode: 0o600 },
    );
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const { name, key } = JSON.parse(readFileSync(keyFile, "utf8"));
  if (![name, key].every((s) => /^[a-f0-9-]{36}$/.test(s)))
    throw Error("Invalid host address");
  const address =
    process.platform === "win32"
      ? "\\\\.\\pipe\\opticks-" + name
      : join(tmpdir(), "opticks-" + name + ".sock");
  return { address, key };
}

function exchange({ address, key }, request) {
  return new Promise((resolve, reject) => {
    const client = net.connect(address);
    let buffer = "",
      ready = false;
    client.setEncoding("utf8");
    client.setTimeout(12000, () => client.destroy(Error("HOST_TIMEOUT")));
    client.on("error", reject);
    client.on("close", () => reject(Error("HOST_CLOSED")));
    client.on("data", (data) => {
      buffer += data;
      if (buffer.length > 2_000_000) return client.destroy(Error("TOO_LARGE"));
      if (!buffer.endsWith("\n")) return;
      if (!ready) {
        if (
          buffer.trim() !==
          createHash("sha256")
            .update("server" + key)
            .digest("hex")
        )
          return client.destroy(Error("HOST_IDENTITY"));
        ready = true;
        buffer = "";
        client.write(
          JSON.stringify({
            key: createHash("sha256")
              .update("request" + key)
              .digest("hex"),
            request,
          }) + "\n",
        );
        return;
      }
      try {
        const reply = JSON.parse(buffer);
        if (reply.error) reject(Error(reply.error));
        else resolve(reply);
      } catch {
        reject(Error("BAD_RESPONSE"));
      }
      client.destroy();
    });
  });
}
export async function request(cwd, req, { start = true } = {}) {
  const { dir, db } = project(cwd);
  if (!existsSync(db)) {
    if (req.op === "list") return { items: [] };
    if (req.op === "report") throw Error("NO_MATCH");
  }
  const addr = endpoint(dir);
  let launched = false;
  for (let i = 0; i < 80; i++) {
    try {
      return await exchange(addr, req);
    } catch (e) {
      if (
        !start ||
        !["ENOENT", "ECONNREFUSED", "EPIPE", "EBUSY", "HOST_CLOSED"].includes(
          e.code ?? e.message,
        )
      )
        throw e;
      if (!launched) {
        launched = true;
        const child = spawn(
          process.execPath,
          [fileURLToPath(new URL("./host.mjs", import.meta.url)), dir],
          {
            detached: true,
            windowsHide: true,
            stdio: "ignore",
            cwd: dir,
            env: Object.fromEntries(
              Object.entries(process.env).filter(([k]) =>
                /^(OPTICKS_CAPTURE_PRESETS|OPTICKS_RDC_EXE|RENDERDOC_PYTHON_PATH|ProgramFiles|OPTICKS_PI_GATEWAY_KEY|OPTICKS_PI_ALLOW_NEON|OPTICKS_PAID_BUDGET_USD|OPTICKS_BUDGET_SINCE|OPTICKS_BUDGET_UNTIL|PATH|HOME|USERPROFILE|TEMP|TMP|TMPDIR|SystemRoot|windir|APPDATA|LOCALAPPDATA|PI_CODING_AGENT_DIR|NODE_EXTRA_CA_CERTS|HTTPS_PROXY|NO_PROXY)$/i.test(
                  k,
                ),
              ),
            ),
          },
        );
        await new Promise((res, rej) => {
          child.once("spawn", res);
          child.once("error", rej);
        });
        child.unref();
      }
      await wait(120);
    }
  }
  throw Error("HOST_UNAVAILABLE");
}
