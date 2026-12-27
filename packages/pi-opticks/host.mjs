import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { endpoint } from "./ipc.mjs";
import { openProject } from "./durable.mjs";

const dir = process.argv[2];
// Mutex only. No job data is written outside the Durable Harness.
const mutex = new DatabaseSync(join(dir, "owner.lock"));
mutex.exec("BEGIN IMMEDIATE");
const { address, key } = endpoint(dir);
if (process.platform !== "win32") {
  try {
    unlinkSync(address);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
const project = await openProject(join(dir, "session.sqlite"));
let tail = Promise.resolve(),
  last = Date.now(),
  active = 0;
const server = net.createServer((socket) => {
  active++;
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    active--;
  });
  socket.setTimeout(15000, () => socket.destroy());
  socket.setEncoding("utf8");
  socket.write(
    createHash("sha256")
      .update("server" + key)
      .digest("hex") + "\n",
  );
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > 64000) return socket.destroy();
    if (!buffer.endsWith("\n")) return;
    socket.pause();
    let message;
    try {
      message = JSON.parse(buffer);
    } catch {
      return socket.destroy();
    }
    if (
      message.key !==
      createHash("sha256")
        .update("request" + key)
        .digest("hex")
    )
      return socket.destroy();
    last = Date.now();
    tail = tail.then(async () => {
      try {
        const result = await project.query(message.request);
        const reply = Array.isArray(result)
          ? { items: result }
          : { item: result };
        socket.end(JSON.stringify({ pid: process.pid, ...reply }) + "\n");
      } catch (e) {
        const error = [
          "PI_LOGIN",
          "BAD_CAPTURE",
          "BAD_DIAGNOSTIC",
          "BAD_CONTEXT",
          "REVISION_MISMATCH",
          "SOURCE_SCAN_FAILED",
          "BAD_EVENT",
          "BAD_PRESET",
          "INCOMPATIBLE",
          "NO_CAPTURE",
          "BAD_REQUEST",
          "BAD_PROFILE",
          "GATEWAY_DISABLED",
          "PAID_DISABLED",
          "NO_MATCH",
          "CONFLICT",
          "PROVIDER",
        ].includes(e.message)
          ? e.message
          : "TASK_ERROR";
        socket.end(JSON.stringify({ error }) + "\n");
      }
    });
  });
});
server.listen(address);
const timer = setInterval(async () => {
  if (active || Date.now() - last < 30000) return;
  await tail;
  if (!(await project.idle()) || active || Date.now() - last < 30000) return;
  clearInterval(timer);
  server.close(async () => {
    await project.close();
    mutex.close();
  });
}, 3000);
