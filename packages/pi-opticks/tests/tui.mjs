import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import pty from "node-pty";
import xterm from "@xterm/headless";
import { request } from "../ipc.mjs";

// Each invocation owns a separate real pseudo-terminal. No Pi session is resumed.
const pkg = resolve(import.meta.dirname, "..");
const cwd = await mkdtemp(join(tmpdir(), "opticks-tui-"));
process.env.OPTICKS_STATE_HOME = join(cwd, "state");
const live = process.argv.includes("--live");
if (!live) process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
const cli =
  process.env.OPTICKS_PI_CLI ||
  join(pkg, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const time = () => new Date().toISOString();
async function poll(f, ms = 16000) {
  const until = Date.now() + ms;
  do {
    const value = await f();
    if (value) return value;
    await wait(150);
  } while (Date.now() < until);
  throw Error("Timed out waiting for " + f.toString().slice(0, 100));
}

async function terminal(action) {
  const screen = new xterm.Terminal({
    cols: 112,
    rows: 35,
    allowProposedApi: true,
  });
  const shell = pty.spawn(
    process.execPath,
    [cli, "--no-session", "-ns", "-ne", "--no-mcp", "--no-approve", "-e", pkg],
    {
      cols: 112,
      rows: 35,
      cwd,
      env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" },
    },
  );
  let exited = false;
  shell.onExit(() => {
    exited = true;
  });
  shell.onData((s) => screen.write(s));
  screen.onData((s) => shell.write(s));
  const view = () => {
    const b = screen.buffer.active;
    return Array.from({ length: b.length }, (_, i) =>
      b.getLine(i).translateToString(true),
    ).join("\n");
  };
  const enter = async (command) => {
    shell.write(command);
    await wait(300);
    shell.write("\r");
  };
  try {
    await poll(() => view().includes("Opticks ·"));
    console.log(time(), "Opened Pi", shell.pid);
    return await action(view, enter);
  } finally {
    if (!exited) shell.kill();
    await poll(() => exited);
    console.log(time(), "Closed Pi", shell.pid);
    screen.dispose();
  }
}

const observe = async () => request(cwd, { op: "list" }, { start: false });
async function run() {
  const initial = await terminal(async (view, enter) => {
    await enter(
      live
        ? "/bg --after 20 Call host_clock once. Reply exactly OPTICKS_LIVE_OK followed by the UTC timestamp returned by the tool."
        : "/bg-check 20",
    );
    await poll(() => view().includes("已交给后台"));
    const row = await observe();
    assert.equal(row.items.length, 1);
    return row;
  });
  const [task] = initial.items;
  const short = task.id.slice(0, 8);
  await terminal(async (view, enter) => {
    await poll(() => view().includes(short) && view().includes("等待"));
    await enter("/tasks");
    await poll(() => view().split(short).length >= 3);
    console.log(time(), "Reconnected to", short, "while scheduled");
  });
  const closed = Date.now();
  assert.ok(closed < task.at, "Timer elapsed before terminal closed");
  // No reconnect, no poll and no available TUI during the scheduled wake.
  await wait(task.at - closed + 1200);
  const completed = await poll(async () => {
    const { pid, items } = await observe();
    assert.equal(pid, initial.pid);
    assert.equal(items[0].id, task.id);
    assert.notEqual(items[0].status, "failed", items[0].error);
    return items[0].status === "done" && items[0];
  }, 65000);
  assert.ok((live ? completed.started : completed.finished) > closed);
  if (live) {
    assert.equal(completed.model, "gpt-6.3-astra");
    assert.match(completed.result, /^OPTICKS_LIVE_OK /);
    const timestamp = Date.parse(completed.result.slice(16));
    assert.ok(timestamp >= completed.started && timestamp <= Date.now());
  }
  console.log(
    time(),
    "Same host completed while disconnected",
    initial.pid,
    completed.result,
  );
  await terminal(async (view, enter) => {
    await poll(() => view().includes(short) && view().includes("已完成"));
    await enter("/report " + short);
    await poll(() => view().split(completed.result).length >= 3);
    await enter("/trace " + short);
    await poll(() => view().includes("submitted"));
    await enter("/bg --after 2 --profile invalid --model flash offline");
    await poll(() => view().includes("未知角色"));
    await enter("/profiles");
    await poll(() => view().includes("gpu_footprint"));
    console.log(time(), "Verified result, trace and profiles in new Pi");
  });
  // The detached Host shuts down by itself after its idle grace period.
  await poll(() => {
    try {
      process.kill(initial.pid, 0);
      return false;
    } catch (e) {
      return e.code === "ESRCH";
    }
  }, 42000);
  await rm(cwd, { recursive: true, force: true });
}

try {
  await run();
  console.log("PASS");
  process.exit(0);
} catch (e) {
  console.error(e.message, "Evidence retained at", cwd);
  process.exit(1);
}
